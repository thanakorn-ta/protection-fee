/**
 * Protection Fee — ระบบบันทึกการใช้รถคุ้มครอง
 * Google Apps Script web app ที่ใช้ Google Sheet เป็นฐานข้อมูล
 */

const CONFIG = {
  // ID ของ Google Sheet — เว้นว่างได้ถ้าตั้ง Script Property "SPREADSHEET_ID" หรือสร้างสคริปต์จากเมนู Extensions ของชีท
  SPREADSHEET_ID: '1GZimBywY01PTFBtHd_Is5J4G-ZXguTrgIeH8U8_vC_E',
  // ชื่อแท็บของแต่ละตาราง — เว้นว่าง = ค้นหาอัตโนมัติจากหัวตาราง
  SHEETS: { locations: '', exat: '', bem: '' },
  USERS_SHEET: 'Users',
  AUDIT_SHEET: 'AuditLog',
  TIMEZONE: 'Asia/Bangkok',
  SESSION_SECONDS: 6 * 60 * 60, // สูงสุดของ CacheService
  HASH_ROUNDS: 300,
  MAX_LOGIN_FAILS: 5,
  LOCKOUT_SECONDS: 15 * 60,
  RECENT_ROWS: 15,
  HEADER_SCAN_ROWS: 20,
};

// หัวคอลัมน์ที่ใช้ระบุแต่ละตาราง
const TABLES = {
  locations: { label: 'DataBase Locations', required: ['ป้าย', 'Media Site', 'บริเวณ'] },
  exat: { label: 'รถคุ้มครอง EXAT', required: ['ลำดับ', 'วันที่', 'รถคุ้มครอง', 'ค่าอาหาร/รถคุ้มครอง'] },
  bem: { label: 'รถคุ้มครอง BEM', required: ['ลำดับ', 'วันที่', 'รถคุ้มครอง', 'การชำระเงิน'] },
};

const USER_HEADERS = ['username', 'passwordHash', 'salt', 'fullName', 'email', 'role', 'status', 'createdAt', 'lastLogin', 'requestedRole', 'reviewedBy', 'reviewedAt'];
const AUDIT_HEADERS = ['timestamp', 'username', 'action', 'sheet', 'row', 'detail'];
const ROLES = ['user', 'admin'];
const STATUSES = ['pending', 'active', 'disabled', 'rejected'];
const ROLE_TEXT = { admin: 'ผู้ดูแลระบบ (admin)', user: 'ผู้ใช้งาน (user)' };
const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const PROJECTS = ['Flyover 2.0 EXAT', 'Flyover 2.0 BEM', 'Gateway EXAT', 'Gateway BEM', 'Mainline EXAT', 'Mainline BEM'];
// สายทางที่เลือกได้ — แถวเดิมในชีทที่ใช้ชื่ออื่นไม่ถูกแก้
const EXPRESSWAYS = ['ศรีรัช', 'ฉลองรัช', 'เฉลิมมหานคร'];
const BEM_EXPRESSWAY = 'ศรีรัช'; // แจ้งใช้รถ BEM เลือกได้สายเดียว
// รถคุ้มครองที่ใช้ได้ตามสายทางของจุด (ไม่ใช่ตามเจ้าของป้าย): เฉลิมมหานคร / ฉลองรัช = EXAT · ศรีรัช = ทั้ง EXAT และ BEM
const SHARED_EXPRESSWAY = 'ศรีรัช';
const WAY_PROVIDERS = { 'ศรีรัช': ['EXAT', 'BEM'], 'ฉลองรัช': ['EXAT'], 'เฉลิมมหานคร': ['EXAT'] };
const WAY_RULE_TEXT = 'เฉลิมมหานคร / ฉลองรัช ใช้รถ EXAT · ศรีรัช ใช้ได้ทั้งรถ EXAT และ BEM';

/** เจ้าของจุดตามฐานข้อมูลป้าย: เขตพื้นที่ขึ้นต้น BEM หรือ Media Site มี BECL / BEM = BEM · นอกนั้น EXAT */
function locOwner_(loc) {
  return /^BEM/i.test(loc.operator || '') || /BECL|BEM/i.test(loc.mediaSite || '') ? 'BEM' : 'EXAT';
}

/**
 * รถที่ใช้กับจุดนี้ได้ — ตามสายทางในฐานข้อมูลป้าย · ช่องสายทางว่าง/ไม่รู้จัก ใช้เจ้าของป้ายแทน
 * ยกเว้น: ช่องเขตพื้นที่ระบุทั้ง BEM และ EXAT (เช่น "BEM(EXAT)" ป้าย 3.3 / 6.2) = ใช้ได้ทั้งสองรถ ไม่ว่าสายทางใด
 */
function placeProviders_(loc) {
  if (/BEM/i.test((loc && loc.operator) || '') && /EXAT/i.test(loc.operator)) return ['EXAT', 'BEM'];
  const w = validExpressway_(loc && loc.expressway);
  return w ? WAY_PROVIDERS[w] : [locOwner_(loc)];
}

/** จุดนี้เลือกได้ในการแจ้งใช้รถ provider หรือไม่ */
function placeAllowed_(loc, provider) {
  return placeProviders_(loc).indexOf(provider) >= 0;
}

/** ข้อความเมื่อเลือกจุดที่ใช้รถ provider ไม่ได้ */
function placeRuleText_(loc, provider) {
  const w = validExpressway_(loc.expressway);
  return '“' + loc.area + '” ' + (w ? 'อยู่สายทาง' + w : 'เป็นจุดของ ' + locOwner_(loc)) + ' — แจ้งใช้รถ ' + provider + ' ไม่ได้ (' + WAY_RULE_TEXT + ')';
}

/** บันทึกลงตาราง BEM โดยตรง: จุดในฐานข้อมูลป้ายต้องอยู่สายทางที่ใช้รถ BEM ได้ (ศรีรัช) */
function checkLogPlaces_(key, forms) {
  if (key !== 'bem') return;
  const locs = readLocations_();
  forms.forEach((f, i) => {
    const loc = locByPlace_(locs, f.place);
    if (loc && !placeAllowed_(loc, 'BEM')) throw new Error((forms.length > 1 ? 'จุดที่ ' + (i + 1) + ': ' : '') + placeRuleText_(loc, 'BEM'));
  });
}
const BEM_FEES = ['คิดค่ารถ 1 คืน', 'BEM ไม่ได้คิดค่ารถ'];
const PAYMENT_STATUSES = ['รอออก PR', 'เรียบร้อย', 'ฟรี'];
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* ------------------------------------------------------------------ */
/* Web app                                                             */
/* ------------------------------------------------------------------ */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Protection Fee')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/* ------------------------------------------------------------------ */
/* JSON API — ให้หน้าเว็บบน Vercel เรียกฟังก์ชันเดียวกับ google.script.run */
/* POST { fn: 'login', args: [ ... ] } → { ok: true, result } หรือ { ok: false, error } */
/* ------------------------------------------------------------------ */

const API_FUNCTIONS = {
  register, login, logout, changePassword, requestPasswordReset, resetPasswordWithToken, getAppData, addLogEntry, addLogEntries, getDashboard, recalcCosts, listBookings, saveBooking, reviewBooking, cancelBooking, logBooking, uploadCancelFile, listCancelled, getCancelFile,
  getAccrue, downloadAccrue, sendAccrueNow, saveAccrueSettings, getClear, downloadClear, sendClearNow,
  listHolidays, saveHoliday, deleteHoliday,
  addLocation, listUsers, updateUser, reviewUser, deleteUser, unlockBookingEdits, resetPassword, getNotifySettings, saveNotifySettings,
  getSummarySettings, saveSummarySettings, previewSummary, sendSummaryTest,
  getPushConfig, savePushSub, removePushSub, pushInbox,
  aiCheckNow, getAiSettings, saveAiSettings, deleteAiKey, testAiKey, aiReviewBooking, aiIntakeBooking,
};

function doPost(e) {
  let out;
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const fn = API_FUNCTIONS[req.fn];
    if (!fn || !Object.prototype.hasOwnProperty.call(API_FUNCTIONS, req.fn)) throw new Error('ไม่รู้จักคำสั่ง ' + req.fn);
    const result = fn.apply(null, Array.isArray(req.args) ? req.args : []);
    out = { ok: true, result: result === undefined ? null : result };
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
    logApiError_(e, out.error);
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

// คำสั่งที่บันทึกไว้เมื่อไม่สำเร็จ (ไว้ตรวจย้อนหลังว่าผู้ใช้ทำอะไรไม่ได้ และเพราะอะไร) — ไม่เก็บข้อมูลที่กรอก / รหัสผ่าน
const API_ERROR_LOG = { saveBooking: 1, reviewBooking: 1, cancelBooking: 1, logBooking: 1 };

function logApiError_(e, message) {
  try {
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!API_ERROR_LOG[req.fn] || /^SESSION_EXPIRED/.test(message)) return;
    const args = Array.isArray(req.args) ? req.args : [];
    const sess = sessionUnpack_(CacheService.getScriptCache().get('sess_' + String(args[0] || '')));
    const username = sess ? sess.u : '';
    const form = args[1] && typeof args[1] === 'object' ? args[1] : {};
    const id = String(form.id || (typeof args[1] === 'string' ? args[1] : '') || '').slice(0, 40);
    audit_(username || 'unknown', 'api_error', BOOKING_SHEET, '', { fn: req.fn, id, error: String(message).slice(0, 300) });
  } catch (err) {
    console.error('logApiError_ failed', err);
  }
}

/* ------------------------------------------------------------------ */
/* สมัครสมาชิก / เข้าสู่ระบบ                                             */
/* ------------------------------------------------------------------ */

function register(form) {
  form = form || {};
  const username = cleanUsername_(form.username);
  const password = String(form.password || '');
  const fullName = String(form.fullName || '').replace(/\s+/g, ' ').trim();
  const email = String(form.email || '').trim().toLowerCase();
  const requested = form.role === 'admin' ? 'admin' : 'user'; // ประเภทที่ขอ — ผู้ดูแลระบบเป็นผู้ยืนยัน

  if (!EMPLOYEE_ID_RE.test(username)) throw new Error('ชื่อผู้ใช้ต้องเป็นรหัสพนักงาน เช่น PB00337');
  validatePassword_(password);
  if (!isRealName_(fullName)) throw new Error('กรุณากรอกชื่อและนามสกุลจริง เว้นวรรคระหว่างชื่อกับนามสกุล เช่น สมชาย ใจดี');
  if (!COMPANY_EMAIL_RE.test(email)) throw new Error('กรุณาใช้อีเมลบริษัท (@planbmedia.co.th) เท่านั้น');

  return withLock_(() => {
    const sh = usersSheet_();
    const users = readUsers_(sh);
    if (users.some(u => u.username === username)) throw new Error('ชื่อผู้ใช้นี้ถูกใช้แล้ว');

    // ผู้สมัครคนแรกเป็นผู้ดูแลระบบทันที (ต้องมีคนอนุมัติคนถัดไป) — คนถัดไปรอผู้ดูแลระบบยืนยัน
    // สิทธิ์จริงยังเป็น user จนกว่าผู้ดูแลระบบจะกดอนุมัติ (และเลือกประเภทได้ตอนอนุมัติ)
    const isFirst = users.length === 0;
    const salt = Utilities.getUuid();
    const role = isFirst ? 'admin' : 'user';
    const status = isFirst ? 'active' : 'pending';
    const want = isFirst ? 'admin' : requested;
    sh.appendRow([username, hash_(password, salt), salt, text_(fullName), text_(email), role, status, new Date(), '', want, isFirst ? '(ผู้สมัครคนแรก)' : '', isFirst ? new Date() : '']);
    audit_(username, 'register', CONFIG.USERS_SHEET, sh.getLastRow(), { role, status, requestedRole: want });

    return {
      status,
      message: isFirst
        ? 'สมัครสำเร็จ — คุณเป็นผู้ดูแลระบบคนแรก เข้าสู่ระบบได้เลย'
        : 'สมัครสำเร็จ (ขอเป็น ' + ROLE_TEXT[want] + ') — รอผู้ดูแลระบบยืนยันก่อนเข้าใช้งาน',
    };
  });
}

function login(form) {
  form = form || {};
  const username = cleanUsername_(form.username);
  const password = String(form.password || '');
  const cache = CacheService.getScriptCache();
  const failKey = 'fail_' + username;
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= CONFIG.MAX_LOGIN_FAILS) throw new Error('RESET_AVAILABLE: ใส่รหัสผ่านผิด ' + fails + ' ครั้ง บัญชีถูกล็อก 15 นาที — ขอลิงก์ตั้งรหัสผ่านใหม่ได้');

  const sh = usersSheet_();
  const user = readUsers_(sh).find(u => u.username === username);
  if (!user || !verify_(password, user)) {
    const n = fails + 1;
    cache.put(failKey, String(n), CONFIG.LOCKOUT_SECONDS);
    // ผิดครบ 3 ครั้ง → เสนอให้รีเซ็ตรหัสผ่าน · ครบ 5 ครั้ง → ล็อก 15 นาที
    if (n >= RESET_OFFER_AFTER) throw new Error('RESET_AVAILABLE: ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง (ผิด ' + n + ' ครั้ง' + (n < CONFIG.MAX_LOGIN_FAILS ? ' · ครบ ' + CONFIG.MAX_LOGIN_FAILS + ' ครั้งจะถูกล็อก 15 นาที' : ' · ล็อก 15 นาที') + ') — ลืมรหัสผ่าน? ขอลิงก์ตั้งรหัสผ่านใหม่ได้');
    throw new Error('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
  }
  cache.remove(failKey);
  if (user.status === 'pending') throw new Error('บัญชียังรอผู้ดูแลระบบยืนยัน (ขอเป็น ' + (ROLE_TEXT[user.requestedRole] || ROLE_TEXT.user) + ')');
  if (user.status === 'rejected') throw new Error('ผู้ดูแลระบบไม่อนุมัติบัญชีนี้ — กรุณาติดต่อผู้ดูแลระบบ');
  if (user.status !== 'active') throw new Error('บัญชีถูกระงับ กรุณาติดต่อผู้ดูแลระบบ');

  const token = sessionCreate_(username);
  sh.getRange(user.row, USER_HEADERS.indexOf('lastLogin') + 1).setValue(new Date());
  return { token, user: publicUser_(user) };
}

function logout(token) {
  if (token && SESSION_TOKEN_RE.test(String(token))) sessionEnd_(String(token));
  return true;
}

/** เปลี่ยนรหัสผ่าน → ออกจากระบบทุกเครื่อง แล้วให้โทเคนใหม่กับเครื่องที่กดเปลี่ยน (ไม่ต้องเข้าสู่ระบบใหม่) */
function changePassword(token, oldPassword, newPassword) {
  const user = requireUser_(token);
  if (!verify_(String(oldPassword || ''), user)) throw new Error('รหัสผ่านเดิมไม่ถูกต้อง');
  validatePassword_(String(newPassword || ''));
  setPassword_(user, String(newPassword));
  sessionRevokeAll_(user.username);
  audit_(user.username, 'change_password', CONFIG.USERS_SHEET, user.row, { sessionsRevoked: true });
  return { ok: true, token: sessionCreate_(user.username) };
}

/* ------------------------------------------------------------------ */
/* ข้อมูลสำหรับหน้าเว็บ                                                  */
/* ------------------------------------------------------------------ */

function getAppData(token) {
  const user = requireUser_(token);
  const shared = sharedAppData_();
  const counts = pendingBadges_();
  return {
    user: publicUser_(user),
    locations: shared.locations,
    options: shared.options,
    recent: { exat: recentFor_(shared.recent.exat, user), bem: recentFor_(shared.recent.bem, user) },
    rates: shared.rates,
    bookingPending: user.role === 'admin' ? counts.all : 0,
    appBadge: badgeFor_(user, counts), // ตัวเลขบนไอคอนแอป
  };
}

// ส่วนของ getAppData ที่เหมือนกันทุกคน (ฐานข้อมูลป้าย ตาราง EXAT / BEM อัตราค่ารถ) — อ่าน 4 แท็บทุกครั้งช้า
// จึงเก็บไว้ใน CacheService 5 นาที และล้างทันทีเมื่อระบบเขียนตาราง / เพิ่มสถานที่ (แก้ในชีทเองเห็นผลภายใน 5 นาที)
const APPDATA_CACHE_KEY = 'appdata_v3'; // v2: เพิ่ม exatPlaces / bemPlaces · v3: รหัส ML-n / ด่าน-n
const APPDATA_CACHE_SECONDS = 300;

function sharedAppData_() {
  const cache = CacheService.getScriptCache();
  try {
    const hit = cache.get(APPDATA_CACHE_KEY);
    if (hit) return JSON.parse(hit.charAt(0) === '{' ? hit : Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(hit), 'application/x-gzip')).getDataAsString());
  } catch (err) {
    console.error('appdata cache read failed', err);
  }
  const locations = readLocations_();
  const exat = readLog_('exat');
  const bem = readLog_('bem');
  const data = {
    locations,
    options: {
      projects: PROJECTS,
      expressways: EXPRESSWAYS.slice(),
      places: uniq_(locations.map(l => l.area).concat(exat.places, bem.places)),
      exatPlaces: exat.places, bemPlaces: bem.places, // ฟอร์มจอง: แจ้งใช้รถ EXAT / BEM เลือกได้เฉพาะจุดของตัวเอง
      jobTypes: uniq_(exat.jobTypes.concat(bem.jobTypes)),
      workers: uniq_(exat.workers.concat(bem.workers)),
      bemFees: uniq_(BEM_FEES.concat(bem.fees)),
      payments: uniq_(PAYMENT_STATUSES.concat(bem.payments)),
      mediaSites: uniq_(PROJECTS.concat(locations.map(l => l.mediaSite))),
    },
    recent: { exat: exat.recent, bem: bem.recent },
    rates: readRates_().map(r => ({ provider: r.provider, expressways: r.expressways, rate: r.rate, every: r.every, food: r.food, from: r.from })),
  };
  try {
    let text = JSON.stringify(data);
    if (text.length > 95000) text = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(text, 'application/json')).getBytes()); // เกินขีด 100 KB ของ CacheService
    if (text.length <= 95000) cache.put(APPDATA_CACHE_KEY, text, APPDATA_CACHE_SECONDS);
  } catch (err) {
    console.error('appdata cache write failed', err);
  }
  return data;
}

function clearAppDataCache_() {
  try { CacheService.getScriptCache().remove(APPDATA_CACHE_KEY); } catch (err) { console.error(err); }
}

/* ------------------------------------------------------------------ */
/* บันทึกการใช้รถคุ้มครอง (EXAT / BEM)                                   */
/* ------------------------------------------------------------------ */

function addLogEntry(token, key, form) {
  checkLogKey_(key);
  const user = requireUser_(token, true); // บันทึกการใช้รถ: เฉพาะผู้ดูแลระบบ
  const f = validateLogForm_(key, form);
  checkLogPlaces_(key, [f]);
  const r = addLogRow_(user, key, f);
  afterLogSaved_(key, [String(f.date)]);
  return { row: r.row, no: r.no, recent: recentFor_(readLog_(key).recent, user) };
}

/**
 * บันทึกหลายจุดในวันเดียวกันพร้อมกัน — common = วันที่/ผู้เข้างาน/ประเภทงาน, places = [{ place, expressway, project, fee | feeText, payment }]
 * ตรวจครบทุกจุดก่อนเขียน เพื่อไม่ให้บันทึกไปแค่บางจุดเพราะข้อมูลผิด
 */
function addLogEntries(token, key, common, places) {
  checkLogKey_(key);
  const user = requireUser_(token, true); // บันทึกการใช้รถ: เฉพาะผู้ดูแลระบบ
  if (!Array.isArray(places) || !places.length) throw new Error('กรุณาเลือกสถานที่อย่างน้อย 1 จุด');
  if (places.length > 30) throw new Error('บันทึกได้ครั้งละไม่เกิน 30 จุด');
  const forms = places.map((p, i) => {
    try {
      return validateLogForm_(key, Object.assign({}, common || {}, p || {}));
    } catch (err) {
      throw new Error('จุดที่ ' + (i + 1) + ': ' + err.message);
    }
  });
  checkLogPlaces_(key, forms);
  const saved = forms.map(f => addLogRow_(user, key, f));
  afterLogSaved_(key, uniq_(forms.map(f => String(f.date))));
  return { saved, recent: recentFor_(readLog_(key).recent, user) };
}

/** รายการล่าสุดในตาราง — ผู้ดูแลระบบเห็นทุกแถว ผู้ใช้ทั่วไปได้แค่ยอดสรุปเดือนล่าสุดและหัวตาราง */
function recentFor_(recent, user) {
  if (user.role === 'admin') return recent;
  return { headers: recent.headers, rows: [], summary: recent.summary };
}

function checkLogKey_(key) {
  if (key !== 'exat' && key !== 'bem') throw new Error('ประเภทตารางไม่ถูกต้อง');
}

function validateLogForm_(key, form) {
  form = form || {};
  if (form.jobCategory !== undefined) {
    const cat = String(form.jobCategory || '').trim();
    if (!cat) throw new Error('กรุณาเลือกประเภทงาน');
    if (JOB_CATEGORIES.indexOf(cat) < 0 && cat !== JOB_OTHER) throw new Error('ประเภทงานไม่ถูกต้อง');
    form = Object.assign({}, form, { jobType: composeJobType_(cat, form.jobDetail) });
  }
  const date = parseDate_(form.date);
  const labels = { worker: 'ผู้เข้างาน', place: 'สถานที่', expressway: 'สายทาง', project: 'โครงการ', jobType: 'ประเภทงาน' };
  Object.keys(labels).forEach(k => {
    if (!String(form[k] || '').trim()) throw new Error('กรุณากรอก' + labels[k]);
  });
  form = Object.assign({}, form, { expressway: key === 'bem' ? bemExpressway_(form.expressway) : expresswayOf_(form.expressway) });
  let fee = 0;
  if (key === 'exat') {
    fee = Number(form.fee);
    if (form.fee === '' || form.fee === null || form.fee === undefined || !isFinite(fee) || fee < 0) {
      throw new Error('ค่าอาหาร/รถคุ้มครองต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป');
    }
  }
  return Object.assign({}, form, { dateObj: date, feeNum: fee });
}

/** เขียน 1 แถวต่อจากแถวล่าสุดที่มีวันที่ (form ผ่าน validateLogForm_ แล้ว) */
function addLogRow_(user, key, form) {
  const date = form.dateObj;
  const fee = form.feeNum;
  return withLock_(() => {
    const t = findTable_(key);
    const sh = t.sheet;
    const c = name => colIndex_(t.headers, name);
    const last = lastLogRow_(t);
    const target = last + 1;
    const prev = last > t.headerRow ? sh.getRange(last, 1, 1, t.width).getValues()[0] : null;
    if (prev) sh.getRange(last, 1, 1, t.width).copyTo(sh.getRange(target, 1, 1, t.width), { formatOnly: true });

    // เตรียมค่าทุกคอลัมน์ก่อน แล้วค่อยเขียน — ถ้าเขียนไม่สำเร็จจะล้างแถวคืน ไม่ให้เหลือแถวครึ่ง ๆ กลาง ๆ
    const values = [];
    const put = (name, value) => {
      const i = c(name);
      if (i >= 0) values.push([i + 1, value]);
    };

    // บางแถวมีเลขลำดับเตรียมไว้ล่วงหน้า — ใช้เลขเดิมถ้ามี
    const noIdx = c('ลำดับ');
    let no = sh.getRange(target, noIdx + 1).getValue();
    if (no === '' || no === null) {
      const p = prev ? Number(prev[noIdx]) : 0;
      no = (isFinite(p) ? p : 0) + 1;
      put('ลำดับ', no);
    }
    put('เดือน', monthValue_(date, prev ? prev[c('เดือน')] : ''));
    put('วันที่', dateValue_(date, prev ? prev[c('วันที่')] : ''));
    put('รถคุ้มครอง', key === 'exat' ? 'EXAT' : 'BEM');
    put('สายทาง', text_(form.expressway));
    put('โครงการ', text_(form.project));
    put('สถานที่', text_(form.place));
    put('ประเภทงาน', text_(form.jobType));
    put('ผู้เข้างาน', text_(form.worker));
    if (key === 'exat') {
      put('ค่าอาหาร/รถคุ้มครอง', fee);
    } else {
      put('ค่ารถคุ้มครอง', text_(form.feeText));
      put('การชำระเงิน', text_(form.payment));
    }

    const warnings = [];
    const written = [];
    try {
      values.forEach(([col, value]) => {
        written.push(col);
        writeCellValidated_(sh.getRange(target, col), value, t.rawHeaders[col - 1] || '', warnings);
      });
    } catch (err) {
      written.forEach(col => sh.getRange(target, col).clearContent());
      SpreadsheetApp.flush();
      throw new Error('บันทึกไม่สำเร็จ (ยังไม่ได้เขียนลงชีท): ' + err.message);
    }

    audit_(user.username, 'add_' + key, sh.getName(), target, { no, date: form.date, place: form.place, warnings });
    SpreadsheetApp.flush();
    return { row: target, no, place: String(form.place), warnings };
  });
}

/**
 * เขียนค่าลงเซลล์ให้ผ่านกฎตรวจสอบข้อมูล (data validation) ของชีท
 * - ค่าที่ต่างจากรายการแค่ช่องว่าง/ขึ้นบรรทัด → ใช้ค่าตามรายการในชีท
 * - ค่าที่ไม่มีในรายการจริง ๆ (เช่น BEM สายทางที่ไม่ใช่ ศรีรัช) → ยังบันทึก แต่เปลี่ยนกฎของเซลล์นั้นเป็น "แสดงคำเตือน"
 */
function writeCellValidated_(cell, value, header, warnings) {
  const rule = cell.getDataValidation();
  if (rule && typeof value === 'string' && value !== '') {
    const allowed = validationList_(rule);
    if (allowed) {
      const key = norm_(value);
      const hit = allowed.find(a => norm_(a) === key);
      if (hit !== undefined) {
        value = hit;
      } else if (!rule.getAllowInvalid()) {
        cell.setDataValidation(rule.copy().setAllowInvalid(true).build());
        warnings.push(header + ' “' + value + '” ไม่อยู่ในรายการของชีท');
      }
    }
  }
  try {
    cell.setValue(value);
  } catch (err) {
    if (!rule || rule.getAllowInvalid()) throw err;
    cell.setDataValidation(rule.copy().setAllowInvalid(true).build());
    warnings.push(header + ' ไม่ผ่านกฎตรวจสอบของชีท');
    cell.setValue(value);
  }
}

/** รายการค่าที่กฎอนุญาต (dropdown จากรายการหรือจากช่วงเซลล์) — กฎแบบอื่นคืน null */
function validationList_(rule) {
  const type = rule.getCriteriaType();
  const vals = rule.getCriteriaValues() || [];
  const C = SpreadsheetApp.DataValidationCriteria;
  if (type === C.VALUE_IN_LIST) return (vals[0] || []).map(String);
  if (type === C.VALUE_IN_RANGE && vals[0] && vals[0].getDisplayValues) {
    return [].concat.apply([], vals[0].getDisplayValues()).map(String).filter(s => s !== '');
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* แดชบอร์ดสรุปรายปี                                                     */
/* ------------------------------------------------------------------ */

const DASH_CACHE_KEY = 'dash_v4';

/* ------------------------------------------------------------------ */
/* ค่าใช้จ่ายตามอัตรา                                                     */
/* EXAT: จุดละ 3,000 หักค่าอาหาร 400 จากจุดแรกของคืน (4 จุด = 11,600)        */
/* BEM : 2,000 ต่อคืน ใช้ต่อได้สูงสุด 5 จุด (จุดที่ 6 เริ่มคิดใหม่)              */
/* อัตราแก้ได้ในแท็บ "อัตราค่ารถคุ้มครอง"                                      */
/* ------------------------------------------------------------------ */

const RATE_SHEET = 'อัตราค่ารถคุ้มครอง';
const RATE_HEADERS = ['รถคุ้มครอง', 'สายทาง (คั่นด้วย ,)', 'ค่ารถ (บาท)', 'คิดค่ารถทุกกี่จุด', 'หักค่าอาหารจุดแรก (บาท)', 'ใช้ตั้งแต่วันที่ (ว่าง = ทุกวัน)', 'หมายเหตุ'];
const RATE_DEFAULTS = [
  ['EXAT', 'เฉลิมมหานคร, ฉลองรัช, ศรีรัช', 3000, 1, 400, '', 'จุดละ 3,000 บาท หักค่าอาหาร 400 จากจุดแรกของคืน — เช่น 4 จุด = 2,600 + 3,000 + 3,000 + 3,000 = 11,600 บาท'],
  ['BEM', 'ศรีรัช', 2000, 5, 0, '', '2,000 บาท/คืน ไม่มีค่าอาหาร ใช้ต่อได้สูงสุด 5 จุด (จุดที่ 2–5 = 0) จุดที่ 6 เริ่มคิดใหม่'],
];
const COST_HEADER = 'ค่าใช้จ่ายตามอัตรา (บาท)';
const SUMMARY_SHEET = 'สรุปค่าใช้จ่ายรายเดือน';

function ratesSheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(RATE_SHEET);
  if (!sh) {
    sh = ss.insertSheet(RATE_SHEET);
    sh.getRange(1, 1, 1, RATE_HEADERS.length).setValues([RATE_HEADERS]).setFontWeight('bold');
    sh.getRange(2, 1, RATE_DEFAULTS.length, RATE_HEADERS.length).setValues(RATE_DEFAULTS);
    sh.setFrozenRows(1);
  }
  return sh;
}

/** อัตราทั้งหมด เรียงจากที่ใช้ตั้งแต่วันที่ล่าสุดก่อน */
function readRates_() {
  const values = ratesSheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    const provider = String(r[0] || '').trim().toUpperCase();
    if (provider !== 'EXAT' && provider !== 'BEM') continue;
    const from = r[5] instanceof Date ? Utilities.formatDate(r[5], sheetTz_(), 'yyyy-MM-dd') : dateIsoOf_('', r[5]);
    out.push({
      provider,
      expressways: String(r[1] || '').split(/[,\n]/).map(norm_).filter(Boolean),
      expresswayText: String(r[1] || '').trim(),
      rate: Number(r[2]) || 0,
      every: Math.max(1, Math.floor(Number(r[3]) || 1)),
      food: Number(r[4]) || 0,
      from: from || '',
    });
  }
  return out.sort((a, b) => (b.from || '').localeCompare(a.from || ''));
}

function ruleFor_(rates, provider, expressway, iso) {
  const e = norm_(expressway);
  return rates.find(r => r.provider === provider && r.expressways.indexOf(e) >= 0 && (!r.from || iso >= r.from)) || null;
}

/**
 * คิดค่าใช้จ่ายทีละจุด — rows เรียงตามลำดับในชีท [{ iso, expressway, fee, feeText, payment }]
 * 1 คืน = รถคุ้มครอง 1 คัน: เริ่มคืนใหม่เมื่อวันที่เปลี่ยน หรือเมื่อแถวนั้นเป็นจุดแรกของรถอีกคัน
 *   EXAT: กรอกค่าอาหาร (มากกว่า 0) = จุดแรกของรถคันนั้น
 *   BEM : "คิดค่ารถ ..." = จุดแรกของรถคันนั้น / "ไม่ได้คิดค่ารถ" หรือการชำระเงิน "ฟรี" = 0 บาท
 */
function computeCosts_(rates, provider, rows) {
  const counters = {};
  return rows.map(r => {
    if (!r.iso) return { cost: '', note: 'no-date' };
    const rule = ruleFor_(rates, provider, r.expressway, r.iso);
    if (!rule) return { cost: '', note: 'no-rate' };
    const feeText = String(r.feeText || '');
    if (provider === 'BEM' && (/ไม่ได้คิด/.test(feeText) || /ฟรี/.test(String(r.payment || '')))) {
      return { cost: 0, food: 0, note: 'free' };
    }
    const k = r.iso + '|' + rates.indexOf(rule);
    const startsVehicle = provider === 'EXAT' ? Number(r.fee) > 0 : /คิดค่ารถ/.test(feeText);
    if (startsVehicle) counters[k] = 0;
    const i = counters[k] = (counters[k] || 0) + 1;
    const charged = (i - 1) % rule.every === 0;
    let cost = charged ? rule.rate : 0;
    let food = 0;
    if (i === 1 && rule.food) { cost -= rule.food; food = rule.food; }
    return { cost, food, index: i, charged, night: i === 1 };
  });
}

/** อ่านแถวในตาราง EXAT / BEM พร้อมวันที่ (ISO) และเดือนที่ลงบัญชี */
function logRows_(key) {
  const t = findTable_(key);
  const last = lastLogRow_(t);
  if (last <= t.headerRow) return { t, rows: [] };
  // อ่านแค่ getValues (เร็วกว่า getDisplayValues ราวครึ่ง) — วันที่ได้เป็น Date ข้อความได้เป็น string อยู่แล้ว
  const raw = t.sheet.getRange(t.headerRow + 1, 1, last - t.headerRow, t.width).getValues();
  const c = name => colIndex_(t.headers, name);
  const ci = {
    month: c('เดือน'), date: c('วันที่'), project: c('โครงการ'), expressway: c('สายทาง'), place: c('สถานที่'),
    no: c('ลำดับ'), jobType: c('ประเภทงาน'),
    worker: c('ผู้เข้างาน'), fee: c('ค่าอาหาร/รถคุ้มครอง'), feeText: c('ค่ารถคุ้มครอง'), payment: c('การชำระเงิน'),
  };
  const str = v => (v instanceof Date ? Utilities.formatDate(v, sheetTz_(), 'd/M/yyyy') : String(v === null || v === undefined ? '' : v));
  const pick = (r, i) => (i >= 0 ? str(r[i]).trim() : '');
  const rows = raw.map(r => {
    const has = ci.date >= 0 && r[ci.date] !== '' && r[ci.date] !== null;
    return {
      has,
      iso: has ? dateIsoOf_(r[ci.date], str(r[ci.date])) : '',
      ym: has ? ((ci.month >= 0 && ymOf_(r[ci.month], str(r[ci.month]))) || ymOf_(r[ci.date], str(r[ci.date]))) : null,
      no: pick(r, ci.no), jobType: pick(r, ci.jobType),
      expressway: pick(r, ci.expressway), project: pick(r, ci.project), place: pick(r, ci.place), worker: pick(r, ci.worker),
      fee: ci.fee < 0 ? 0 : typeof r[ci.fee] === 'number' ? r[ci.fee] : Number(str(r[ci.fee]).replace(/[^\d.-]/g, '')) || 0,
      feeText: pick(r, ci.feeText), payment: pick(r, ci.payment),
    };
  });
  return { t, rows };
}

/** เพิ่มคอลัมน์ "ค่าใช้จ่ายตามอัตรา (บาท)" ต่อท้ายตาราง ถ้ายังไม่มี */
function ensureCostColumn_(key) {
  const t = findTable_(key);
  if (colIndex_(t.headers, COST_HEADER) >= 0) return t;
  const sh = t.sheet;
  const col = t.width + 1;
  if (sh.getMaxColumns() < col) sh.insertColumnAfter(sh.getMaxColumns());
  sh.getRange(t.headerRow, t.width).copyTo(sh.getRange(t.headerRow, col), { formatOnly: true });
  sh.getRange(t.headerRow, col).setValue(COST_HEADER);
  sh.setColumnWidth(col, 170);
  delete tableCache_[key];
  return findTable_(key);
}

/**
 * คำนวณค่าใช้จ่ายลงคอลัมน์ "ค่าใช้จ่ายตามอัตรา" และสร้างแท็บสรุปรายเดือนใหม่
 * onlyDates = { exat: ['2026-10-20'], bem: [] } → เขียนเฉพาะแถวของวันที่นั้น (หลังบันทึก — เร็วกว่าเขียนทั้งคอลัมน์)
 */
function recalcCosts_(onlyDates) {
  return withLock_(() => {
    const rates = readRates_();
    const result = {};
    const ctx = {};
    ['exat', 'bem'].forEach(key => {
      const t = ensureCostColumn_(key);
      const rows = logRows_(key).rows;
      const costs = computeCosts_(rates, key.toUpperCase(), rows);
      ctx[key] = { rows, costs };
      const col = colIndex_(t.headers, COST_HEADER) + 1;
      const value = i => (rows[i].has && costs[i].cost !== '' ? costs[i].cost : '');
      if (!onlyDates) {
        if (rows.length) {
          const range = t.sheet.getRange(t.headerRow + 1, col, rows.length, 1);
          range.setValues(costs.map((c, i) => [value(i)]));
          range.setNumberFormat('#,##0');
        }
      } else {
        const dates = onlyDates[key] || [];
        rows.forEach((r, i) => {
          if (r.iso && dates.indexOf(r.iso) >= 0) t.sheet.getRange(t.headerRow + 1 + i, col).setValue(value(i)).setNumberFormat('#,##0');
        });
      }
      result[key] = {
        rows: rows.filter(r => r.has).length,
        priced: costs.filter(c => c.cost !== '').length,
        noRate: costs.filter(c => c.note === 'no-rate').length,
        total: costs.reduce((s, c) => s + (Number(c.cost) || 0), 0),
      };
    });
    result.months = writeMonthlySummary_(ctx);
    CacheService.getScriptCache().remove(DASH_CACHE_KEY);
    clearAppDataCache_();
    SpreadsheetApp.flush();
    return result;
  });
}

/** สรุปค่าใช้จ่ายรายเดือน (ตามคอลัมน์ "เดือน") — ctx = { exat: { rows, costs }, bem: {...} } */
function monthlyCosts_(ctx) {
  const months = {};
  ['exat', 'bem'].forEach(key => {
    const rows = ctx[key].rows;
    const costs = ctx[key].costs;
    rows.forEach((r, i) => {
      if (!r.has || !r.ym) return;
      const k = r.ym.y + '-' + String(r.ym.m).padStart(2, '0');
      const m = months[k] || (months[k] = {
        ym: k,
        exat: { points: 0, nights: 0, charges: 0, cost: 0, food: 0, noRate: 0 },
        bem: { points: 0, nights: 0, charges: 0, cost: 0, food: 0, noRate: 0 },
      });
      const p = m[key];
      const c = costs[i];
      p.points++;
      if (c.cost === '') { p.noRate++; return; }
      p.cost += c.cost;
      p.food += c.food || 0;
      if (c.night) p.nights++;
      if (c.charged) p.charges++;
    });
  });
  return Object.keys(months).sort().map(k => months[k]);
}

function writeMonthlySummary_(ctx) {
  const list = monthlyCosts_(ctx);
  const ss = spreadsheet_();
  const sh = ss.getSheetByName(SUMMARY_SHEET) || ss.insertSheet(SUMMARY_SHEET);
  const head = ['เดือน', 'EXAT จุด', 'EXAT คืน', 'EXAT ค่าใช้จ่าย (บาท)', 'EXAT หักค่าอาหาร (บาท)',
    'BEM จุด', 'BEM คิดค่ารถ (ครั้ง)', 'BEM ค่าใช้จ่าย (บาท)', 'รวมค่าใช้จ่าย (บาท)', 'จุดที่ไม่มีอัตรา'];
  const body = list.map(m => {
    const [y, mo] = m.ym.split('-').map(Number);
    return [THAI_MONTHS[mo - 1] + ' ' + (y + 543),
      m.exat.points, m.exat.nights, m.exat.cost, m.exat.food,
      m.bem.points, m.bem.charges, m.bem.cost,
      m.exat.cost + m.bem.cost, m.exat.noRate + m.bem.noRate];
  });
  sh.clearContents();
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (body.length) {
    sh.getRange(2, 1, body.length, head.length).setValues(body);
    sh.getRange(2, 2, body.length, head.length - 1).setNumberFormat('#,##0');
  }
  sh.getRange(body.length + 3, 1).setValue('สร้างอัตโนมัติจากแท็บ EXAT / BEM ตามแท็บ "' + RATE_SHEET + '" — อัปเดตล่าสุด ' + nowText_() + ' (ห้ามแก้ในแท็บนี้ ระบบจะเขียนทับ)');
  sh.setFrozenRows(1);
  return list.length;
}

/** หลังบันทึกการใช้รถ — คิดค่าใช้จ่ายใหม่ ถ้าล้มเหลวไม่ให้กระทบการบันทึก */
function afterLogSaved_(key, dates) {
  CacheService.getScriptCache().remove(DASH_CACHE_KEY);
  clearAppDataCache_(); // ตาราง EXAT / BEM เปลี่ยน → รายการล่าสุด ตัวเลือก
  try { markAccrueChange_(dates); } catch (err) { console.error('markAccrueChange_ failed', err); } // ส่ง File Accrue ฉบับเพิ่มเติมให้เอง
  try {
    const only = { exat: [], bem: [] };
    only[key] = dates;
    recalcCosts_(only);
  } catch (err) {
    console.error('recalcCosts_ failed', err);
  }
}

/** ผู้ดูแลระบบสั่งคำนวณใหม่ทั้งหมด (เช่นหลังแก้อัตราในชีท) */
function recalcCosts(token) {
  requireUser_(token, true);
  return recalcCosts_();
}

/** กด Run ในหน้า Apps Script เพื่อคำนวณใหม่ทั้งหมด (ไม่ต้องเข้าสู่ระบบ) */
function recalcCostsNow() {
  const r = recalcCosts_();
  console.log(JSON.stringify(r));
  return r;
}

/** วันที่จากเซลล์ → "2026-10-21" — Date, "5 พ.ค. 22", "16/9/2026", "2026-09-16" */
function dateIsoOf_(raw, disp) {
  if (raw instanceof Date && !isNaN(raw.getTime())) return Utilities.formatDate(raw, sheetTz_(), 'yyyy-MM-dd');
  const s = String(disp || raw || '').trim();
  if (!s) return '';
  const iso = (y, m, d) => y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (m) { const ym = ym_(m[3], m[2]); return ym ? iso(ym.y, ym.m, Number(m[1])) : ''; }
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) { const ym = ym_(m[1], m[2]); return ym ? iso(ym.y, ym.m, Number(m[3])) : ''; }
  m = /^(\d{1,2})\s*(\D+?)\s*(\d{2,4})$/.exec(s);
  if (m) { const ym = ymOf_('', m[2] + ' ' + m[3]); return ym ? iso(ym.y, ym.m, Number(m[1])) : ''; }
  return '';
}

/* ------------------------------------------------------------------ */
/* แดชบอร์ดสรุปรายปี                                                     */
/* ------------------------------------------------------------------ */

/**
 * สรุปตาราง EXAT / BEM แยกปีและเดือน (ใช้คอลัมน์ "เดือน" = เดือนที่ลงบัญชี ถ้าว่างใช้ "วันที่")
 * cost = ค่าใช้จ่ายตามอัตรา, amount = ค่าอาหาร/รถคุ้มครองที่กรอกในชีท (EXAT)
 */
function getDashboard(token, fresh) {
  requireUser_(token, true); // แดชบอร์ด: เฉพาะผู้ดูแลระบบ
  const cache = CacheService.getScriptCache();
  const hit = fresh ? null : cache.get(DASH_CACHE_KEY);
  if (hit) return JSON.parse(hit);

  const rates = readRates_();
  const byYear = {};
  const newPart = () => ({
    count: 0, amount: 0, nights: 0, pending: 0, cost: 0, food: 0, charges: 0, noRate: 0,
    months: Array.from({ length: 12 }, () => ({ count: 0, amount: 0, nights: 0, cost: 0, food: 0, charges: 0, pending: 0 })),
  });
  // แยกตามหมวด รายเดือน: dims[หมวด][ชื่อ] = { e: { เดือน: [จุด, บาท] }, b: {...} } — เก็บเฉพาะเดือนที่มีข้อมูล
  const newDims = () => ({ place: {}, project: {}, expressway: {}, worker: {}, category: {} });
  const add = (dims, dim, name, side, m, cost) => {
    name = String(name || '').replace(/\s+/g, ' ').trim() || '(ไม่ระบุ)';
    const d = dims[dim][name] || (dims[dim][name] = {});
    const s = d[side] || (d[side] = {});
    const cell = s[m] || (s[m] = [0, 0]);
    cell[0]++;
    cell[1] += cost;
  };
  let unknown = 0;

  ['exat', 'bem'].forEach(key => {
    const rows = logRows_(key).rows;
    const costs = computeCosts_(rates, key.toUpperCase(), rows);
    const side = key === 'exat' ? 'e' : 'b';
    rows.forEach((r, i) => {
      if (!r.has) return;
      if (!r.ym) { unknown++; return; }
      const year = byYear[r.ym.y] || (byYear[r.ym.y] = { exat: newPart(), bem: newPart(), dims: newDims() });
      const part = year[key];
      const month = part.months[r.ym.m - 1];
      const c = costs[i];
      const cost = c.cost === '' ? 0 : c.cost;
      part.count++;
      month.count++;
      if (c.cost === '') part.noRate++;
      else {
        part.cost += cost;
        month.cost += cost;
        part.food += c.food || 0;
        month.food += c.food || 0;
        if (c.charged) { part.charges++; month.charges++; }
      }
      if (key === 'exat') {
        part.amount += r.fee;
        month.amount += r.fee;
      } else {
        if (/คิดค่ารถ/.test(r.feeText)) { part.nights++; month.nights++; }
        if (/^\s*รอ/.test(r.payment)) { part.pending++; month.pending++; }
      }
      add(year.dims, 'place', r.place, side, r.ym.m, cost);
      add(year.dims, 'project', r.project, side, r.ym.m, cost);
      add(year.dims, 'expressway', r.expressway, side, r.ym.m, cost);
      add(year.dims, 'worker', r.worker, side, r.ym.m, cost);
      add(year.dims, 'category', jobCategoryOf_(r.jobType), side, r.ym.m, cost);
    });
  });

  const out = {
    updatedAt: Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm'),
    years: Object.keys(byYear).map(Number).sort((a, b) => b - a),
    byYear,
    unknown,
    rates: rates.map(r => ({ provider: r.provider, expressways: r.expresswayText, rate: r.rate, every: r.every, food: r.food, from: r.from })),
  };
  const json = JSON.stringify(out);
  if (json.length < 95000) cache.put(DASH_CACHE_KEY, json, 300);
  return out;
}

/** เดือน/ปี จากเซลล์ — Date, "พ.ค.-22", "5 พ.ค. 22", "Sep-26", "16/9/2026" → { y: ค.ศ., m: 1–12 } */
function ymOf_(raw, disp) {
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return { y: Number(Utilities.formatDate(raw, sheetTz_(), 'yyyy')), m: Number(Utilities.formatDate(raw, sheetTz_(), 'M')) };
  }
  const s = String(disp || raw || '').trim();
  if (!s) return null;
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(s);
  if (m) return ym_(m[3], m[2]);
  m = /^(\d{4})-(\d{1,2})/.exec(s);
  if (m) return ym_(m[1], m[2]);
  const year = /(\d{2,4})\s*$/.exec(s);
  if (!year) return null;
  const flat = s.replace(/\./g, '');
  let mo = 0;
  THAI_MONTHS.forEach((t, i) => { if (!mo && flat.indexOf(t.replace(/\./g, '')) >= 0) mo = i + 1; });
  if (!mo) {
    const en = /([A-Za-z]{3})/.exec(s);
    if (en) mo = EN_MONTHS.findIndex(x => x.toLowerCase() === en[1].toLowerCase()) + 1;
  }
  return mo ? ym_(year[1], mo) : null;
}

/** ปี 2 หลัก: ต่ำกว่า 40 = ค.ศ. (22 → 2022) ไม่งั้น พ.ศ. (65 → 2022) / ปี 4 หลักที่เกิน 2400 = พ.ศ. */
function ym_(y, m) {
  y = Number(y);
  m = Number(m);
  if (y < 100) y += y >= 40 ? 2500 : 2000;
  if (y > 2400) y -= 543;
  return m >= 1 && m <= 12 ? { y, m } : null;
}

/* ------------------------------------------------------------------ */
/* ตารางจองรถคุ้มครอง (แท็บ Bookings) — ผู้จองส่งคำขอ ผู้ดูแลระบบอนุมัติ     */
/* ------------------------------------------------------------------ */

const BOOKING_SHEET = 'Bookings';
const BOOKING_HEADERS = [
  'id', 'title', 'date', 'time', 'mediaType', 'provider', 'expressway', 'meetingPoint', 'places', 'jobType', 'worker', 'note',
  'status', 'requestedBy', 'requestedByName', 'requestedAt', 'reviewedBy', 'reviewedByName', 'reviewedAt', 'reviewNote', 'updatedAt',
  'loggedRows', 'loggedAt', // แถวที่บันทึกลงตาราง EXAT / BEM แล้ว (กันบันทึกซ้ำ)
  'phone', // เบอร์ติดต่อผู้เข้างาน
  'prevStatus', 'cancelReason', 'cancelFiles', 'cancelledBy', 'cancelledByName', 'cancelledAt', 'removedRows', // การยกเลิก
  'jobCategory', // ประเภทงาน (หมวด) — ไว้กรองงาน ข้อความเต็มอยู่ใน jobType
  'placeTypes', // Media Type ของแต่ละจุด (บรรทัดตรงกับ places — ว่าง = ตามฐานข้อมูลป้าย / mediaType)
  'loggedPlaces', 'addedPlaces', // จุดที่บันทึกลงตารางแล้ว / จุดที่เพิ่ม-แทรกหลังอนุมัติ (รออนุมัติอีกครั้ง)
  'removedPlaces', // จุดที่บันทึกลงตารางแล้วแต่ผู้จองแก้ / เอาออก (รออนุมัติ — อนุมัติแล้วนำแถวออกจากตาราง)
  'changeFrom', // JSON { places, placeTypes, date, time } ของรายการที่อนุมัติล่าสุด — ไม่อนุมัติการแก้ไข = กลับเป็นรายการนี้
  'changedBy', 'changedByName', 'changedAt', // ผู้แก้ไข / แทรกจุดที่ไปล่าสุดหลังอนุมัติ (ผู้ใช้คนใดก็ได้)
  'loggedDate', // วันที่ของแถวในตาราง EXAT / BEM ระหว่างรออนุมัติการย้ายวันที่ (ว่าง = ตรงกับ date)
  'editQuota', // JSON { day, n, asked, askedBy } — ผู้ใช้แก้ไข / ย้ายวันที่ของการจองที่อนุมัติแล้วได้วันละ EDIT_LIMIT_PER_DAY ครั้ง
  'aiDecision', // JSON { at, result: approved|escalated|error, risk, reasons[], summary, model } — ผลพิจารณาล่าสุดของ AI (aiDecideBooking_)
];

// ประเภทงาน: เลือกหมวด + พิมพ์รายละเอียดเพิ่ม → บันทึกเป็นข้อความเดียว เช่น "งานติดตั้งสินค้า COM7"
// (ตาราง EXAT / BEM, File Accrue, File Clear ใช้ข้อความเต็มเหมือนเดิม — ข้อความขึ้นต้นด้วยหมวด จึงกรองในชีทได้)
const JOB_CATEGORIES = ['งานติดตั้งสินค้า', 'งานตรวจสอบโครงสร้างประจำปี', 'งานตรวจสอบระบบไฟฟ้า'];
const JOB_OTHER = 'อื่น ๆ';

function composeJobType_(category, detail) {
  const cat = String(category || '').trim();
  const d = String(detail || '').replace(/\s+/g, ' ').trim();
  if (JOB_CATEGORIES.indexOf(cat) < 0) return d;
  if (d && jobCategoryOf_(d) === cat) return d; // ข้อความบอกหมวดอยู่แล้ว (พิมพ์เอง / ข้อมูลเก่า เช่น "งานติดตั้งงานสินค้า D7")
  return (cat + ' ' + d).trim();
}

/** หมวดของข้อความประเภทงาน (ใช้กับข้อมูลเก่าที่ไม่ได้เลือกหมวด) */
function jobCategoryOf_(text) {
  const t = norm_(text);
  for (let i = 0; i < JOB_CATEGORIES.length; i++) if (t.indexOf(norm_(JOB_CATEGORIES[i])) === 0) return JOB_CATEGORIES[i];
  if (/ตรวจสอบโครงสร้าง|โครงสร้างประจำปี/.test(t)) return JOB_CATEGORIES[1];
  if (/ไฟฟ้า|ระบบไฟ|ไฟส่องสว่าง/.test(t)) return JOB_CATEGORIES[2];
  if (/ติดตั้ง|สินค้า/.test(t)) return JOB_CATEGORIES[0];
  return JOB_OTHER;
}
const BOOKING_FIELDS = ['title', 'date', 'time', 'mediaType', 'provider', 'expressway', 'meetingPoint', 'places', 'placeTypes', 'jobType', 'worker', 'phone', 'note'];
const MEDIA_TYPES = ['Flyover 2.0', 'Gateway Billboard', 'Mainline'];

function bookingsSheet_(create) {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(BOOKING_SHEET);
  if (!sh && create !== false) {
    sh = ss.insertSheet(BOOKING_SHEET);
    sh.getRange(1, 1, 1, BOOKING_HEADERS.length).setValues([BOOKING_HEADERS]);
    sh.getRange(1, 1, sh.getMaxRows(), BOOKING_HEADERS.length).setNumberFormat('@'); // เก็บเป็นข้อความ ไม่ให้ชีทแปลงวันที่เอง
    sh.setFrozenRows(1);
  } else if (sh && sh.getLastColumn() < BOOKING_HEADERS.length) {
    // แท็บเดิมก่อนมีคอลัมน์ใหม่ — เพิ่มคอลัมน์ให้พอ แล้วเขียนหัวตารางให้ครบ (ลำดับคอลัมน์เดิมไม่เปลี่ยน)
    const short = BOOKING_HEADERS.length - sh.getMaxColumns();
    if (short > 0) sh.insertColumnsAfter(sh.getMaxColumns(), short);
    sh.getRange(1, 1, 1, BOOKING_HEADERS.length).setValues([BOOKING_HEADERS]);
  }
  return sh;
}

function readBookings_(sh) {
  if (!sh || sh.getLastRow() < 2) return [];
  const values = sh.getDataRange().getDisplayValues();
  const head = values[0].map(h => String(h).trim());
  const idx = {};
  BOOKING_HEADERS.forEach(h => { idx[h] = head.indexOf(h); });
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    if (idx.id < 0 || !String(r[idx.id]).trim()) continue;
    const b = { row: i + 1 };
    BOOKING_HEADERS.forEach(h => { b[h] = idx[h] >= 0 ? String(r[idx[h]]) : ''; });
    out.push(b);
  }
  return out;
}

function writeBooking_(sh, row, b) {
  const range = sh.getRange(row, 1, 1, BOOKING_HEADERS.length);
  range.setNumberFormat('@');
  range.setValues([BOOKING_HEADERS.map(h => longText_(b[h]))]);
}

/** เหมือน text_ แต่ยาวได้ถึง 2,000 ตัวอักษร (รายละเอียด / จุดที่ไปหลายบรรทัด) */
function longText_(v) {
  let s = String(v === null || v === undefined ? '' : v).trim().slice(0, 2000);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

function canEditBooking_(b, user) {
  if (b.status === 'cancelled') return false;
  if (user.role === 'admin') return true;
  return b.requestedBy === user.username && (b.status === 'pending' || b.status === 'rejected');
}

/**
 * แก้ไข / แทรกจุดที่ไปในการจองที่อนุมัติแล้ว — ผู้ใช้ทุกคนในระบบ (ไม่ใช่เฉพาะผู้จอง) · ผู้ใช้ส่งแล้วต้องให้ผู้ดูแลระบบอนุมัติอีกครั้ง
 * รวมการจองที่รออนุมัติการแก้ไขอยู่ (แก้ซ้ำได้ก่อนผู้ดูแลระบบพิจารณา)
 */
function canAddBooking_(b, user) {
  if (b.status === 'approved') return true;
  return b.status === 'pending' && !!(b.loggedRows || b.changeFrom) && (user.role === 'admin' || !!user.username);
}

// ผู้ใช้ที่แก้การจองที่อนุมัติแล้ว (หรือบันทึกลงตารางแล้ว) แก้ได้เฉพาะวันที่ เวลา จุดที่ไป ชนิดป้าย และหมายเหตุ
// (แจ้งใช้รถ EXAT / BEM เปลี่ยนไม่ได้ — แถวอยู่คนละตาราง ต้องยกเลิกแล้วจองใหม่)
const ADD_LOCKED_FIELDS = ['provider'];
// ข้อมูลอื่นที่ผู้ใช้แก้ได้หลังอนุมัติ (ต้องรออนุมัติ · ไม่อนุมัติ = กลับเป็นค่าเดิม)
const BOOKING_INFO_FIELDS = [
  ['meetingPoint', 'จุดนัดพบ'], ['expressway', 'สายทาง'], ['jobType', 'ประเภทงาน'], ['jobCategory', ''], ['title', ''],
  ['worker', 'ผู้เข้างาน'], ['phone', 'เบอร์ติดต่อ'], ['mediaType', 'Media Type หลัก'], ['note', 'หมายเหตุ'],
];

/** ข้อมูลที่แก้ไขแล้วรออนุมัติ เช่น ["จุดนัดพบ: ด่าน A → ด่าน B"] (เทียบกับรายการที่อนุมัติล่าสุด) */
function fieldChanges_(b) {
  let from = null;
  try { from = b.changeFrom ? JSON.parse(b.changeFrom) : null; } catch (err) { from = null; }
  if (!from) return [];
  return BOOKING_INFO_FIELDS.filter(([k, label]) => label && from[k] !== undefined && norm_(from[k] || '') !== norm_(b[k] || ''))
    .map(([k, label]) => label + ': ' + (String(from[k] || '').trim() || '—') + ' → ' + (String(b[k] || '').trim() || '—'));
}

// ผู้ใช้ (ไม่ใช่ผู้ดูแลระบบ) ส่งแก้ไข / แทรกจุด / ย้ายวันที่ของการจองที่อนุมัติแล้วได้วันละกี่ครั้งต่อการจอง (ทุกครั้งยังต้องรออนุมัติ)
// ครบแล้ว → ต้องให้ผู้ดูแลระบบกด "อนุญาตให้แก้ไขเพิ่ม" ในการจองนั้นก่อน (ได้อีก EDIT_LIMIT_PER_DAY ครั้ง) · ผู้ดูแลระบบแก้ได้ไม่จำกัด
const EDIT_LIMIT_PER_DAY = 5;

function todayIso_() {
  return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd');
}

/** จำนวนครั้งที่แก้ไขวันนี้ของการจอง — ข้ามวันแล้วเริ่มนับใหม่ */
function editQuota_(b) {
  const today = todayIso_();
  let q = {};
  try { q = JSON.parse(b.editQuota || '{}') || {}; } catch (err) { q = {}; }
  return q.day === today ? Object.assign({ n: 0 }, q, { n: Number(q.n) || 0 }) : { day: today, n: 0 };
}

/** ผู้ดูแลระบบอนุญาตให้แก้ไขการจองนี้เพิ่มได้อีก EDIT_LIMIT_PER_DAY ครั้งในวันนี้ */
function unlockBookingEdits(token, id) {
  const user = requireUser_(token, true);
  let asked = '';
  const b = withLock_(() => {
    const sh = bookingsSheet_();
    const cur = readBookings_(sh).find(x => x.id === String(id || ''));
    if (!cur) throw new Error('ไม่พบการจองนี้');
    const q = editQuota_(cur);
    asked = q.askedBy || '';
    cur.editQuota = JSON.stringify({ day: q.day, n: 0, unlockedBy: user.username, unlockedAt: nowText_() });
    writeBooking_(sh, cur.row, cur);
    return cur;
  });
  audit_(user.username, 'unlock_booking_edits', BOOKING_SHEET, b.row, { id: b.id, askedBy: asked });
  if (asked) {
    pushToUsers_([asked], (u, badge) => ({ title: 'อนุญาตให้แก้ไขการจองเพิ่มแล้ว', body: (b.jobType || b.title || '') + ' · ' + bookingDateShort_(b.date) + '\nแก้ไขได้อีก ' + EDIT_LIMIT_PER_DAY + ' ครั้งวันนี้',
      badge, url: '/?booking=' + encodeURIComponent(b.id) + '&d=' + encodeURIComponent(b.date), tag: 'pf-' + b.id }), 'edit_unlocked', user.username);
  }
  return bookingOut_(b, user);
}

/** วันที่ของแถวในตาราง EXAT / BEM (ระหว่างรออนุมัติการย้าย แถวยังอยู่วันที่เดิม) */
function rowDate_(b) {
  return b.loggedDate || b.date;
}

/** การย้ายวันที่ / เวลาที่รออนุมัติ → { date, time } เดิม · ไม่มีการย้าย = null */
function pendingMove_(b) {
  let from = null;
  try { from = b.changeFrom ? JSON.parse(b.changeFrom) : null; } catch (err) { from = null; }
  const date = (from && from.date) || b.loggedDate || '';
  if (!date) return null;
  const time = from && from.time !== undefined ? String(from.time || '').trim() : String(b.time || '').trim();
  return date !== b.date || time !== String(b.time || '').trim() ? { date, time } : null;
}

/** "17 พ.ย. 69 22.00 น. → 26 พ.ย. 69 22.00 น." */
function moveText_(b) {
  const from = pendingMove_(b);
  if (!from) return '';
  const when = (d, t) => bookingDateShort_(d) + (t ? ' เวลา ' + t : '');
  return when(from.date, from.time) + ' → ' + when(b.date, String(b.time || '').trim());
}
// Media Type → คำนำหน้าโครงการในตาราง EXAT / BEM
const PROJECT_PREFIX = { 'Flyover 2.0': 'Flyover 2.0 ', 'Gateway Billboard': 'Gateway ', 'Mainline': 'Mainline ' };

function placeLines_(s) {
  return String(s || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
}

/** a ลบ b แบบนับซ้ำ (จุดเดียวกันไปสองครั้ง = สองจุด) */
function minusPlaces_(a, b) {
  const left = {};
  b.forEach(p => { const k = norm_(p); left[k] = (left[k] || 0) + 1; });
  return a.filter(p => {
    const k = norm_(p);
    if (left[k]) { left[k]--; return false; }
    return true;
  });
}

/** จุดที่บันทึกลงตารางแล้ว — การจองก่อนมีคอลัมน์ loggedPlaces: ทุกจุดตอนนั้นถูกบันทึกไปแล้ว */
function loggedPlaces_(b) {
  if (b.loggedPlaces) return placeLines_(b.loggedPlaces);
  return b.loggedRows ? placeLines_(b.places) : [];
}

/** จุดที่อนุมัติแล้วแต่ยังไม่ได้บันทึกลงตาราง (เพิ่ม/แทรกภายหลัง) */
function unloggedPlaces_(b) {
  return minusPlaces_(placeLines_(b.places), loggedPlaces_(b));
}

/** ชนิดป้ายจากฐานข้อมูลป้าย (Media Site) */
function locMediaType_(loc) {
  if (!loc) return '';
  if (/gateway/i.test(loc.mediaSite)) return 'Gateway Billboard';
  if (/mainline/i.test(loc.mediaSite + ' ' + loc.area)) return 'Mainline';
  return 'Flyover 2.0';
}

function bookingOut_(b, user) {
  const out = {};
  BOOKING_HEADERS.forEach(h => { out[h] = b[h] || ''; });
  out.mine = b.requestedBy === user.username;
  out.canEdit = canEditBooking_(b, user);
  out.canAdd = canAddBooking_(b, user);
  out.loggedPlaces = loggedPlaces_(b).join('\n');
  out.moveFrom = b.status === 'cancelled' ? null : pendingMove_(b);
  out.fieldChanges = b.status === 'pending' ? fieldChanges_(b) : [];
  const quota = editQuota_(b);
  out.editsToday = quota.n;
  out.editLimit = EDIT_LIMIT_PER_DAY;
  out.editBlocked = quota.n >= EDIT_LIMIT_PER_DAY;
  out.editAsked = quota.asked === quota.day;
  out.canCancel = canCancelBooking_(b, user);
  out.cancelNeedsProof = cancelNeedsProof_(b);
  out.cancelFiles = cancelFilesOut_(b.cancelFiles);
  out.canReview = user.role === 'admin' && b.status !== 'cancelled';
  out.canLog = user.role === 'admin' && b.status === 'approved' && (!b.loggedRows || unloggedPlaces_(b).length > 0);
  out.ai = aiDecisionOf_(b);
  return out;
}

function validateBooking_(form) {
  form = form || {};
  const f = {};
  BOOKING_FIELDS.forEach(k => { f[k] = String(form[k] === undefined || form[k] === null ? '' : form[k]).trim(); });
  if (form.jobCategory !== undefined) {
    const cat = String(form.jobCategory || '').trim();
    if (!cat) throw new Error('กรุณาเลือกประเภทงาน');
    if (JOB_CATEGORIES.indexOf(cat) < 0 && cat !== JOB_OTHER) throw new Error('ประเภทงานไม่ถูกต้อง');
    f.jobType = text_(composeJobType_(cat, form.jobDetail));
    f.jobCategory = cat;
  } else {
    f.jobCategory = jobCategoryOf_(f.jobType);
  }
  if (!f.jobType) throw new Error('กรุณากรอกประเภทงาน');
  f.expressway = expresswayOf_(f.expressway); // ไม่บังคับ แต่ถ้ากรอกต้องเป็นสายทางที่เลือกได้
  if (!f.title) f.title = f.jobType; // ไม่มีช่องลูกค้า/สินค้าแล้ว — ใช้ประเภทงานเป็นชื่อการจอง
  if (!f.worker) throw new Error('กรุณากรอกชื่อผู้เข้างาน');
  if (!f.phone) throw new Error('กรุณากรอกเบอร์ติดต่อผู้เข้างาน');
  if (!/^[0-9+][0-9\-\s]{7,14}$/.test(f.phone)) throw new Error('เบอร์ติดต่อไม่ถูกต้อง เช่น 061-895-3563');
  parseDate_(f.date);
  if (f.provider !== 'EXAT' && f.provider !== 'BEM') throw new Error('กรุณาเลือกแจ้งใช้รถ EXAT หรือ BEM');
  if (f.provider === 'BEM') f.expressway = bemExpressway_(f.expressway);
  // จุดที่ไป + Media Type ของแต่ละจุด (บรรทัดตรงกัน) — การจองเดียวมีหลายชนิดป้ายได้
  const rawTypes = f.placeTypes.split(/\r?\n/);
  const pairs = f.places.split(/\r?\n/).map((p, i) => [p.trim(), String(rawTypes[i] || '').trim()]).filter(x => x[0]);
  const types = pairs.map(x => (MEDIA_TYPES.indexOf(x[1]) >= 0 ? x[1] : ''));
  f.places = pairs.map(x => x[0]).join('\n');
  f.placeTypes = types.some(Boolean) ? types.join('\n') : '';
  if (!f.places) throw new Error('กรุณากรอกจุดที่ไปอย่างน้อย 1 จุด');
  if (!f.mediaType) f.mediaType = types.find(Boolean) || '';
  if (!f.mediaType) throw new Error('กรุณาเลือก Media Type');
  return f;
}

function nowText_() {
  return Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm');
}

/** การจองช่วงวันที่ from–to (ISO) + รายการรออนุมัติทั้งหมด (เฉพาะผู้ดูแลระบบ) */
function listBookings(token, from, to) {
  const user = requireUser_(token);
  const all = readBookings_(bookingsSheet_(false));
  const inRange = all.filter(b => b.status !== 'cancelled' && (!from || b.date >= from) && (!to || b.date <= to));
  const pending = all.filter(b => b.status === 'pending').sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  return {
    bookings: inRange.map(b => bookingOut_(b, user)),
    pending: user.role === 'admin' ? pending.map(b => bookingOut_(b, user)) : [],
    holidays: holidaysBetween_(from, to),
  };
}

/** สร้าง (ไม่มี id) หรือแก้ไขการจอง */
function saveBooking(token, form) {
  const user = requireUser_(token);
  const f = validateBooking_(form);
  // จุดที่อยู่ในฐานข้อมูลป้ายต้องเป็นของ EXAT / BEM ตามที่แจ้งใช้รถ (หน้าเว็บตรวจแล้ว — ตรวจซ้ำที่เซิร์ฟเวอร์)
  const locs = sharedAppData_().locations;
  // จุดที่อยู่ในการจองเดิมแล้ว (เช่นจองก่อนมีการตรวจเจ้าของจุด) ไม่ตรวจซ้ำ — ตรวจเฉพาะจุดที่เพิ่มใหม่
  const editId = String((form && form.id) || '').trim();
  const prev = editId ? readBookings_(bookingsSheet_()).find(x => x.id === editId) : null;
  const checkPlaces = prev && prev.provider === f.provider ? minusPlaces_(placeLines_(f.places), placeLines_(prev.places).concat(placeLines_(prev.loggedPlaces))) : placeLines_(f.places);
  checkPlaces.forEach(p => {
    const np = norm_(p);
    const loc = locs.find(l => norm_(l.area) === np || (l.code && norm_(l.code) === np));
    if (loc && !placeAllowed_(loc, f.provider)) {
      throw new Error(placeRuleText_(loc, f.provider));
    }
  });
  const id = String((form && form.id) || '').trim();
  let notice = ''; // แจ้งผู้ดูแลระบบหลังบันทึก: จองใหม่ หรือแก้แล้วส่งขออนุมัติใหม่
  let limitHit = null;
  const saved = withLock_(() => {
    const sh = bookingsSheet_();
    const now = nowText_();
    let b;
    if (id) {
      b = readBookings_(sh).find(x => x.id === id);
      if (!b) throw new Error('ไม่พบการจองนี้ อาจถูกลบไปแล้ว');
      const isAdmin = user.role === 'admin';
      // ผู้จอง: การจองที่อนุมัติแล้ว หรือบันทึกลงตารางแล้ว → เพิ่ม / แทรกจุดที่ไปได้อย่างเดียว (ข้อมูลอื่นคงเดิม)
      const addOnly = !isAdmin && b.status !== 'cancelled' && (b.status === 'approved' || !!b.loggedRows || !!b.changeFrom);
      if (!(addOnly ? canAddBooking_(b, user) || b.requestedBy === user.username : canEditBooking_(b, user))) throw new Error('แก้ไขได้เฉพาะการจองของคุณที่ยังไม่ได้อนุมัติ — ติดต่อผู้ดูแลระบบ');
      if (addOnly) ADD_LOCKED_FIELDS.forEach(k => { f[k] = b[k]; });
      const oldPlaces = placeLines_(b.places);
      const newPlaces = placeLines_(f.places);
      // แก้ / เอาออก / แทรกจุดที่ไปได้ทั้งหมด (รวมจุดที่บันทึกลงตารางแล้ว) — ผู้จองต้องรออนุมัติ ผู้ดูแลระบบปรับตารางทันที
      const added = minusPlaces_(newPlaces, oldPlaces);
      const removedNow = minusPlaces_(oldPlaces, newPlaces);
      // ย้ายวันที่ / เวลา — แถวในตารางยังอยู่วันที่เดิมจนกว่าผู้ดูแลระบบจะอนุมัติ
      const moved = f.date !== b.date || f.time !== String(b.time || '').trim();
      // ข้อมูลอื่น (จุดนัดพบ สายทาง ประเภทงาน ผู้เข้างาน เบอร์ Media Type ของจุด หมายเหตุ)
      // (ไม่นับ jobCategory / title ที่คำนวณจากประเภทงาน · Media Type หลักของการจองเก่าที่ว่างไว้ไม่นับ)
      const infoChanged = BOOKING_INFO_FIELDS.some(([k, label]) => label && !(k === 'mediaType' && !b.mediaType) &&
        norm_(f[k] === undefined ? '' : f[k]) !== norm_(b[k] || '')) ||
        // ชนิดป้ายเทียบค่าที่ใช้จริง — การจองเก่าที่ placeTypes ว่าง (= ตามฐานข้อมูลป้าย / mediaType) ไม่นับว่าแก้ เมื่อหน้าเว็บส่งค่าเดิมมาครบทุกจุด
        placeTypesOf_(f).join('\n') !== placeTypesOf_(b).join('\n') || f.places !== b.places;
      if (addOnly && b.status === 'approved' && !moved && !added.length && !removedNow.length && !infoChanged) {
        throw new Error('ยังไม่ได้แก้ไข — แก้ข้อมูล ย้ายวันที่ หรือแก้ เพิ่ม แทรกจุดที่ไปอย่างน้อย 1 อย่าง');
      }
      // จำกัดวันละ EDIT_LIMIT_PER_DAY ครั้งต่อการจอง (ผู้ใช้เท่านั้น) — ครบแล้วต้องให้ผู้ดูแลระบบอนุญาตก่อน
      const quota = editQuota_(b);
      const counts = addOnly && (moved || added.length || removedNow.length || infoChanged);
      if (counts && quota.n >= EDIT_LIMIT_PER_DAY) {
        limitHit = { b: Object.assign({}, b), notify: quota.asked !== quota.day };
        if (limitHit.notify) {
          b.editQuota = JSON.stringify(Object.assign(quota, { asked: quota.day, askedBy: user.username }));
          writeBooking_(sh, b.row, b); // เปลี่ยนเฉพาะช่องนับครั้ง — ข้อมูลการจองไม่เปลี่ยน
        }
        return null;
      }
      if (counts) quota.n += 1;
      if (b.loggedRows && !b.loggedPlaces) b.loggedPlaces = oldPlaces.join('\n');
      const wasApproved = b.status === 'approved';
      const before = { places: b.places, placeTypes: b.placeTypes, date: b.date, time: b.time };
      BOOKING_INFO_FIELDS.forEach(([k]) => { before[k] = b[k] || ''; });
      if (b.loggedRows && f.date !== b.date && !b.loggedDate) b.loggedDate = b.date;
      if (b.changeFrom) {
        // รายการแก้ไขที่ค้างอนุมัติจากรุ่นก่อน (จำแค่จุดที่ไป / วันที่) — เติมค่าเดิมของช่องที่ยังไม่ได้จำ (ค่าตอนนี้ยังเป็นค่าที่อนุมัติ)
        try {
          const prevFrom = JSON.parse(b.changeFrom);
          let patched = false;
          Object.keys(before).forEach(k => { if (prevFrom[k] === undefined) { prevFrom[k] = before[k]; patched = true; } });
          if (patched) b.changeFrom = JSON.stringify(prevFrom);
        } catch (err) { /* ข้อมูลเดิมอ่านไม่ได้ — คงไว้ */ }
      }
      Object.assign(b, f, { updatedAt: now });
      if (counts) b.editQuota = JSON.stringify(quota);
      if (b.loggedDate === b.date) b.loggedDate = ''; // ย้ายกลับมาวันที่เดิม = แถวตรงกันแล้ว
      const logged = placeLines_(b.loggedPlaces);
      if (b.loggedRows) {
        b.addedPlaces = minusPlaces_(newPlaces, logged).join('\n');
        b.removedPlaces = minusPlaces_(logged, newPlaces).join('\n');
      }
      const changed = moved || added.length || removedNow.length || infoChanged;
      if (wasApproved && changed && !isAdmin) {
        b.status = 'pending'; // ย้ายวันที่ / แก้ไข / แทรกจุดที่ไป → อนุมัติอีกครั้ง (อนุมัติแล้วปรับตารางให้ตรง)
        b.reviewedAt = '';
        if (!b.changeFrom) b.changeFrom = JSON.stringify(before);
        if (!b.loggedRows) { b.addedPlaces = added.join('\n'); b.removedPlaces = ''; }
        notice = moved ? 'dateMove' : 'addition';
      } else if (!isAdmin && b.status === 'rejected') {
        b.status = 'pending'; // แก้แล้วส่งขออนุมัติใหม่
        b.reviewedAt = '';
        notice = moved && b.loggedRows ? 'dateMove' : b.addedPlaces ? 'addition' : 'resubmit';
      } else if (!isAdmin && moved && b.status === 'pending' && b.changeFrom) {
        notice = 'dateMove'; // รออนุมัติการแก้ไขอยู่ แล้วย้ายวันที่เพิ่ม — แจ้งผู้ดูแลระบบอีกครั้ง
      }
      if ((addOnly || wasApproved) && changed) {
        b.changedBy = user.username; // ผู้แก้ไขล่าสุด (อาจไม่ใช่ผู้จอง)
        b.changedByName = user.fullName || user.username;
        b.changedAt = now;
      }
      writeBooking_(sh, b.row, b);
      audit_(user.username, moved ? 'move_booking_date' : added.length || removedNow.length ? 'change_booking_places' : 'update_booking', BOOKING_SHEET, b.row,
        { id: b.id, status: b.status, from: moved ? before.date + ' ' + before.time : '', to: moved ? b.date + ' ' + b.time : '', added: added.join(', '), removed: removedNow.join(', '), owner: b.requestedBy });
    } else {
      b = Object.assign({
        id: 'B' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 36 * 36).toString(36).toUpperCase(),
        status: 'pending', requestedBy: user.username, requestedByName: user.fullName || user.username, requestedAt: now,
        reviewedBy: '', reviewedByName: '', reviewedAt: '', reviewNote: '', updatedAt: now,
      }, f);
      b.row = Math.max(sh.getLastRow(), 1) + 1;
      writeBooking_(sh, b.row, b);
      audit_(user.username, 'create_booking', BOOKING_SHEET, b.row, { id: b.id, date: b.date, title: b.title });
      notice = 'pending';
    }
    return b;
  });
  if (limitHit) {
    audit_(user.username, 'edit_limit_reached', BOOKING_SHEET, limitHit.b.row, { id: limitHit.b.id, limit: EDIT_LIMIT_PER_DAY });
    if (limitHit.notify) { // แจ้งผู้ดูแลระบบครั้งเดียวต่อวัน
      notifyAdmins_('editLimit', Object.assign({}, limitHit.b, { changedBy: user.username, changedByName: user.fullName || user.username }), user.username);
      pushAdmins_('editLimit', Object.assign({}, limitHit.b, { changedByName: user.fullName || user.username }), user.username);
    }
    throw new Error('วันนี้แก้ไขการจองนี้ครบ ' + EDIT_LIMIT_PER_DAY + ' ครั้งแล้ว — ต้องให้ผู้ดูแลระบบกด “อนุญาตให้แก้ไขเพิ่ม” ในการจองนี้ก่อน' +
      (limitHit.notify ? ' (แจ้งผู้ดูแลระบบให้แล้ว)' : ''));
  }
  // ผู้ดูแลระบบย้ายวันที่ / แก้จุดที่ไปของการจองที่อนุมัติและบันทึกแล้ว → ปรับตารางทันที (ไม่ต้องอนุมัติซ้ำ)
  // (รวมสายทาง ประเภทงาน ผู้เข้างาน Media Type ที่แก้ — แถวในตารางเปลี่ยนตาม)
  // การจองที่รออนุมัติ → AI พิจารณาทันที: ผ่านกฎของโค้ดทุกข้อ + AI ประเมินว่าความเสี่ยงต่ำ = อนุมัติเอง (บันทึกลงตารางให้)
  // ไม่ผ่าน / AI ไม่พร้อม = รอผู้ดูแลระบบเหมือนเดิม พร้อมเหตุผลจาก AI ในอีเมลแจ้งเตือน
  let ai = null;
  if (notice && saved.status === 'pending') {
    try {
      ai = aiDecideBooking_(saved.id);
    } catch (err) {
      ai = { skipped: false, decided: false, auto: false, guard: [], reasons: [], error: String((err && err.message) || err).slice(0, 300) };
    }
  }
  if (ai && ai.auto && ai.result) {
    const cur = readBookings_(bookingsSheet_()).find(x => x.id === saved.id) || saved;
    // ผลจาก reviewBookingAs_ คิดสิทธิ์ในมุมของ AI (ผู้ดูแลระบบ) — คิดใหม่ในมุมของผู้จอง แต่คงผลการบันทึกลงตารางไว้
    const done = Object.assign({}, ai.result, bookingOut_(cur, user));
    done.notifyBooker = ai.result.notify;
    done.notify = notifyAdmins_('aiApproved', cur, AI_REVIEWER.username);
    done.push = pushAdmins_('aiApproved', cur, user.username);
    done.ai = aiOut_(ai);
    return done;
  }
  const fresh = ai && !ai.skipped ? readBookings_(bookingsSheet_()).find(x => x.id === saved.id) || saved : saved;
  const out = user.role === 'admin' && saved.status === 'approved' && saved.loggedRows
    ? syncApprovedPlaces_(saved, user) : bookingOut_(fresh, user);
  if (notice) {
    out.notify = notifyAdmins_(notice, fresh, user.username);
    out.push = pushAdmins_(notice, fresh, user.username);
  }
  out.ai = ai ? aiOut_(ai) : null;
  return out;
}

/** ผู้ดูแลระบบอนุมัติ / ไม่อนุมัติ */
function reviewBooking(token, id, decision, note) {
  return reviewBookingAs_(requireUser_(token, true), id, decision, note);
}

/** อนุมัติ / ไม่อนุมัติในนามของ user (ผู้ดูแลระบบ หรือ AI_REVIEWER ที่อนุมัติอัตโนมัติ — onlyPending: ข้ามถ้ามีคนพิจารณาไปก่อนแล้ว) */
function reviewBookingAs_(user, id, decision, note, onlyPending) {
  if (decision !== 'approved' && decision !== 'rejected') throw new Error('ผลการพิจารณาไม่ถูกต้อง');
  const reviewed = withLock_(() => {
    const sh = bookingsSheet_();
    const b = readBookings_(sh).find(x => x.id === String(id || ''));
    if (!b) throw new Error('ไม่พบการจองนี้');
    if (b.status === 'cancelled') throw new Error('การจองนี้ถูกยกเลิกแล้ว');
    if (onlyPending && b.status !== 'pending') return null;
    const now = nowText_();
    let kind = decision;
    let from = null;
    try { from = b.changeFrom ? JSON.parse(b.changeFrom) : null; } catch (err) { from = null; }
    const moveNote = moveText_(b); // ข้อความย้ายวันที่สำหรับอีเมล (อ่านก่อนล้าง changeFrom)
    if (decision === 'rejected' && from) {
      // ไม่อนุมัติการย้ายวันที่ / แก้ไข / แทรกจุด → กลับเป็นรายการเดิมที่อนุมัติแล้ว (ตารางไม่เปลี่ยน)
      Object.assign(b, { places: from.places || b.places, placeTypes: from.placeTypes || '', status: 'approved', addedPlaces: '', removedPlaces: '', changeFrom: '', changedBy: '', changedByName: '', changedAt: '' });
      if (from.date) Object.assign(b, { date: from.date, time: from.time === undefined ? b.time : from.time, loggedDate: '' });
      BOOKING_INFO_FIELDS.forEach(([k]) => { if (from[k] !== undefined) b[k] = from[k]; });
      kind = 'changeRejected';
    } else {
      b.status = decision;
      if (decision === 'approved') b.changeFrom = '';
    }
    Object.assign(b, { reviewedBy: user.username, reviewedByName: user.fullName || user.username, reviewedAt: now, reviewNote: String(note || '').trim(), updatedAt: now });
    writeBooking_(sh, b.row, b);
    audit_(user.username, decision === 'approved' ? 'approve_booking' : kind === 'changeRejected' ? 'reject_booking_change' : 'reject_booking', BOOKING_SHEET, b.row, { id: b.id, note: b.reviewNote });
    b.kind = kind;
    b.moveNote = moveNote;
    return b;
  });
  if (!reviewed) return null;
  // อนุมัติแล้ว → ปรับตาราง EXAT / BEM ให้ตรง (ครั้งแรกบันทึกทุกจุด · แก้ไขภายหลัง = ย้ายวันที่ + นำจุดที่เอาออกออก + บันทึกจุดใหม่)
  const added = reviewed.addedPlaces;
  const removed = reviewed.removedPlaces;
  const out = decision === 'approved' ? syncApprovedPlaces_(reviewed, user) : bookingOut_(reviewed, user);
  // แจ้งผู้จองทางอีเมล (อนุมัติ / ไม่อนุมัติ) — ส่งไม่สำเร็จไม่กระทบผลการพิจารณา
  out.notify = notifyBooker_(reviewed.kind, Object.assign({}, reviewed, { loggedRows: out.loggedRows || reviewed.loggedRows, addedPlaces: added, removedPlaces: removed }), user.username);
  out.push = pushBooker_(reviewed.kind, reviewed, user.username);
  return out;
}

/** การจองที่อนุมัติแล้ว: ย้ายแถวไปวันที่ใหม่ นำจุดที่เอาออกออกจากตาราง แล้วบันทึกจุดที่ยังไม่ได้บันทึก (ครั้งแรก = ทุกจุด) */
function syncApprovedPlaces_(b, user) {
  let move = null;
  if (b.loggedRows && b.loggedDate) {
    try {
      move = moveLoggedRows_(b, user);
    } catch (err) {
      move = { moved: [], skipped: [], error: String((err && err.message) || err) };
    }
    b = readBookings_(bookingsSheet_()).find(x => x.id === b.id) || b;
  }
  const out = syncPlacesAfterMove_(b, user);
  if (move) out.move = { moved: move.moved, skipped: move.skipped, error: move.error || '', date: b.date };
  return out;
}

/**
 * ย้ายแถวของการจองในตาราง EXAT / BEM จาก loggedDate ไปวันที่ใหม่ (เลขลำดับและตำแหน่งแถวคงเดิม) แล้วคิดค่าใช้จ่ายของทั้งสองวันใหม่
 * แก้เฉพาะแถวที่เลขลำดับและวันที่ตรงกับการจอง — ถ้ามีคนแก้ชีทไปแล้วจะข้ามและแจ้งเตือน
 */
function moveLoggedRows_(b, user) {
  const from = b.loggedDate;
  const to = b.date;
  const m = /^(EXAT|BEM)\s*ลำดับ\s*(.+)$/.exec(String(b.loggedRows || '').trim());
  const key = m ? m[1].toLowerCase() : '';
  const nos = m ? m[2].split(/[,\s]+/).map(Number).filter(n => isFinite(n) && n > 0) : [];
  const toDate = parseDate_(to);
  const res = withLock_(() => {
    const out = { key, moved: [], skipped: [], warnings: [] };
    if (m) {
      const t = findTable_(key);
      const sh = t.sheet;
      const noCol = colIndex_(t.headers, 'ลำดับ');
      const dateCol = colIndex_(t.headers, 'วันที่');
      const monthCol = colIndex_(t.headers, 'เดือน');
      const start = t.headerRow + 1;
      const lastRow = sh.getLastRow();
      if (noCol < 0 || dateCol < 0 || lastRow < start) {
        out.skipped = nos.map(n => n + ' (ไม่พบแถว)');
      } else {
        const range = sh.getRange(start, 1, lastRow - start + 1, t.width);
        const vals = range.getValues();
        const disp = range.getDisplayValues();
        nos.forEach(no => {
          const i = vals.findIndex(r => Number(r[noCol]) === no);
          if (i < 0) { out.skipped.push(no + ' (ไม่พบแถว)'); return; }
          const cur = dateIsoOf_(vals[i][dateCol], disp[i][dateCol]);
          if (cur === to) { out.moved.push(no); return; } // ย้ายไปแล้ว
          if (cur !== from) { out.skipped.push(no + ' (วันที่ในชีทไม่ตรงกับการจอง)'); return; }
          const row = start + i;
          writeCellValidated_(sh.getRange(row, dateCol + 1), dateValue_(toDate, vals[i][dateCol]), t.rawHeaders[dateCol] || '', out.warnings);
          if (monthCol >= 0 && from.slice(0, 7) !== to.slice(0, 7)) {
            writeCellValidated_(sh.getRange(row, monthCol + 1), monthValue_(toDate, vals[i][monthCol]), t.rawHeaders[monthCol] || '', out.warnings);
          }
          out.moved.push(no);
        });
      }
    }
    const shB = bookingsSheet_();
    const cur = readBookings_(shB).find(x => x.id === b.id);
    if (cur) {
      cur.loggedDate = '';
      writeBooking_(shB, cur.row, cur);
    }
    SpreadsheetApp.flush();
    return out;
  });
  if (res.moved.length) afterLogSaved_(key, [from, to]);
  audit_(user.username, 'move_logged_rows', BOOKING_SHEET, b.row, { id: b.id, from, to, moved: res.moved, skipped: res.skipped, warnings: res.warnings });
  return res;
}

function syncPlacesAfterMove_(b, user) {
  let unlog = null;
  // จุดที่แก้ (เอาออก 1 + เพิ่ม 1) → เขียนจุดใหม่ทับแถวเดิมของการจองนี้ เลขลำดับและแถวอื่นในตารางไม่เปลี่ยน
  let replaced = null;
  if (b.loggedRows && placeLines_(b.removedPlaces).length && unloggedPlaces_(b).length) {
    try {
      replaced = replaceLoggedPlaces_(b, user);
      if (replaced) b = readBookings_(bookingsSheet_()).find(x => x.id === b.id) || b;
    } catch (err) {
      console.error('replaceLoggedPlaces_ failed', err); // ใช้วิธีเดิม (นำออก + บันทึกใหม่) ต่อ
    }
  }
  if (b.loggedRows && placeLines_(b.removedPlaces).length) {
    unlog = unlogPlaces_(b, user);
    b = readBookings_(bookingsSheet_()).find(x => x.id === b.id) || b;
  }
  const needLog = !b.loggedRows || unloggedPlaces_(b).length > 0;
  const out = needLog ? logBookingSafe_(b, user) : bookingOut_(b, user);
  if (unlog) out.unlog = { removed: unlog.removed, skipped: unlog.skipped };
  if (replaced) out.replaced = replaced.rows;
  // ข้อมูลที่แก้ (สายทาง ประเภทงาน ผู้เข้างาน Media Type) → แถวในตารางของการจองนี้ให้ตรง (เขียนเฉพาะช่องที่ต่าง)
  try {
    const fresh = readBookings_(bookingsSheet_()).find(x => x.id === b.id) || b;
    const refreshed = fresh.loggedRows ? refreshLoggedRows_(fresh, user) : null;
    if (refreshed) out.refreshed = refreshed;
  } catch (err) {
    console.error('refreshLoggedRows_ failed', err);
  }
  return out;
}

/** แถวของการจองในตาราง EXAT / BEM: สายทาง โครงการ ประเภทงาน ผู้เข้างาน ให้ตรงกับการจอง — เลขลำดับ วันที่ ค่าอาหาร / ค่ารถ ไม่เปลี่ยน */
function refreshLoggedRows_(b, user) {
  const m = /^(EXAT|BEM)\s*ลำดับ\s*(.+)$/.exec(String(b.loggedRows || '').trim());
  if (!m) return null;
  const key = m[1].toLowerCase();
  const built = bookingToForms_(b, false);
  if (built.key !== key) return null;
  const queue = {};
  built.forms.forEach(f => { const k = norm_(f.place); (queue[k] = queue[k] || []).push(f); });
  const nos = m[2].split(/[,\s]+/).map(Number).filter(n => isFinite(n) && n > 0);
  const res = withLock_(() => {
    const t = findTable_(key);
    const sh = t.sheet;
    const c = name => colIndex_(t.headers, name);
    const noCol = c('ลำดับ'), dateCol = c('วันที่'), placeCol = c('สถานที่');
    const start = t.headerRow + 1;
    const lastRow = sh.getLastRow();
    if (noCol < 0 || dateCol < 0 || placeCol < 0 || lastRow < start) return null;
    const range = sh.getRange(start, 1, lastRow - start + 1, t.width);
    const vals = range.getValues();
    const disp = range.getDisplayValues();
    const changes = [];
    nos.forEach(no => {
      const i = vals.findIndex(r => Number(r[noCol]) === no);
      if (i < 0 || dateIsoOf_(vals[i][dateCol], disp[i][dateCol]) !== b.date) return;
      const f = (queue[norm_(vals[i][placeCol])] || []).shift();
      if (!f) return;
      const warnings = [];
      [['สายทาง', f.expressway], ['โครงการ', f.project], ['ประเภทงาน', f.jobType], ['ผู้เข้างาน', f.worker]].forEach(([name, value]) => {
        const ci = c(name);
        const v = text_(value);
        if (ci < 0 || !v || norm_(disp[i][ci]) === norm_(v)) return;
        writeCellValidated_(sh.getRange(start + i, ci + 1), v, t.rawHeaders[ci] || '', warnings);
        changes.push(no + ' ' + name + ': ' + String(disp[i][ci]).trim() + ' → ' + v);
      });
    });
    if (changes.length) SpreadsheetApp.flush();
    return changes.length ? { key, changes } : null;
  });
  if (!res) return null;
  afterLogSaved_(key, [b.date]); // สายทางเปลี่ยน → อัตราค่ารถอาจเปลี่ยน
  audit_(user.username, 'refresh_logged_rows', BOOKING_SHEET, b.row, { id: b.id, changes: res.changes });
  return res.changes;
}

/**
 * แถวของจุดที่ถูกแก้ (removedPlaces) → เขียนจุดใหม่ (จุดที่ยังไม่บันทึก) ทับในแถวเดิม ทีละคู่
 * เปลี่ยนเฉพาะสถานที่ สายทาง โครงการ ประเภทงาน ผู้เข้างาน — เลขลำดับ วันที่ และค่าอาหาร / ค่ารถของแถวนั้นคงเดิม
 * จุดที่เหลือ (เอาออกมากกว่าเพิ่ม / เพิ่มมากกว่าเอาออก) ใช้วิธีเดิม: นำแถวออก / บันทึกต่อท้าย
 */
function replaceLoggedPlaces_(b, user) {
  const m = /^(EXAT|BEM)\s*ลำดับ\s*(.+)$/.exec(String(b.loggedRows || '').trim());
  if (!m) return null;
  const key = m[1].toLowerCase();
  const built = bookingToForms_(b, true); // จุดที่ยังไม่ได้บันทึก (จุดใหม่) เรียงตามรายการจุดที่ไป
  if (built.key !== key || !built.forms.length) return null;
  const forms = built.forms.map(f => validateLogForm_(key, f));
  const nos = m[2].split(/[,\s]+/).map(Number).filter(n => isFinite(n) && n > 0);
  const removed = placeLines_(b.removedPlaces);
  const res = withLock_(() => {
    const t = findTable_(key);
    const sh = t.sheet;
    const c = name => colIndex_(t.headers, name);
    const noCol = c('ลำดับ'), dateCol = c('วันที่'), placeCol = c('สถานที่');
    const start = t.headerRow + 1;
    const lastRow = sh.getLastRow();
    if (noCol < 0 || dateCol < 0 || placeCol < 0 || lastRow < start) return null;
    const range = sh.getRange(start, 1, lastRow - start + 1, t.width);
    const vals = range.getValues();
    const disp = range.getDisplayValues();
    const locs = readLocations_();
    const resolve = p => {
      const np = norm_(p);
      const loc = locs.find(l => norm_(l.area) === np) || locs.find(l => l.code && norm_(l.code) === np) || locs.find(l => np.length >= 6 && norm_(l.area).indexOf(np) >= 0);
      return norm_(loc ? loc.area : p);
    };
    const mine = nos.map(no => ({ no, i: vals.findIndex(r => Number(r[noCol]) === no) }))
      .filter(x => x.i >= 0 && dateIsoOf_(vals[x.i][dateCol], disp[x.i][dateCol]) === rowDate_(b));
    const used = {};
    const done = [];
    removed.forEach(p => {
      if (done.length >= forms.length) return;
      const k = resolve(p);
      const hit = mine.find(x => !used[x.no] && norm_(vals[x.i][placeCol]) === k);
      if (!hit) return;
      used[hit.no] = true;
      const f = forms[done.length];
      const row = start + hit.i;
      const warnings = [];
      [['สถานที่', text_(f.place)], ['สายทาง', text_(f.expressway)], ['โครงการ', text_(f.project)], ['ประเภทงาน', text_(f.jobType)], ['ผู้เข้างาน', text_(f.worker)]]
        .forEach(([name, value]) => { const ci = c(name); if (ci >= 0) writeCellValidated_(sh.getRange(row, ci + 1), value, t.rawHeaders[ci] || '', warnings); });
      done.push({ no: hit.no, from: p, to: String(f.place), warnings });
    });
    if (!done.length) return null;
    // จดในการจอง: จุดเดิมที่ถูกแทน → ไม่ต้องนำออก · จุดใหม่ที่เขียนทับ → บันทึกแล้ว
    const shB = bookingsSheet_();
    const cur = readBookings_(shB).find(x => x.id === b.id);
    if (cur) {
      const fromList = done.map(d => d.from);
      // จุดใหม่ในรายการจุดที่ไป (ชื่อตามที่ผู้ใช้เลือก) ที่ถูกเขียนลงแถว — นับตามลำดับของจุดที่ยังไม่บันทึก
      const newNames = unloggedPlaces_(cur).slice(0, done.length);
      cur.loggedPlaces = minusPlaces_(loggedPlaces_(cur), fromList).concat(newNames).join('\n');
      cur.removedPlaces = minusPlaces_(placeLines_(cur.removedPlaces), fromList).join('\n');
      cur.addedPlaces = minusPlaces_(placeLines_(cur.addedPlaces), newNames).join('\n');
      writeBooking_(shB, cur.row, cur);
    }
    SpreadsheetApp.flush();
    return { key, rows: done.map(d => ({ no: d.no, from: d.from, to: d.to })) };
  });
  if (!res) return null;
  afterLogSaved_(key, [rowDate_(b)]);
  audit_(user.username, 'replace_logged_places', BOOKING_SHEET, b.row, { id: b.id, rows: res.rows });
  return res;
}

/**
 * นำแถวของจุดที่ผู้จองแก้ / เอาออก (removedPlaces) ออกจากตาราง EXAT / BEM — เฉพาะแถวของการจองนี้ (เลขลำดับ + วันที่ + สถานที่ตรง)
 * ค่าอาหาร / ค่ารถของคืนนั้นอยู่ที่แถวที่ถูกเอาออก → ย้ายไปแถวแรกที่เหลือของการจอง · แล้วลบแถวว่าง + รันเลขใหม่
 */
function unlogPlaces_(b, user) {
  const m = /^(EXAT|BEM)\s*ลำดับ\s*(.+)$/.exec(String(b.loggedRows || '').trim());
  if (!m) return { removed: [], skipped: placeLines_(b.removedPlaces) };
  const key = m[1].toLowerCase();
  const nos = m[2].split(/[,\s]+/).map(Number).filter(n => isFinite(n) && n > 0);
  const toRemove = placeLines_(b.removedPlaces);
  const res = withLock_(() => {
    const t = findTable_(key);
    const sh = t.sheet;
    const c = name => colIndex_(t.headers, name);
    const noCol = c('ลำดับ'), dateCol = c('วันที่'), placeCol = c('สถานที่');
    const start = t.headerRow + 1;
    const lastRow = sh.getLastRow();
    const out = { key, removed: [], skipped: [] };
    if (noCol < 0 || dateCol < 0 || placeCol < 0 || lastRow < start) { out.skipped = toRemove; return out; }
    const range = sh.getRange(start, 1, lastRow - start + 1, t.width);
    const vals = range.getValues();
    const disp = range.getDisplayValues();
    const locs = readLocations_();
    const resolve = p => {
      const np = norm_(p);
      const loc = locs.find(l => norm_(l.area) === np) || locs.find(l => l.code && norm_(l.code) === np) || locs.find(l => np.length >= 6 && norm_(l.area).indexOf(np) >= 0);
      return norm_(loc ? loc.area : p);
    };
    const mine = nos.map(no => ({ no, i: vals.findIndex(r => Number(r[noCol]) === no) }))
      .filter(x => x.i >= 0 && dateIsoOf_(vals[x.i][dateCol], disp[x.i][dateCol]) === b.date)
      .sort((p, q) => p.i - q.i);
    const used = {};
    toRemove.forEach(p => {
      const k = resolve(p);
      const hit = mine.find(x => !used[x.no] && norm_(vals[x.i][placeCol]) === k);
      if (hit) { used[hit.no] = true; out.removed.push(hit.no); } else out.skipped.push(p);
    });
    const gone = mine.filter(x => used[x.no]);
    const left = mine.filter(x => !used[x.no]);
    // ค่าอาหาร (EXAT) / ค่ารถ + การชำระเงิน (BEM) ของคืนนั้น → แถวแรกที่เหลือ
    const feeCols = (key === 'exat' ? [c('ค่าอาหาร/รถคุ้มครอง')] : [c('ค่ารถคุ้มครอง'), c('การชำระเงิน')]).filter(i => i >= 0);
    const hasFee = r => feeCols.length && (key === 'exat' ? Number(r[feeCols[0]]) > 0 : String(r[feeCols[0]]).trim() !== '');
    const feeRow = gone.find(x => hasFee(vals[x.i]));
    if (feeRow && left.length && !left.some(x => hasFee(vals[x.i]))) {
      feeCols.forEach(ci => sh.getRange(start + left[0].i, ci + 1).setValue(vals[feeRow.i][ci]));
    }
    gone.forEach(x => {
      const row = start + x.i;
      if (noCol > 0) sh.getRange(row, 1, 1, noCol).clearContent();
      if (noCol + 1 < t.width) sh.getRange(row, noCol + 2, 1, t.width - noCol - 1).clearContent();
    });
    const shB = bookingsSheet_();
    const cur = readBookings_(shB).find(x => x.id === b.id);
    if (cur) {
      const keep = nos.filter(n => out.removed.indexOf(n) < 0);
      const done = minusPlaces_(toRemove, out.skipped);
      cur.loggedRows = keep.length ? key.toUpperCase() + ' ลำดับ ' + keep.join(', ') : '';
      cur.loggedPlaces = keep.length ? minusPlaces_(placeLines_(cur.loggedPlaces || b.loggedPlaces), done).join('\n') : '';
      cur.removedPlaces = out.skipped.join('\n');
      writeBooking_(shB, cur.row, cur);
    }
    SpreadsheetApp.flush();
    if (out.removed.length) out.compact = compactAndRemap_(key);
    return out;
  });
  if (res.removed.length) afterLogSaved_(key, [b.date]);
  audit_(user.username, 'unlog_places', BOOKING_SHEET, b.row, { id: b.id, removed: res.removed, skipped: res.skipped, renumbered: res.compact ? res.compact.renumbered : 0 });
  return res;
}

/** ผู้ดูแลระบบสั่งบันทึกการจองที่อนุมัติแล้วลงตาราง EXAT / BEM (สำหรับการจองที่อนุมัติก่อนมีระบบนี้) */
function logBooking(token, id) {
  const user = requireUser_(token, true);
  const b = readBookings_(bookingsSheet_()).find(x => x.id === String(id || ''));
  if (!b) throw new Error('ไม่พบการจองนี้');
  if (b.status !== 'approved') throw new Error('บันทึกลงตารางได้เฉพาะการจองที่อนุมัติแล้ว');
  if (b.loggedRows && !unloggedPlaces_(b).length) throw new Error('การจองนี้บันทึกลงตารางแล้ว: ' + b.loggedRows);
  return logBookingSafe_(b, user);
}

/**
 * แปลงการจองเป็นแถวในตาราง EXAT / BEM (1 จุดที่ไป = 1 แถว)
 * สถานที่ที่ตรงกับแท็บ DataBase ใช้ชื่อ สายทาง และโครงการจากฐานข้อมูล
 * จุดแรกของคืน: EXAT ค่าอาหาร 400 / BEM "คิดค่ารถ 1 คืน" + "รอออก PR" — จุดถัดไป 0 / เว้นว่าง
 * โครงการของแต่ละจุดตาม Media Type ของจุดนั้น (placeTypes → ฐานข้อมูลป้าย → mediaType ของการจอง)
 * onlyNew: เพิ่ม/แทรกงานหลังบันทึกแล้ว — เฉพาะจุดที่ยังไม่ได้บันทึก (คืนนั้นมีจุดแรกแล้ว จึงเป็น 0 / เว้นว่างทั้งหมด)
 */
function bookingToForms_(b, onlyNew) {
  const key = b.provider === 'BEM' ? 'bem' : 'exat';
  const locs = readLocations_();
  const worker = String(b.worker || '').replace(/\s*[0-9][0-9\-\s]{6,}$/, '').trim() || b.requestedByName;
  const places = placeLines_(b.places);
  const types = String(b.placeTypes || '').split(/\r?\n/).map(s => s.trim());
  const left = {}; // จุดที่บันทึกแล้ว (นับซ้ำ) — ข้ามตามลำดับ
  if (onlyNew) loggedPlaces_(b).forEach(p => { const k = norm_(p); left[k] = (left[k] || 0) + 1; });
  const forms = [];
  places.forEach((p, i) => {
    const np = norm_(p);
    if (onlyNew && left[np]) { left[np]--; return; }
    const loc = locs.find(l => norm_(l.area) === np) ||
      locs.find(l => l.code && norm_(l.code) === np) ||
      locs.find(l => np.length >= 6 && norm_(l.area).indexOf(np) >= 0);
    const owner = loc ? (/^BEM/i.test(loc.operator) || /BECL|BEM/i.test(loc.mediaSite) ? 'BEM' : 'EXAT') : b.provider;
    const type = (MEDIA_TYPES.indexOf(types[i]) >= 0 && types[i]) || locMediaType_(loc) || (MEDIA_TYPES.indexOf(b.mediaType) >= 0 ? b.mediaType : 'Flyover 2.0');
    const first = !onlyNew && !forms.length;
    const f = {
      date: b.date, worker, jobType: b.jobType || b.title, // ไม่ใส่เบอร์โทรลงตาราง EXAT / BEM
      place: loc ? loc.area : p,
      // สายทางในฐานข้อมูลป้ายที่ไม่อยู่ในรายการ (ชื่อเก่า) → ใช้ของการจองแทน
      expressway: key === 'bem' ? BEM_EXPRESSWAY : validExpressway_(loc && loc.expressway) || validExpressway_(b.expressway),
      project: (PROJECT_PREFIX[type] || 'Flyover 2.0 ') + owner,
    };
    if (key === 'exat') f.fee = first ? 400 : 0;
    else { f.feeText = first ? 'คิดค่ารถ 1 คืน' : ''; f.payment = first ? 'รอออก PR' : ''; }
    forms.push(f);
  });
  // จุดที่ไม่อยู่ในฐานข้อมูลและการจองไม่ได้ระบุสายทาง: ใช้สายทางของจุดอื่นในการจองเดียวกัน
  const knownWay = (forms.find(f => f.expressway) || {}).expressway || (key === 'bem' ? 'ศรีรัช' : '');
  forms.forEach(f => { if (!f.expressway) f.expressway = knownWay; });
  return { key, forms };
}

/** บันทึกการจองลงตาราง แล้วจดเลขลำดับไว้ในการจอง — ถ้าล้มเหลว การอนุมัติยังอยู่ และแจ้งข้อผิดพลาดกลับไป */
function logBookingSafe_(b, user) {
  let logError = '';
  let warnings = [];
  try {
    // เคยบันทึกแล้ว (เพิ่ม/แทรกงาน) → บันทึกเฉพาะจุดใหม่ต่อท้ายตาราง แถวเดิมไม่ซ้ำและเลขลำดับไม่เปลี่ยน
    const append = !!b.loggedRows;
    const { key, forms } = bookingToForms_(b, append);
    if (!forms.length && !append) throw new Error('การจองนี้ไม่มีจุดที่ไป');
    if (append && forms.length && String(b.loggedRows).indexOf(key.toUpperCase() + ' ') !== 0) {
      throw new Error('แจ้งใช้รถ ' + key.toUpperCase() + ' ไม่ตรงกับแถวที่บันทึกไว้ (' + b.loggedRows + ')');
    }
    const valid = forms.map((f, i) => {
      try { return validateLogForm_(key, f); } catch (err) { throw new Error('จุด ' + f.place + ': ' + err.message); }
    });
    const saved = valid.map(f => addLogRow_(user, key, f));
    if (saved.length) {
      afterLogSaved_(key, [b.date]);
      warnings = uniq_([].concat.apply([], saved.map(s => s.warnings || [])));
      const nos = saved.map(s => s.no).join(', ');
      b.loggedRows = append ? b.loggedRows + ', ' + nos : key.toUpperCase() + ' ลำดับ ' + nos;
      b.loggedAt = nowText_();
      audit_(user.username, 'log_booking', BOOKING_SHEET, b.row, { id: b.id, rows: b.loggedRows, added: append ? nos : '' });
    }
    b.loggedPlaces = b.places;
    b.addedPlaces = '';
    withLock_(() => {
      const sh = bookingsSheet_();
      const cur = readBookings_(sh).find(x => x.id === b.id);
      if (cur) {
        cur.loggedRows = b.loggedRows;
        cur.loggedAt = b.loggedAt;
        cur.loggedPlaces = b.loggedPlaces;
        cur.addedPlaces = '';
        writeBooking_(sh, cur.row, cur);
      }
    });
  } catch (err) {
    logError = String(err && err.message || err);
  }
  return Object.assign(bookingOut_(b, user), { logError, logWarnings: warnings });
}

/* ------------------------------------------------------------------ */
/* ยกเลิกการจอง — เหตุผล + ไฟล์แนบ (ภาพ / วิดีโอ) และย้ายออกจากตาราง EXAT / BEM */
/* ------------------------------------------------------------------ */

const CANCEL_SHEET = 'ยกเลิกการใช้รถคุ้มครอง';
const CANCEL_HEADERS = [
  'วันที่ยกเลิก', 'รหัสการจอง', 'วันที่ใช้รถ', 'แจ้งใช้รถ', 'ประเภทงาน', 'จุดที่ไป', 'ผู้เข้างาน', 'เบอร์ติดต่อ',
  'สถานะก่อนยกเลิก', 'เหตุผลที่ยกเลิก', 'ไฟล์แนบ', 'ยกเลิกโดย', 'แถวที่นำออกจากตาราง', 'ข้อมูลแถวเดิม',
];
const CANCEL_FOLDER_NAME = 'Protection Fee – ไฟล์แนบการยกเลิก';
const MAX_UPLOAD_MB = 25;
const MAX_CANCEL_FILES = 5;

function canCancelBooking_(b, user) {
  return b.status !== 'cancelled' && (b.requestedBy === user.username || user.role === 'admin');
}

/** การจองที่อนุมัติแล้ว (หรือบันทึกลงตารางแล้ว) ต้องมีเหตุผลและไฟล์แนบเมื่อยกเลิก */
function cancelNeedsProof_(b) {
  return b.status === 'approved' || !!b.loggedRows;
}

function cancelFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('CANCEL_FOLDER_ID');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (err) { /* ถูกลบไปแล้ว — สร้างใหม่ */ }
  }
  // เก็บไว้ในโฟลเดอร์เดียวกับ Google Sheet ถ้าเข้าถึงได้
  let parent = null;
  try {
    const parents = DriveApp.getFileById(spreadsheet_().getId()).getParents();
    if (parents.hasNext()) parent = parents.next();
  } catch (err) { /* ใช้ My Drive */ }
  const folder = parent ? parent.createFolder(CANCEL_FOLDER_NAME) : DriveApp.createFolder(CANCEL_FOLDER_NAME);
  props.setProperty('CANCEL_FOLDER_ID', folder.getId());
  return folder;
}

function safeFileName_(name, mime) {
  let s = String(name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().slice(-80);
  if (!s) s = (/^video\//.test(mime) ? 'video' : 'image') + '.' + (String(mime).split('/')[1] || 'bin');
  return s;
}

/** อัปโหลดไฟล์แนบการยกเลิก 1 ไฟล์ (base64) ไปที่ Google Drive — เรียกก่อน cancelBooking */
function uploadCancelFile(token, id, file) {
  const user = requireUser_(token);
  const b = readBookings_(bookingsSheet_(false)).find(x => x.id === String(id || ''));
  if (!b) throw new Error('ไม่พบการจองนี้');
  if (!canCancelBooking_(b, user)) throw new Error('ยกเลิกได้เฉพาะการจองของคุณที่ยังไม่ถูกยกเลิก');
  file = file || {};
  const mime = String(file.mime || '').toLowerCase();
  if (!/^(image|video)\/[\w.+-]+$/.test(mime)) throw new Error('แนบได้เฉพาะไฟล์ภาพหรือวิดีโอ');
  const bytes = Utilities.base64Decode(String(file.data || '').replace(/^data:[^,]*,/, ''));
  if (!bytes.length) throw new Error('ไฟล์ว่างเปล่า');
  if (bytes.length > MAX_UPLOAD_MB * 1024 * 1024) throw new Error('ไฟล์ใหญ่เกิน ' + MAX_UPLOAD_MB + ' MB');
  const name = safeFileName_(file.name, mime);
  const f = cancelFolder_().createFile(Utilities.newBlob(bytes, mime, b.date + '_' + b.id + '_' + name));
  f.setDescription('cancel:' + b.id + ' by ' + user.username); // ไฟล์เป็นส่วนตัวใน Drive ของเจ้าของชีท — เปิดดูผ่านเว็บด้วย getCancelFile
  return { id: f.getId(), name, mime, size: bytes.length };
}

/** ตรวจว่าไฟล์เป็นไฟล์แนบของการจองนี้จริง */
function cancelFileInfo_(fileId, bookingId) {
  let f;
  try { f = DriveApp.getFileById(String(fileId || '')); } catch (err) { throw new Error('ไม่พบไฟล์แนบ กรุณาแนบใหม่'); }
  if (String(f.getDescription() || '').indexOf('cancel:' + bookingId + ' ') !== 0) throw new Error('ไฟล์แนบไม่ใช่ของการจองนี้');
  const prefix = /^\d{4}-\d{2}-\d{2}_[A-Z0-9]+_/;
  return { id: f.getId(), name: f.getName().replace(prefix, ''), mime: f.getMimeType() };
}

function cancelFilesOut_(json) {
  let list = [];
  try { list = JSON.parse(json || '[]'); } catch (err) { list = []; }
  return (Array.isArray(list) ? list : []).filter(x => x && x.id).map(x => ({
    id: x.id, name: x.name || '', mime: x.mime || '',
    url: 'https://drive.google.com/file/d/' + encodeURIComponent(x.id) + '/view', // เปิดได้เฉพาะผู้ที่มีสิทธิ์ใน Drive
  }));
}

/** เปิดไฟล์แนบของการจองที่ยกเลิกแล้ว (ผู้ใช้ที่เข้าสู่ระบบ) — คืนค่าเป็น base64 */
function getCancelFile(token, id, fileId) {
  requireUser_(token);
  const b = readBookings_(bookingsSheet_(false)).find(x => x.id === String(id || ''));
  if (!b || b.status !== 'cancelled') throw new Error('ไม่พบการยกเลิกนี้');
  const info = cancelFilesOut_(b.cancelFiles).find(x => x.id === String(fileId || ''));
  if (!info) throw new Error('ไม่พบไฟล์แนบนี้');
  const blob = DriveApp.getFileById(info.id).getBlob();
  return { name: info.name, mime: blob.getContentType() || info.mime, data: Utilities.base64Encode(blob.getBytes()) };
}

/**
 * ลบแถวว่างในตาราง EXAT / BEM (เหลือแต่เลขลำดับ เช่นหลังยกเลิกการจอง) ที่อยู่ก่อนแถวข้อมูลสุดท้าย
 * แล้วรันเลขลำดับใหม่ให้ต่อเนื่อง (รวมแถวที่เตรียมเลขไว้ล่วงหน้าด้านล่าง) — คืน map เลขเดิม → เลขใหม่
 * ลบเฉพาะเซลล์ในความกว้างของตาราง (ไม่กระทบคอลัมน์อื่นในชีท) · เรียกภายใน withLock_ เท่านั้น
 */
function compactLogTable_(key) {
  const t = findTable_(key);
  const sh = t.sheet;
  const noCol = colIndex_(t.headers, 'ลำดับ');
  const out = { key, deleted: [], renumbered: 0, map: {} };
  if (noCol < 0) return out;
  const costCol = colIndex_(t.headers, COST_HEADER); // คอลัมน์ที่ระบบคำนวณเอง — ไม่นับเป็นข้อมูล
  const start = t.headerRow + 1;
  const lastData = lastLogRow_(t);
  if (lastData >= start) {
    const vals = sh.getRange(start, 1, lastData - start + 1, t.width).getValues();
    const blanks = [];
    vals.forEach((r, i) => { if (r.every((v, j) => j === noCol || j === costCol || v === '' || v === null)) blanks.push(i); });
    // ลบจากล่างขึ้นบนทีละช่วงที่ติดกัน — แถวด้านบนไม่เลื่อนระหว่างลบ
    for (let k = blanks.length - 1; k >= 0; k--) {
      const end = k;
      while (k > 0 && blanks[k - 1] === blanks[k] - 1) k--;
      sh.getRange(start + blanks[k], 1, blanks[end] - blanks[k] + 1, t.width).deleteCells(SpreadsheetApp.Dimension.ROWS);
    }
    out.deleted = blanks.map(i => vals[i][noCol]).filter(v => v !== '' && v !== null);
  }
  // รันเลขใหม่: แถวแรกคงเลขเดิม แถวถัดไป = แถวก่อนหน้า + 1 จนสุดช่วงที่มีเลขลำดับ
  // (แถวข้อมูลที่ไม่มีเลข → ใส่เลขให้ · แถวว่างไม่มีเลขหลังแถวข้อมูลสุดท้าย = จบตาราง)
  const lastRow = sh.getLastRow();
  if (lastRow < start) return out;
  const dataEnd = lastLogRow_(t) - start; // index ของแถวข้อมูลสุดท้ายหลังลบ
  const range = sh.getRange(start, noCol + 1, lastRow - start + 1, 1);
  const nos = range.getValues();
  const fx = range.getFormulas();
  const fixes = [];
  let expect = null;
  for (let i = 0; i < nos.length; i++) {
    const v = nos[i][0];
    const num = v !== '' && v !== null && isFinite(Number(v));
    if (!num && i > dataEnd) break;
    if (expect === null) { expect = (num ? Number(v) : 1) + 1; if (!num) { nos[i][0] = 1; fixes.push(i); } continue; }
    if (fx[i][0]) { expect++; continue; }
    if (!num || Number(v) !== expect) {
      if (num && !(Number(v) in out.map)) out.map[Number(v)] = expect;
      nos[i][0] = expect;
      fixes.push(i);
    }
    expect++;
  }
  if (fixes.length) {
    if (fx.some(f => f[0])) fixes.forEach(i => sh.getRange(start + i, noCol + 1).setValue(nos[i][0]));
    else sh.getRange(start, noCol + 1, fixes[fixes.length - 1] + 1, 1).setValues(nos.slice(0, fixes[fixes.length - 1] + 1));
  }
  out.renumbered = fixes.length;
  SpreadsheetApp.flush();
  return out;
}

/** แก้เลขลำดับที่การจอง (ที่ยังไม่ยกเลิก) อ้างถึงใน loggedRows ตาม map ของ compactLogTable_ · เรียกภายใน withLock_ */
function remapLoggedRows_(key, map) {
  if (!Object.keys(map || {}).length) return [];
  const P = key.toUpperCase();
  const re = new RegExp('^' + P + '\\s*ลำดับ\\s*(.+)$');
  const sh = bookingsSheet_();
  const changed = [];
  readBookings_(sh).forEach(b => {
    if (b.status === 'cancelled') return;
    const m = re.exec(String(b.loggedRows || '').trim());
    if (!m) return;
    const text = P + ' ลำดับ ' + m[1].split(/[,\s]+/).filter(Boolean).map(n => (Number(n) in map ? map[Number(n)] : n)).join(', ');
    if (text === String(b.loggedRows).trim()) return;
    b.loggedRows = text;
    writeBooking_(sh, b.row, b);
    changed.push(b.id + ': ' + text);
  });
  return changed;
}

/** ลบแถวว่าง + รันเลขใหม่ + แก้เลขในการจอง (ใช้ร่วมกันตอนยกเลิกการจอง และฟังก์ชันจัดตารางใหม่) */
function compactAndRemap_(key) {
  const c = compactLogTable_(key);
  c.bookings = remapLoggedRows_(key, c.map);
  return c;
}

/** กด Run ในหน้า Apps Script: จัดตาราง EXAT / BEM ใหม่ (ลบแถวว่างที่ค้างจากการยกเลิก + รันเลขลำดับใหม่) */
function compactLogTablesNow() {
  const res = withLock_(() => ['exat', 'bem'].map(key => compactAndRemap_(key)));
  res.forEach(r => {
    if (r.deleted.length || r.renumbered) audit_('system', 'compact_' + r.key, '', '', { deleted: r.deleted, renumbered: r.renumbered, bookings: r.bookings });
  });
  if (res.some(r => r.deleted.length || r.renumbered)) {
    CacheService.getScriptCache().remove(DASH_CACHE_KEY);
    clearAppDataCache_();
    try { recalcCosts_(); } catch (err) { console.error('recalcCosts_ failed', err); }
  }
  console.log(JSON.stringify(res.map(r => ({ key: r.key, deleted: r.deleted, renumbered: r.renumbered, bookings: r.bookings }))));
  return res;
}

/**
 * นำแถวของการจองออกจากตาราง EXAT / BEM แล้วลบแถวว่างออกจากตาราง + รันเลขลำดับใหม่ให้ต่อเนื่อง
 * ล้างเฉพาะแถวที่เลขลำดับและวันที่ตรงกับการจอง — ถ้ามีคนแก้ชีทไปแล้วจะข้ามและแจ้งเตือน
 */
function removeLoggedRows_(b) {
  const empty = { key: '', removed: [], skipped: [], snapshot: [] };
  const m = /^(EXAT|BEM)\s*ลำดับ\s*(.+)$/.exec(String(b.loggedRows || '').trim());
  if (!m) return empty;
  const key = m[1].toLowerCase();
  const nos = m[2].split(/[,\s]+/).map(Number).filter(n => isFinite(n) && n > 0);
  return withLock_(() => {
    const t = findTable_(key);
    const sh = t.sheet;
    const noCol = colIndex_(t.headers, 'ลำดับ');
    const dateCol = colIndex_(t.headers, 'วันที่');
    const lastRow = sh.getLastRow();
    if (noCol < 0 || dateCol < 0 || lastRow <= t.headerRow) return Object.assign(empty, { key, skipped: nos.map(n => n + ' (ไม่พบแถว)') });
    const range = sh.getRange(t.headerRow + 1, 1, lastRow - t.headerRow, t.width);
    const vals = range.getValues();
    const disp = range.getDisplayValues();
    const out = { key, removed: [], skipped: [], snapshot: [] };
    nos.forEach(no => {
      const i = vals.findIndex(r => Number(r[noCol]) === no);
      if (i < 0) { out.skipped.push(no + ' (ไม่พบแถว)'); return; }
      if (dateIsoOf_(vals[i][dateCol], disp[i][dateCol]) !== rowDate_(b)) { out.skipped.push(no + ' (วันที่ในชีทไม่ตรงกับการจอง)'); return; }
      out.snapshot.push(disp[i].map(v => String(v).trim()).filter(Boolean).join(' | '));
      const row = t.headerRow + 1 + i;
      if (noCol > 0) sh.getRange(row, 1, 1, noCol).clearContent();
      if (noCol + 1 < t.width) sh.getRange(row, noCol + 2, 1, t.width - noCol - 1).clearContent();
      out.removed.push(no);
    });
    SpreadsheetApp.flush();
    if (out.removed.length) {
      const c = compactAndRemap_(key);
      out.compact = { deleted: c.deleted, renumbered: c.renumbered, bookings: c.bookings };
    }
    return out;
  });
}

function cancelSheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(CANCEL_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CANCEL_SHEET);
    sh.getRange(1, 1, 1, CANCEL_HEADERS.length).setValues([CANCEL_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function appendCancelLog_(b, rem, files) {
  const sh = cancelSheet_();
  const row = Math.max(sh.getLastRow(), 1) + 1;
  const range = sh.getRange(row, 1, 1, CANCEL_HEADERS.length);
  range.setNumberFormat('@');
  range.setValues([[
    b.cancelledAt, b.id, b.date, b.provider, b.jobType || b.title, b.places, b.worker, b.phone,
    BOOKING_STATUS_TEXT_[b.prevStatus] || b.prevStatus, b.cancelReason,
    files.map(f => f.name + ' ' + f.url).join('\n'),
    b.cancelledByName, b.removedRows + (rem.skipped.length ? (b.removedRows ? '\n' : '') + 'ไม่ได้ลบ: ' + rem.skipped.join(', ') : ''),
    rem.snapshot.join('\n'),
  ].map(longText_)]);
}

const BOOKING_STATUS_TEXT_ = { pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว', rejected: 'ไม่อนุมัติ', cancelled: 'ยกเลิกแล้ว' };

/**
 * ผู้จองหรือผู้ดูแลระบบยกเลิกการจอง
 * การจองที่อนุมัติแล้วต้องระบุเหตุผล + แนบภาพ/วิดีโออย่างน้อย 1 ไฟล์ (อัปโหลดด้วย uploadCancelFile ก่อน)
 * ถ้าบันทึกลงตาราง EXAT / BEM แล้ว จะนำแถวออก และเก็บประวัติไว้ในแท็บ "ยกเลิกการใช้รถคุ้มครอง"
 */
function cancelBooking(token, id, reason, fileIds) {
  const user = requireUser_(token);
  const b0 = readBookings_(bookingsSheet_()).find(x => x.id === String(id || ''));
  if (!b0) throw new Error('ไม่พบการจองนี้');
  if (b0.status === 'cancelled') return bookingOut_(b0, user);
  if (!canCancelBooking_(b0, user)) throw new Error('ยกเลิกได้เฉพาะการจองของคุณ');
  const why = String(reason === null || reason === undefined ? '' : reason).trim().slice(0, 1000);
  const ids = uniq_((Array.isArray(fileIds) ? fileIds : []).map(String).filter(Boolean)).slice(0, MAX_CANCEL_FILES);
  const files = ids.map(fid => cancelFileInfo_(fid, b0.id));
  if (cancelNeedsProof_(b0)) {
    if (why.length < 5) throw new Error('กรุณาระบุเหตุผลที่ยกเลิก (อย่างน้อย 5 ตัวอักษร)');
    if (!files.length) throw new Error('การจองที่อนุมัติแล้ว ต้องแนบภาพหรือวิดีโอประกอบการยกเลิกอย่างน้อย 1 ไฟล์');
  }

  const rem = b0.loggedRows ? removeLoggedRows_(b0) : { key: '', removed: [], skipped: [], snapshot: [] };
  if (rem.removed.length) afterLogSaved_(rem.key, [rowDate_(b0)]);

  const b = withLock_(() => {
    const sh = bookingsSheet_();
    const cur = readBookings_(sh).find(x => x.id === b0.id);
    if (!cur) throw new Error('ไม่พบการจองนี้');
    const now = nowText_();
    Object.assign(cur, {
      prevStatus: cur.status, status: 'cancelled', updatedAt: now,
      cancelReason: why, cancelFiles: JSON.stringify(files),
      cancelledBy: user.username, cancelledByName: user.fullName || user.username, cancelledAt: now,
      removedRows: rem.removed.length ? rem.key.toUpperCase() + ' ลำดับ ' + rem.removed.join(', ') : '',
      loggedDate: '',
    });
    writeBooking_(sh, cur.row, cur);
    return cur;
  });
  try {
    appendCancelLog_(b, rem, cancelFilesOut_(b.cancelFiles));
  } catch (err) {
    console.error('appendCancelLog_ failed', err);
  }
  audit_(user.username, 'cancel_booking', BOOKING_SHEET, b.row, { id: b.id, prev: b.prevStatus, files: files.length, removed: b.removedRows, skipped: rem.skipped, compact: rem.compact || null });
  return Object.assign(bookingOut_(b, user), { removeWarnings: rem.skipped, notify: notifyAdmins_('cancelled', b, user.username),
    push: pushAdmins_('cancelled', b, user.username) });
}

/** รายการที่ยกเลิกแล้วทั้งหมด (ล่าสุดก่อน) — แสดงในหน้า "รายการยกเลิก" แยกจากตารางจอง */
function listCancelled(token) {
  const user = requireUser_(token);
  return readBookings_(bookingsSheet_(false))
    .filter(b => b.status === 'cancelled')
    .sort((a, b) => String(b.cancelledAt || b.updatedAt).localeCompare(String(a.cancelledAt || a.updatedAt)))
    .map(b => bookingOut_(b, user));
}

/* ------------------------------------------------------------------ */
/* แจ้งเตือนการจองทางอีเมล                                               */
/* ------------------------------------------------------------------ */
// จองใหม่ / แก้ไขส่งใหม่ / ยกเลิก → ผู้ดูแลระบบ · อนุมัติ / ไม่อนุมัติ → ผู้จอง
// ส่งไม่สำเร็จไม่กระทบการจอง — ผลทุกฉบับบันทึกใน AuditLog (action "notify_<ชนิด>")

const NOTIFY_PROP = 'BOOKING_NOTIFY';
const NOTIFY_DEFAULTS = { adminTo: '', onBooking: true, onCancel: true, userOnApprove: true, userOnReject: true };
const NOTIFY_FLAGS = ['onBooking', 'onCancel', 'userOnApprove', 'userOnReject'];
const NOTIFY_EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const TH_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

function notifySettings_() {
  let saved = {};
  try { saved = JSON.parse(PropertiesService.getScriptProperties().getProperty(NOTIFY_PROP) || '{}') || {}; } catch (e) { saved = {}; }
  return Object.assign({}, NOTIFY_DEFAULTS, saved);
}

/** ผู้รับฝั่งผู้ดูแลระบบ: อีเมลที่ตั้งไว้ — ถ้าว่าง ใช้อีเมลของผู้ดูแลระบบที่ใช้งานอยู่ทุกคน */
function adminNotifyEmails_(s) {
  const set = emailList_((s || notifySettings_()).adminTo);
  if (set.length) return set;
  return uniq_(readUsers_(usersSheet_())
    .filter(u => u.role === 'admin' && u.status === 'active')
    .map(u => String(u.email || '').trim().toLowerCase())
    .filter(e => NOTIFY_EMAIL_RE.test(e)));
}

function userEmail_(username) {
  const u = readUsers_(usersSheet_()).find(x => x.username === username);
  return u ? String(u.email || '').trim().toLowerCase() : '';
}

/** "23 ต.ค. 69" */
function bookingDateShort_(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? Number(m[3]) + ' ' + TH_MONTHS_SHORT[Number(m[2]) - 1] + ' ' + String((Number(m[1]) + 543) % 100).padStart(2, '0') : String(iso || '');
}

/** ลิงก์เปิดการจองในระบบ — การจองที่ยกเลิกแล้วเปิดหน้า "รายการยกเลิก" (ดูเหตุผล รูป และวิดีโอได้) */
function bookingLink_(b) {
  return appUrl_() + (b.status === 'cancelled'
    ? '?cancelled=' + encodeURIComponent(b.id)
    : '?booking=' + encodeURIComponent(b.id) + '&d=' + encodeURIComponent(b.date));
}

const NOTIFY_TEXT = {
  pending: { tag: 'รอการอนุมัติ', intro: 'มีการจองรถคุ้มครองใหม่ รอผู้ดูแลระบบอนุมัติ', button: 'เปิดการจองเพื่ออนุมัติ' },
  resubmit: { tag: 'รอการอนุมัติ', intro: 'ผู้จองแก้ไขการจองที่ไม่อนุมัติ แล้วส่งขออนุมัติใหม่', button: 'เปิดการจองเพื่ออนุมัติ' },
  addition: { tag: 'รอการอนุมัติ', intro: 'มีการแก้ไข / แทรกจุดที่ไปในการจองที่อนุมัติแล้ว — รออนุมัติอีกครั้ง (อนุมัติแล้วระบบปรับตาราง EXAT / BEM ให้ตรง: บันทึกจุดใหม่ และนำจุดที่เอาออกออกจากตาราง)', button: 'เปิดการจองเพื่ออนุมัติ' },
  editLimit: { tag: 'ขออนุญาตแก้ไขเพิ่ม', intro: 'ผู้ใช้แก้ไขการจองนี้ครบ ' + EDIT_LIMIT_PER_DAY + ' ครั้งในวันนี้แล้ว และต้องการแก้ไขเพิ่ม — เปิดการจองแล้วกด “อนุญาตให้แก้ไขเพิ่ม” (การแก้ไขทุกครั้งยังต้องให้ผู้ดูแลระบบอนุมัติ)', button: 'เปิดการจอง' },
  dateMove: { tag: 'รอการอนุมัติ', intro: 'มีการขอย้ายวันที่ใช้รถคุ้มครอง — รอผู้ดูแลระบบอนุมัติอีกครั้ง (อนุมัติแล้วระบบย้ายแถวในตาราง EXAT / BEM ไปวันที่ใหม่ให้เอง)', button: 'เปิดการจองเพื่ออนุมัติ' },
  changeRejected: { tag: 'ไม่อนุมัติการแก้ไข', intro: 'การย้ายวันที่ / แก้ไขจุดที่ไปไม่ได้รับการอนุมัติ — การจองกลับเป็นรายการเดิมที่อนุมัติแล้ว', button: 'ดูการจองในระบบ' },
  cancelled: { tag: 'ยกเลิก', intro: 'การจองรถคุ้มครองถูกยกเลิก', button: 'ดูเหตุผล รูป และวิดีโอในระบบ' },
  approved: { tag: 'อนุมัติแล้ว', intro: 'การจองรถคุ้มครองของคุณได้รับการอนุมัติแล้ว', button: 'ดูการจองในระบบ' },
  rejected: { tag: 'ไม่อนุมัติ', intro: 'การจองรถคุ้มครองของคุณไม่ได้รับการอนุมัติ — แก้ไขแล้วส่งขออนุมัติใหม่ได้ในระบบ', button: 'ดูและแก้ไขการจองในระบบ' },
  aiApproved: { tag: 'AI อนุมัติแล้ว', intro: 'AI ตรวจการจองนี้ผ่านกฎของระบบทุกข้อ และประเมินว่าความเสี่ยงต่ำ จึงอนุมัติและบันทึกลงตาราง EXAT / BEM ให้แล้ว — ถ้าไม่ถูกต้อง เปิดการจองเพื่อแก้ไขหรือยกเลิกได้', button: 'เปิดการจอง' },
};

/** ชื่อ-นามสกุลที่ลงทะเบียนสมัครสมาชิกไว้ (ชีท Users) แทนชื่อที่เก็บไว้ตอนจอง — ไม่มีในชีท ใช้ชื่อเดิม */
function withRegisteredNames_(b, users) {
  const name = (username, fallback) => {
    const u = users && users[username];
    return (u && String(u.fullName || '').trim()) || fallback || username || '';
  };
  return Object.assign({}, b, {
    requestedByName: name(b.requestedBy, b.requestedByName),
    reviewedByName: b.reviewedBy ? name(b.reviewedBy, b.reviewedByName) : b.reviewedByName,
    cancelledByName: b.cancelledBy ? name(b.cancelledBy, b.cancelledByName) : b.cancelledByName,
  });
}

function usersByName_() {
  const out = {};
  readUsers_(usersSheet_()).forEach(u => { out[u.username] = u; });
  return out;
}

/** Media Type ของแต่ละจุด (ว่าง = ตามฐานข้อมูลป้าย / mediaType ของการจอง) */
function placeTypesOf_(b) {
  const places = placeLines_(b.places);
  const types = String(b.placeTypes || '').split(/\r?\n/).map(s => s.trim());
  let locs = null;
  return places.map((p, i) => {
    if (MEDIA_TYPES.indexOf(types[i]) >= 0) return types[i];
    if (!locs) { try { locs = readLocations_(); } catch (err) { locs = []; } }
    const np = norm_(p);
    return locMediaType_(locs.find(l => norm_(l.area) === np || (l.code && norm_(l.code) === np))) || b.mediaType || '';
  });
}

/** "Flyover 2.0" หรือ "Flyover 2.0 / Gateway Billboard / Mainline" เมื่อการจองมีหลายชนิดป้าย */
function mediaTypesText_(b) {
  return uniq_(placeTypesOf_(b)).join(' / ') || b.mediaType || '';
}

/** จุดที่ไปแบบมีเลขลำดับ — หลายชนิดป้ายต่อท้ายด้วยชนิด · markNew ใส่ "(ใหม่)" ที่จุดที่เพิ่ม/แทรก */
function placeListText_(b, markNew) {
  const places = placeLines_(b.places);
  const types = placeTypesOf_(b);
  const mixed = uniq_(types).length > 1;
  const left = {};
  placeLines_(b.addedPlaces).forEach(p => { const k = norm_(p); left[k] = (left[k] || 0) + 1; });
  return places.map((p, i) => {
    const k = norm_(p);
    const isNew = markNew && left[k] > 0 && left[k]--;
    return (i + 1) + '. ' + p + (mixed && types[i] ? ' [' + types[i] + ']' : '') + (isNew ? ' (ใหม่)' : '');
  });
}

function bookingMail_(kind, b) {
  const t = NOTIFY_TEXT[kind];
  // ถึงผู้จอง (อนุมัติ / ไม่อนุมัติ): ขึ้นต้นด้วยชื่อ-นามสกุลที่ลงทะเบียนไว้
  const greet = kind === 'approved' || kind === 'rejected' || kind === 'changeRejected'
    ? 'เรียน คุณ' + String(b.requestedByName || b.requestedBy || '').replace(/^คุณ\s*/, '') : '';
  const job = b.jobType || b.title;
  const isChange = kind === 'addition' || kind === 'dateMove';
  const subject = '[' + t.tag + '] ' + (kind === 'addition' ? 'แก้ไข/แทรกจุด · ' : kind === 'dateMove' ? 'ย้ายวันที่ · ' : '') + 'จองรถคุ้มครอง ' + b.provider + ' ' + bookingDateShort_(b.date) + ' · ' + job;
  const places = placeListText_(b, isChange);
  const rows = [
    ['ประเภทงาน', job],
    ['วันที่ใช้รถ', bookingDateShort_(b.date) + (b.time ? ' เวลา ' + b.time + ' น.' : '')],
    ['ย้ายวันที่', isChange ? moveText_(b) : kind === 'approved' ? b.moveNote : ''],
    ['แก้ไขข้อมูล', isChange ? fieldChanges_(b).join('\n') : ''],
    ['แจ้งใช้รถ', b.provider + ' · ' + mediaTypesText_(b)],
    ['สายทาง', b.expressway],
    ['จุดนัดพบ', b.meetingPoint],
    ['จุดที่ไป', places.join('\n')],
    ['เพิ่ม / แทรกงาน', isChange || kind === 'approved' ? placeLines_(b.addedPlaces).join('\n') : ''],
    ['จุดที่แก้ / เอาออก', isChange || kind === 'approved' ? placeLines_(b.removedPlaces).join('\n') : ''],
    ['ผู้เข้างาน', [b.worker, b.phone].filter(Boolean).join(' · ')],
    ['ผู้จอง', b.requestedByName || b.requestedBy],
    ['แก้ไขโดย', isChange && b.changedBy && b.changedBy !== b.requestedBy ? (b.changedByName || b.changedBy) : ''],
    ['หมายเหตุ', b.note],
  ];
  // ผลพิจารณาของ AI: แจ้งผู้ดูแลระบบว่าทำไมต้องตรวจเอง (หรือทำไม AI อนุมัติ)
  const aiDec = aiDecisionOf_(b);
  if (aiDec && (kind === 'aiApproved' || ((kind === 'pending' || kind === 'resubmit' || isChange) && aiDec.result === 'escalated'))) {
    rows.push(['ผลพิจารณาของ AI', (aiDec.result === 'approved' ? 'อนุมัติอัตโนมัติ' : 'ส่งให้ผู้ดูแลระบบพิจารณา') +
      (aiDec.risk ? ' · ความเสี่ยง ' + ({ low: 'ต่ำ', medium: 'กลาง', high: 'สูง' }[aiDec.risk] || aiDec.risk) : '') +
      (aiDec.reasons.length ? '\n' + aiDec.reasons.map(r => '• ' + r).join('\n') : aiDec.summary ? '\n' + aiDec.summary : '')]);
  }
  if (kind === 'approved' || kind === 'rejected' || kind === 'changeRejected') {
    rows.push(['ผู้พิจารณา', b.reviewedByName], ['หมายเหตุผู้พิจารณา', b.reviewNote]);
    if (kind === 'approved' && b.loggedRows) rows.push(['บันทึกลงตาราง', b.loggedRows]);
  }
  if (kind === 'cancelled') {
    const files = cancelFilesOut_(b.cancelFiles);
    rows.push(
      ['สถานะก่อนยกเลิก', { pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว', rejected: 'ไม่อนุมัติ' }[b.prevStatus] || b.prevStatus],
      ['ยกเลิกโดย', b.cancelledByName || b.cancelledBy],
      ['เหตุผล', b.cancelReason],
      ['รูป / วิดีโอ', files.length ? files.length + ' ไฟล์ — ' + files.map(f => f.name).join(', ') : ''],
      ['ลบแถวในตาราง', b.removedRows]);
  }
  const shown = rows.filter(r => String(r[1] || '').trim());
  const link = bookingLink_(b);
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const plain = (greet ? greet + '\n\n' : '') + t.intro + '\n\n' + shown.map(r => r[0] + ': ' + String(r[1]).replace(/\n/g, ', ')).join('\n') +
    '\n\n' + t.button + ': ' + link + '\n\n— ระบบ Protection Fee (อีเมลอัตโนมัติ)';
  const html = '<div style="font-family:Tahoma,sans-serif;font-size:14px;line-height:1.7;color:#14211B">' +
    (greet ? '<p style="margin:0 0 14px">' + esc(greet) + '</p>' : '') +
    '<p style="margin:0 0 14px">' + esc(t.intro) + '</p>' +
    '<table style="border-collapse:collapse">' + shown.map(r =>
      '<tr><td style="padding:4px 24px 4px 0;vertical-align:top;color:#4A5A52;white-space:nowrap">' + esc(r[0]) + '</td>' +
      '<td style="padding:4px 0">' + esc(r[1]).replace(/\n/g, '<br>') + '</td></tr>').join('') + '</table>' +
    '<p style="margin:20px 0"><a href="' + esc(link) + '" style="display:inline-block;background:#0D5C3B;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px">' + esc(t.button) + '</a></p>' +
    '<p style="margin:0;color:#6B7A72;font-size:12px">ระบบ Protection Fee — อีเมลอัตโนมัติ ไม่ต้องตอบกลับ</p></div>';
  return { subject, plain, html };
}

/** ส่ง 1 ฉบับ — ไม่โยนข้อผิดพลาดออกไป (การจองต้องบันทึกได้เสมอ) และบันทึกผลใน AuditLog */
function sendBookingNotice_(kind, b, to, by) {
  const list = uniq_((to || []).map(e => String(e || '').trim().toLowerCase()).filter(e => NOTIFY_EMAIL_RE.test(e)));
  const detail = { kind, id: b.id, to: list.join(', '), result: '' };
  try {
    if (!list.length) {
      detail.result = kind === 'approved' || kind === 'rejected' ? 'skipped: ผู้จองไม่มีอีเมลในระบบ' : 'skipped: ไม่มีอีเมลผู้ดูแลระบบ';
    } else {
      const quota = MailApp.getRemainingDailyQuota();
      if (quota < list.length) {
        detail.result = 'failed: โควตาอีเมลวันนี้เหลือ ' + quota + ' ฉบับ';
      } else {
        let named = b;
        try { named = withRegisteredNames_(b, usersByName_()); } catch (err) { named = b; }
        const mail = bookingMail_(kind, named);
        MailApp.sendEmail({ to: list.join(','), subject: mail.subject, body: mail.plain, htmlBody: mail.html, name: 'Protection Fee' });
        detail.result = 'ok';
      }
    }
  } catch (err) {
    detail.result = 'failed: ' + String((err && err.message) || err).slice(0, 300);
  }
  try {
    audit_(by || 'system', 'notify_' + kind, BOOKING_SHEET, b.row || '', detail);
  } catch (err) {
    console.error('notify audit failed', err);
  }
  return { to: list, result: detail.result };
}

function notifyAdmins_(kind, b, by) {
  const s = notifySettings_();
  if (!(kind === 'cancelled' ? s.onCancel : s.onBooking)) return null;
  let to = [];
  try { to = adminNotifyEmails_(s); } catch (err) { console.error('adminNotifyEmails_ failed', err); }
  return sendBookingNotice_(kind, b, to, by);
}

function notifyBooker_(kind, b, by) {
  const s = notifySettings_();
  if (!(kind === 'approved' ? s.userOnApprove : s.userOnReject)) return null;
  let to = '';
  try { to = userEmail_(b.requestedBy); } catch (err) { console.error('userEmail_ failed', err); }
  return sendBookingNotice_(kind, b, to ? [to] : [], by);
}

/** ผู้ดูแลระบบ: ดูการตั้งค่าแจ้งเตือน ผู้รับจริง และโควตาอีเมลที่เหลือวันนี้ */
function getNotifySettings(token) {
  requireUser_(token, true);
  const s = notifySettings_();
  let quota = null;
  try { quota = MailApp.getRemainingDailyQuota(); } catch (err) { quota = null; }
  return { settings: s, recipients: adminNotifyEmails_(s), usingAdmins: !emailList_(s.adminTo).length, quota };
}

function saveNotifySettings(token, form) {
  const user = requireUser_(token, true);
  form = form || {};
  const s = notifySettings_();
  if (form.adminTo !== undefined) s.adminTo = checkEmails_(emailList_(String(form.adminTo || '').toLowerCase().slice(0, 2000)), 'อีเมลแจ้งเตือน').join(', ');
  NOTIFY_FLAGS.forEach(k => { if (form[k] !== undefined) s[k] = !!form[k]; });
  PropertiesService.getScriptProperties().setProperty(NOTIFY_PROP, JSON.stringify(s));
  audit_(user.username, 'notify_settings', '', '', s);
  return getNotifySettings(token);
}

/* ------------------------------------------------------------------ */
/* อีเมลสรุปงาน: รายวัน (ทุกเช้า สรุปเมื่อวาน) · รายเดือน (วันที่ 1) · รายปี (1 ม.ค.)  */
/* ------------------------------------------------------------------ */
// ตัวเลขทั้งหมดคำนวณจากตาราง EXAT / BEM (ตามแท็บ "อัตราค่ารถคุ้มครอง") และแท็บ Bookings ด้วยโค้ด — ไม่ใช้ AI
// เดือน = เดือนที่ลงบัญชี (คอลัมน์ "เดือน" เหมือนแดชบอร์ดและแท็บสรุปค่าใช้จ่ายรายเดือน) · วัน = คอลัมน์ "วันที่"
// กราฟเป็นแท่งจากตาราง HTML (ไม่ใช้ JavaScript / รูปภาพ) จึงแสดงใน Gmail / Outlook / มือถือได้
// ส่งถึง: ตามที่ตั้งไว้ (ว่าง = ผู้รับอีเมลแจ้งเตือนการจอง) · สำเนา (CC): ผู้จัดการ — ผู้ดูแลระบบแก้ได้ในหน้า "ผู้ใช้ / ตั้งค่า"
// ส่งทดสอบจากหน้าเว็บ: ส่งถึงอีเมลของผู้กดเท่านั้น ไม่ส่งสำเนาถึงผู้จัดการ

const SUMMARY_PROP = 'SUMMARY_MAIL';
const SUMMARY_JOB = 'summaryMailJob';
// ถึง: คุณอาร์ม (ผู้จัดการอาวุโส) · สำเนา: คุณเกมส์ (ผู้จัดการ) + ผู้ดูแลระบบ (ผู้รับอีเมลแจ้งเตือนการจอง) · ส่งเฉพาะรายเดือน (วันที่ 1) และรายปี (1 ม.ค.)
const SUMMARY_DEFAULTS = {
  to: 'wasu.sa@planbmedia.co.th', cc: 'puttipong.pa@planbmedia.co.th', ccAdmins: true,
  daily: false, monthly: true, yearly: true, hour: 8, skipEmpty: true,
};
const SUMMARY_KINDS = ['daily', 'monthly', 'yearly'];
const SUMMARY_KIND_TEXT = { daily: 'สรุปงานรายวัน', monthly: 'สรุปงานรายเดือน', yearly: 'สรุปงานรายปี' };
const SUMMARY_WAYS = ['เฉลิมมหานคร', 'ฉลองรัช', 'ศรีรัช'];
const SUMMARY_COLORS = { cur: '#0D5C3B', prev: '#9DB8AA', exat: '#0D5C3B', bem: '#C27A1A' };

function summarySettings_() {
  let saved = {};
  try { saved = JSON.parse(PropertiesService.getScriptProperties().getProperty(SUMMARY_PROP) || '{}') || {}; } catch (e) { saved = {}; }
  return Object.assign({}, SUMMARY_DEFAULTS, saved);
}

/** ผู้รับ (ถึง) — ว่าง = ผู้รับอีเมลแจ้งเตือนการจอง (หรือผู้ดูแลระบบทุกคน) */
function summaryTo_(s) {
  const list = emailList_(s.to);
  if (list.length) return list;
  try { return adminNotifyEmails_(); } catch (err) { return []; }
}

/** สำเนา (CC): อีเมลที่ตั้งไว้ + ผู้ดูแลระบบ (ถ้าเลือก) — ไม่ซ้ำกับผู้รับ */
function summaryCc_(s, to) {
  let list = emailList_(s.cc).map(e => e.toLowerCase());
  if (s.ccAdmins) { try { list = list.concat(adminNotifyEmails_()); } catch (err) { /* ไม่เป็นไร */ } }
  const skip = (to || summaryTo_(s)).map(e => String(e).toLowerCase());
  return uniq_(list.map(e => String(e).trim().toLowerCase())).filter(e => skip.indexOf(e) < 0);
}

function summaryIso_(d) { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd'); }
function summaryYm_(y, m) { return y + '-' + String(m).padStart(2, '0'); }
function summaryShiftYm_(ym, n) {
  const p = ym.split('-').map(Number);
  const t = p[0] * 12 + (p[1] - 1) + n;
  return summaryYm_(Math.floor(t / 12), (t % 12) + 1);
}
function summaryAddDays_(iso, n) {
  const p = iso.split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
/** "16 ธันวาคม 2569" */
function summaryDayText_(iso) {
  const p = iso.split('-').map(Number);
  return p[2] + ' ' + TH_MONTHS_FULL[p[1] - 1] + ' ' + (p[0] + 543);
}
/** "ธันวาคม 2569" */
function summaryMonthText_(ym) {
  const p = ym.split('-').map(Number);
  return TH_MONTHS_FULL[p[1] - 1] + ' ' + (p[0] + 543);
}
/** "ธ.ค. 69" */
function summaryMonthShort_(ym) {
  const p = ym.split('-').map(Number);
  return THAI_MONTHS[p[1] - 1] + ' ' + String((p[0] + 543) % 100).padStart(2, '0');
}

/** แถวการใช้รถทั้งหมดของตาราง EXAT / BEM พร้อมค่าใช้จ่ายตามอัตรา (แบบเดียวกับแดชบอร์ด) */
function summaryEntries_() {
  const rates = readRates_();
  const out = [];
  ['exat', 'bem'].forEach(key => {
    const rows = logRows_(key).rows;
    const costs = computeCosts_(rates, key.toUpperCase(), rows);
    rows.forEach((r, i) => {
      if (!r.has) return;
      const c = costs[i];
      out.push({
        p: key, iso: r.iso, ym: r.ym ? summaryYm_(r.ym.y, r.ym.m) : '',
        way: String(r.expressway || '').trim(), cost: c.cost === '' ? 0 : c.cost, noRate: c.cost === '', food: c.food || 0,
        night: key === 'exat' ? !!c.night : /คิดค่ารถ/.test(r.feeText),
        cat: jobCategoryOf_(r.jobType), project: String(r.project || '').trim() || '(ไม่ระบุ)', place: String(r.place || '').trim() || '(ไม่ระบุ)',
      });
    });
  });
  return out;
}

function summaryAgg_(list) {
  const side = () => ({ points: 0, cost: 0, nights: 0, food: 0 });
  const a = { points: 0, cost: 0, nights: 0, food: 0, noRate: 0, exat: side(), bem: side(), ways: {}, cats: {}, projects: {}, days: {} };
  const bump = (map, k, e) => { const x = map[k] || (map[k] = { points: 0, cost: 0 }); x.points++; x.cost += e.cost; };
  list.forEach(e => {
    a.points++; a.cost += e.cost; a.food += e.food;
    if (e.night) a.nights++;
    if (e.noRate) a.noRate++;
    const s = a[e.p]; s.points++; s.cost += e.cost; s.food += e.food; if (e.night) s.nights++;
    bump(a.ways, e.way || '(ไม่ระบุ)', e);
    bump(a.cats, e.cat, e);
    bump(a.projects, e.project, e);
    if (e.iso) a.days[e.iso] = true;
  });
  a.workDays = Object.keys(a.days).length;
  return a;
}

/** การจองใน Bookings — เวลาในชีทเป็น "yyyy-MM-dd HH:mm" */
function summaryBookingsOn_(bookings, pick) {
  const out = { created: [], approvedAdmin: [], approvedAi: [], rejected: [], cancelled: [], changed: [] };
  bookings.forEach(b => {
    if (pick(b.requestedAt)) out.created.push(b);
    if (pick(b.reviewedAt)) {
      const approved = b.status === 'approved' || (b.status === 'cancelled' && b.prevStatus === 'approved');
      if (b.status === 'rejected') out.rejected.push(b);
      else if (approved) (b.reviewedBy === AI_REVIEWER.username ? out.approvedAi : out.approvedAdmin).push(b);
    }
    if (b.status === 'cancelled' && pick(b.cancelledAt)) out.cancelled.push(b);
    if (pick(b.changedAt)) out.changed.push(b);
  });
  return out;
}

function summaryBookings_() {
  try { return readBookings_(bookingsSheet_(false)); } catch (err) { console.error('summaryBookings_', err); return []; }
}

/* ---------- ตัวช่วยสร้าง HTML ---------- */

function summaryEsc_(v) { return String(v === null || v === undefined ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function summaryNum_(n, digits) {
  const v = Number(n) || 0;
  return digits ? v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : Math.round(v).toLocaleString('en-US');
}
/** เปลี่ยนแปลงจากช่วงก่อน: "▲ 12 (+15.0%)" — ช่วงก่อนเป็น 0 แสดงเฉพาะจำนวน */
function summaryDelta_(cur, prev, unit) {
  const d = (Number(cur) || 0) - (Number(prev) || 0);
  if (!d) return { text: 'เท่าเดิม', color: '#6B7A72' };
  const pct = prev ? ' (' + (d > 0 ? '+' : '') + summaryNum_(d / prev * 100, 1) + '%)' : '';
  return { text: (d > 0 ? '▲ ' : '▼ ') + summaryNum_(Math.abs(d)) + (unit ? ' ' + unit : '') + pct, main: (d > 0 ? '▲ ' : '▼ ') + summaryNum_(Math.abs(d)) + (unit ? ' ' + unit : ''),
    pct: pct.trim(), color: d > 0 ? '#1A5FB4' : '#B35C00' };
}
/** เพิ่มขึ้น = น้ำเงิน ▲ · ลดลง = ส้ม ▼ (ไม่ตัดสินว่าดีหรือไม่ดี — ค่าใช้จ่ายเพิ่มอาจมาจากงานเพิ่ม) · % ขึ้นบรรทัดใหม่ ให้ตารางไม่กว้างเกินจอ */
function summaryDeltaHtml_(cur, prev, unit) {
  const d = summaryDelta_(cur, prev, unit);
  if (!d.main) return '<span style="color:' + d.color + '">' + summaryEsc_(d.text) + '</span>';
  return '<span style="color:' + d.color + ';font-weight:bold">' + summaryEsc_(d.main) + '</span>' + (d.pct ? '<br><span style="color:' + d.color + ';font-size:12px">' + summaryEsc_(d.pct) + '</span>' : '');
}
/** ประโยคภาษาไทย: "เพิ่มขึ้น 9 จุด (+100.0%)" / "ลดลง 1,200 บาท (-3.1%)" / "เท่าเดิม" */
function summaryChangeText_(cur, prev, unit) {
  const d = (Number(cur) || 0) - (Number(prev) || 0);
  if (!d) return 'เท่าเดิม';
  return (d > 0 ? 'เพิ่มขึ้น ' : 'ลดลง ') + summaryNum_(Math.abs(d)) + (unit ? ' ' + unit : '') +
    (prev ? ' (' + (d > 0 ? '+' : '') + summaryNum_(d / prev * 100, 1) + '%)' : ' (ช่วงก่อนไม่มีข้อมูล)');
}
/** กล่อง "สรุปสั้น ๆ" — ประโยคที่สร้างจากตัวเลข (ไม่ใช้ AI) */
function summaryHeadline_(lines) {
  return '<div style="background:#FFF8E6;border:1px solid #F0D9A8;border-radius:10px;padding:12px 16px;margin:14px 0 4px">' +
    '<div style="font-weight:bold;margin-bottom:4px">สรุปสั้น ๆ</div><ul style="margin:0;padding-left:20px">' +
    lines.filter(Boolean).map(l => '<li style="margin:3px 0">' + summaryEsc_(l) + '</li>').join('') + '</ul></div>';
}
function summaryTopWay_(a) {
  const ways = Object.keys(a.ways).sort((x, y) => a.ways[y].cost - a.ways[x].cost);
  return ways.length ? 'สายทางที่ค่าใช้จ่ายสูงสุด: ' + ways[0] + ' ' + summaryNum_(a.ways[ways[0]].points) + ' จุด ' + summaryNum_(a.ways[ways[0]].cost) + ' บาท' +
    (a.cost ? ' (' + summaryNum_(a.ways[ways[0]].cost / a.cost * 100, 1) + '% ของทั้งหมด)' : '') : '';
}
function summaryH2_(t) { return '<h2 style="font-size:16px;margin:26px 0 8px;color:#0D5C3B;border-bottom:2px solid #E3ECE7;padding-bottom:4px">' + summaryEsc_(t) + '</h2>'; }
function summaryNote_(t) { return '<p style="margin:4px 0 10px;color:#6B7A72;font-size:12px">' + summaryEsc_(t) + '</p>'; }

/** การ์ดตัวเลขหลัก: [{ label, value, sub }] */
function summaryCards_(cards) {
  return '<table cellpadding="0" cellspacing="0" style="border-collapse:separate;border-spacing:8px 0;margin:0 -8px"><tr>' + cards.map(c =>
    '<td style="background:#F3F7F5;border-radius:10px;padding:12px 14px;vertical-align:top;min-width:120px">' +
    '<div style="font-size:12px;color:#4A5A52">' + summaryEsc_(c.label) + '</div>' +
    '<div style="font-size:22px;font-weight:bold;color:#14211B;margin:2px 0">' + summaryEsc_(c.value) + '</div>' +
    (c.sub ? '<div style="font-size:12px">' + c.sub + '</div>' : '') + '</td>').join('') + '</tr></table>';
}

/** ตาราง: head = [หัวคอลัมน์], rows = [[ค่า (HTML ที่ escape แล้ว)]] — คอลัมน์แรกชิดซ้าย ที่เหลือชิดขวา */
function summaryTable_(head, rows, foot) {
  const td = (v, i, b) => '<td style="padding:5px 10px;border-bottom:1px solid #E3ECE7;text-align:' + (i ? 'right' : 'left') + ';white-space:nowrap' + (b ? ';font-weight:bold;background:#F3F7F5' : '') + '">' + v + '</td>';
  return '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:13px;margin:4px 0 8px">' +
    '<tr>' + head.map((h, i) => '<th style="padding:6px 10px;background:#0D5C3B;color:#fff;font-weight:normal;text-align:' + (i ? 'right' : 'left') + ';white-space:nowrap">' + summaryEsc_(h) + '</th>').join('') + '</tr>' +
    rows.map(r => '<tr>' + r.map((v, i) => td(v, i)).join('') + '</tr>').join('') +
    (foot ? '<tr>' + foot.map((v, i) => td(v, i, true)).join('') + '</tr>' : '') + '</table>';
}

/**
 * กราฟแท่งแนวนอน (ตาราง HTML) — rows = [{ label, values: [ค่าชุดที่ 1, ค่าชุดที่ 2] }], series = [{ name, color }]
 * fmt = ตัวจัดรูปตัวเลขท้ายแท่ง
 */
function summaryBars_(title, rows, series, fmt) {
  const max = Math.max.apply(null, [1].concat(...rows.map(r => r.values.map(v => Number(v) || 0))));
  const W = 280;
  const bar = (v, color) => {
    const w = Math.max(v > 0 ? 2 : 0, Math.round((Number(v) || 0) / max * W));
    return '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:1px 0"><tr>' +
      (w ? '<td width="' + w + '" style="width:' + w + 'px;height:11px;background:' + color + ';font-size:0;line-height:0">&nbsp;</td>' : '') +
      '<td style="padding-left:6px;font-size:12px;color:#14211B;white-space:nowrap">' + summaryEsc_(fmt(v)) + '</td></tr></table>';
  };
  const legend = series.length > 1 ? '<div style="font-size:12px;color:#4A5A52;margin:0 0 6px">' + series.map(s =>
    '<span style="display:inline-block;width:10px;height:10px;background:' + s.color + ';margin-right:4px"></span>' + summaryEsc_(s.name)).join(' &nbsp; ') + '</div>' : '';
  return '<div style="margin:6px 0 14px"><div style="font-size:13px;font-weight:bold;margin:0 0 4px">' + summaryEsc_(title) + '</div>' + legend +
    '<table cellpadding="0" cellspacing="0" style="border-collapse:collapse">' + rows.map(r =>
      '<tr><td style="padding:3px 10px 3px 0;font-size:12px;color:#4A5A52;white-space:nowrap;vertical-align:middle">' + summaryEsc_(r.label) + '</td><td style="padding:3px 0">' +
      r.values.map((v, i) => bar(v, series[i].color)).join('') + '</td></tr>').join('') + '</table></div>';
}

function summaryWrap_(title, sub, body) {
  return '<div style="font-family:Tahoma,sans-serif;font-size:14px;line-height:1.6;color:#14211B;max-width:760px">' +
    '<div style="background:#0D5C3B;color:#fff;border-radius:10px;padding:14px 18px;margin-bottom:14px">' +
    '<div style="font-size:19px;font-weight:bold">' + summaryEsc_(title) + '</div>' +
    '<div style="font-size:13px;opacity:.9">' + summaryEsc_(sub) + '</div></div>' + body +
    '<p style="margin:24px 0 0"><a href="' + summaryEsc_(appUrl_()) + '" style="display:inline-block;background:#0D5C3B;color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px">เปิดระบบ Protection Fee</a></p>' +
    '<p style="margin:14px 0 0;color:#6B7A72;font-size:12px">ตัวเลขคำนวณจากตาราง EXAT / BEM และแท็บ Bookings ตามอัตราในแท็บ "' + summaryEsc_(RATE_SHEET) +
    '" (เดือน = เดือนที่ลงบัญชี) — สร้างเมื่อ ' + summaryEsc_(nowText_()) + ' · ระบบ Protection Fee อีเมลอัตโนมัติ ไม่ต้องตอบกลับ</p></div>';
}

/** แยกตามรถคุ้มครอง + สายทาง + ประเภทงาน + โครงการ (ใช้ในรายเดือน / รายปี) */
function summaryBreakdown_(cur, prev, prevLabel) {
  const money = v => summaryNum_(v);
  let h = summaryH2_('แยกตามรถคุ้มครอง');
  h += summaryTable_(['รถคุ้มครอง', 'จุด', 'คืน / ครั้งที่คิดค่ารถ', 'ค่าใช้จ่าย (บาท)', 'เทียบ' + prevLabel],
    [['EXAT', cur.exat], ['BEM', cur.bem]].map(x => [x[0], money(x[1].points), money(x[1].nights), money(x[1].cost), summaryDeltaHtml_(x[1].cost, prev[x[0].toLowerCase()].cost, 'บาท')]),
    ['รวม', money(cur.points), money(cur.nights), money(cur.cost), summaryDeltaHtml_(cur.cost, prev.cost, 'บาท')]);
  if (cur.exat.food) h += summaryNote_('EXAT หักค่าอาหารจุดแรกของคืนแล้ว รวม ' + money(cur.exat.food) + ' บาท (คืนละ 400 บาท)');
  const ways = uniq_(SUMMARY_WAYS.concat(Object.keys(cur.ways))).filter(w => cur.ways[w] || prev.ways[w]);
  if (ways.length) {
    h += summaryH2_('แยกตามสายทาง');
    h += summaryTable_(['สายทาง', 'จุด', 'ค่าใช้จ่าย (บาท)', 'สัดส่วนค่าใช้จ่าย', 'เทียบ' + prevLabel],
      ways.map(w => { const x = cur.ways[w] || { points: 0, cost: 0 }; const p = prev.ways[w] || { cost: 0 };
        return [summaryEsc_(w), money(x.points), money(x.cost), cur.cost ? summaryNum_(x.cost / cur.cost * 100, 1) + '%' : '-', summaryDeltaHtml_(x.cost, p.cost, 'บาท')]; }));
  }
  const cats = Object.keys(cur.cats).sort((a, b) => cur.cats[b].cost - cur.cats[a].cost);
  if (cats.length) {
    h += summaryH2_('แยกตามประเภทงาน');
    h += summaryTable_(['ประเภทงาน', 'จุด', 'ค่าใช้จ่าย (บาท)', 'เฉลี่ยต่อจุด (บาท)'],
      cats.map(c => [summaryEsc_(c), money(cur.cats[c].points), money(cur.cats[c].cost), money(cur.cats[c].points ? cur.cats[c].cost / cur.cats[c].points : 0)]));
  }
  const projects = Object.keys(cur.projects).sort((a, b) => cur.projects[b].cost - cur.projects[a].cost).slice(0, 8);
  if (projects.length) {
    h += summaryBars_('ค่าใช้จ่ายตามโครงการ (สูงสุด ' + projects.length + ' อันดับ)', projects.map(p => ({ label: p, values: [cur.projects[p].cost] })),
      [{ name: 'ค่าใช้จ่าย', color: SUMMARY_COLORS.cur }], v => summaryNum_(v) + ' บาท');
  }
  if (cur.noRate) h += summaryNote_('มี ' + cur.noRate + ' จุดที่ยังไม่มีอัตราค่ารถ (ไม่ได้นับค่าใช้จ่าย) — ตรวจแท็บ "' + RATE_SHEET + '"');
  return h;
}


/** สรุปการจองในช่วง (ตัวเลข + ตาราง) */
function summaryBookingStats_(on, pending) {
  const n = x => summaryNum_(x.length);
  const approved = on.approvedAdmin.length + on.approvedAi.length;
  const rows = [
    ['จองใหม่', n(on.created)],
    ['อนุมัติแล้ว', summaryNum_(approved) + (on.approvedAi.length ? ' (AI อนุมัติเอง ' + n(on.approvedAi) + ' · ผู้ดูแลระบบ ' + n(on.approvedAdmin) + ')' : '')],
    ['ไม่อนุมัติ', n(on.rejected)],
    ['ยกเลิก', n(on.cancelled)],
    ['แก้ไข / ย้ายวันที่หลังอนุมัติ', n(on.changed)],
  ];
  if (pending !== undefined) rows.push(['รออนุมัติอยู่ตอนนี้', summaryNum_(pending)]);
  return summaryTable_(['การจอง', 'จำนวน'], rows.map(r => [summaryEsc_(r[0]), summaryEsc_(r[1])]));
}

/* ---------- สรุปรายวัน ---------- */

/** iso = วันที่สรุป (ปกติ = เมื่อวาน) · ใช้ตาราง EXAT / BEM ของคืนวันนั้น + กิจกรรมการจองของวันนั้น + งานคืนถัดไป */
function buildDailySummary_(iso, data) {
  data = data || {};
  const entries = data.entries || summaryEntries_();
  const bookings = data.bookings || summaryBookings_();
  const day = summaryAgg_(entries.filter(e => e.iso === iso));
  const prevDay = summaryAgg_(entries.filter(e => e.iso === summaryAddDays_(iso, -1)));
  const ym = iso.slice(0, 7);
  const dom = Number(iso.slice(8, 10));
  // เดือนนี้ถึงวันนี้ เทียบช่วงเดียวกันของเดือนก่อน (ตามคอลัมน์วันที่)
  const mtd = summaryAgg_(entries.filter(e => e.iso && e.iso.slice(0, 7) === ym && e.iso <= iso));
  const pym = summaryShiftYm_(ym, -1);
  const pmtd = summaryAgg_(entries.filter(e => e.iso && e.iso.slice(0, 7) === pym && Number(e.iso.slice(8, 10)) <= dom));
  const on = summaryBookingsOn_(bookings, t => String(t || '').slice(0, 10) === iso);
  const pending = bookings.filter(b => b.status === 'pending').length;
  const next = summaryAddDays_(iso, 1);
  const upcoming = bookings.filter(b => b.date === next && (b.status === 'approved' || b.status === 'pending'));
  const activity = on.created.length + on.approvedAdmin.length + on.approvedAi.length + on.rejected.length + on.cancelled.length + on.changed.length;
  const empty = !day.points && !activity && !upcoming.length;

  let h = summaryCards_([
    { label: 'งานคืนนี้ (จุด)', value: summaryNum_(day.points), sub: summaryDeltaHtml_(day.points, prevDay.points, 'จุด') + ' <span style="color:#6B7A72">เทียบวันก่อน</span>' },
    { label: 'ค่าใช้จ่าย (บาท)', value: summaryNum_(day.cost), sub: 'EXAT ' + summaryNum_(day.exat.cost) + ' · BEM ' + summaryNum_(day.bem.cost) },
    { label: 'การจองใหม่', value: summaryNum_(on.created.length), sub: 'รออนุมัติตอนนี้ ' + summaryNum_(pending) },
    { label: 'งานคืนถัดไป', value: summaryNum_(upcoming.length), sub: summaryEsc_(bookingDateShort_(next)) },
  ]);

  h += summaryH2_('งานที่ทำ คืนวันที่ ' + summaryDayText_(iso));
  if (day.points) {
    h += summaryTable_(['รถคุ้มครอง', 'จุด', 'คืน / ครั้งที่คิดค่ารถ', 'ค่าใช้จ่าย (บาท)'],
      [['EXAT', day.exat], ['BEM', day.bem]].filter(x => x[1].points).map(x => [x[0], summaryNum_(x[1].points), summaryNum_(x[1].nights), summaryNum_(x[1].cost)]),
      ['รวม', summaryNum_(day.points), summaryNum_(day.nights), summaryNum_(day.cost)]);
    const ways = Object.keys(day.ways);
    h += summaryTable_(['สายทาง', 'จุด', 'ค่าใช้จ่าย (บาท)'], ways.map(w => [summaryEsc_(w), summaryNum_(day.ways[w].points), summaryNum_(day.ways[w].cost)]));
    if (day.exat.food) h += summaryNote_('EXAT หักค่าอาหารจุดแรกของคืนแล้ว ' + summaryNum_(day.exat.food) + ' บาท');
  } else {
    h += '<p style="margin:4px 0">ไม่มีงานบันทึกในตาราง EXAT / BEM ของวันนี้</p>';
  }

  h += summaryH2_('การจองวันนี้');
  h += summaryBookingStats_(on, pending);
  const list = on.created.concat(on.approvedAi, on.approvedAdmin, on.rejected, on.cancelled)
    .filter((b, i, arr) => arr.findIndex(x => x.id === b.id) === i).slice(0, 20);
  if (list.length) {
    const st = b => ({ pending: 'รออนุมัติ', approved: b.reviewedBy === AI_REVIEWER.username ? 'AI อนุมัติ' : 'อนุมัติแล้ว', rejected: 'ไม่อนุมัติ', cancelled: 'ยกเลิก' }[b.status] || b.status);
    h += summaryTable_(['วันที่ใช้รถ', 'ประเภทงาน', 'รถคุ้มครอง', 'จุด', 'สถานะ'],
      list.map(b => [summaryEsc_(bookingDateShort_(b.date)), summaryEsc_(b.jobType || b.title), summaryEsc_(b.provider), summaryNum_(placeLines_(b.places).length), summaryEsc_(st(b))]));
  }

  h += summaryH2_('งานคืนถัดไป · ' + summaryDayText_(next));
  if (upcoming.length) {
    h += summaryTable_(['ประเภทงาน', 'รถคุ้มครอง', 'สายทาง', 'จุด', 'ผู้เข้างาน', 'สถานะ'],
      upcoming.map(b => [summaryEsc_(b.jobType || b.title), summaryEsc_(b.provider), summaryEsc_(b.expressway), summaryNum_(placeLines_(b.places).length), summaryEsc_(b.worker), b.status === 'pending' ? 'รออนุมัติ' : 'อนุมัติแล้ว']));
  } else {
    h += '<p style="margin:4px 0">ยังไม่มีการจอง</p>';
  }

  h += summaryH2_('เดือน' + summaryMonthText_(ym) + ' ถึงวันนี้ (1–' + dom + ')');
  h += summaryTable_(['', 'เดือนนี้', 'ช่วงเดียวกันเดือนก่อน', 'เปลี่ยนแปลง'], [
    ['จุดที่ทำงาน', summaryNum_(mtd.points), summaryNum_(pmtd.points), summaryDeltaHtml_(mtd.points, pmtd.points, 'จุด')],
    ['ค่าใช้จ่าย (บาท)', summaryNum_(mtd.cost), summaryNum_(pmtd.cost), summaryDeltaHtml_(mtd.cost, pmtd.cost, 'บาท')],
    ['วันที่มีงาน', summaryNum_(mtd.workDays), summaryNum_(pmtd.workDays), summaryDeltaHtml_(mtd.workDays, pmtd.workDays, 'วัน')],
    ['เฉลี่ยต่อจุด (บาท)', summaryNum_(mtd.points ? mtd.cost / mtd.points : 0), summaryNum_(pmtd.points ? pmtd.cost / pmtd.points : 0), ''],
  ]);

  const subject = '[สรุปงานรายวัน] Protection Fee ' + bookingDateShort_(iso) + ' · ' + summaryNum_(day.points) + ' จุด · ' + summaryNum_(day.cost) + ' บาท';
  const html = summaryWrap_('สรุปงานประจำวัน', summaryDayText_(iso), h);
  const plain = 'สรุปงานประจำวัน ' + summaryDayText_(iso) + '\n' +
    'งาน ' + day.points + ' จุด ค่าใช้จ่าย ' + summaryNum_(day.cost) + ' บาท (EXAT ' + summaryNum_(day.exat.cost) + ' · BEM ' + summaryNum_(day.bem.cost) + ')\n' +
    'การจองใหม่ ' + on.created.length + ' · อนุมัติ ' + (on.approvedAdmin.length + on.approvedAi.length) + ' · ไม่อนุมัติ ' + on.rejected.length + ' · ยกเลิก ' + on.cancelled.length + ' · รออนุมัติ ' + pending + '\n' +
    'งานคืนถัดไป ' + upcoming.length + ' รายการ\nเปิดระบบ: ' + appUrl_();
  return { kind: 'daily', ref: iso, subject, html, plain, empty, stats: { points: day.points, cost: day.cost, created: on.created.length, upcoming: upcoming.length } };
}

/* ---------- สรุปรายเดือน ---------- */

function buildMonthlySummary_(ym, data) {
  data = data || {};
  const entries = data.entries || summaryEntries_();
  const bookings = data.bookings || summaryBookings_();
  const by = k => summaryAgg_(entries.filter(e => e.ym === k));
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  const cur = by(ym), prev = by(summaryShiftYm_(ym, -1)), ly = by(summaryShiftYm_(ym, -12));
  const days = new Date(y, m, 0).getDate();
  const ytd = summaryAgg_(entries.filter(e => e.ym && e.ym.slice(0, 4) === String(y) && e.ym <= ym));
  const lytd = summaryAgg_(entries.filter(e => e.ym && e.ym.slice(0, 4) === String(y - 1) && Number(e.ym.slice(5, 7)) <= m));
  const on = summaryBookingsOn_(bookings, t => String(t || '').slice(0, 7) === ym);
  const prevName = summaryMonthShort_(summaryShiftYm_(ym, -1)), lyName = summaryMonthShort_(summaryShiftYm_(ym, -12));

  let h = summaryCards_([
    { label: 'จุดที่ทำงาน', value: summaryNum_(cur.points), sub: summaryDeltaHtml_(cur.points, prev.points, 'จุด') + ' <span style="color:#6B7A72">เทียบ ' + summaryEsc_(prevName) + '</span>' },
    { label: 'ค่าใช้จ่ายรวม (บาท)', value: summaryNum_(cur.cost), sub: summaryDeltaHtml_(cur.cost, prev.cost, 'บาท') + ' <span style="color:#6B7A72">เทียบ ' + summaryEsc_(prevName) + '</span>' },
    { label: 'เฉลี่ยต่อจุด (บาท)', value: summaryNum_(cur.points ? cur.cost / cur.points : 0), sub: '<span style="color:#6B7A72">' + summaryEsc_(prevName) + ' ' + summaryNum_(prev.points ? prev.cost / prev.points : 0) + '</span>' },
    { label: 'วันที่มีงาน', value: summaryNum_(cur.workDays) + ' / ' + days, sub: '<span style="color:#6B7A72">เฉลี่ย ' + summaryNum_(cur.workDays ? cur.points / cur.workDays : 0, 1) + ' จุดต่อวันทำงาน</span>' },
  ]);
  h += summaryHeadline_([
    'เดือน' + summaryMonthText_(ym) + ' มีงาน ' + summaryNum_(cur.points) + ' จุด ' + summaryChangeText_(cur.points, prev.points, 'จุด') + ' จากเดือนก่อน (' + prevName + ' ' + summaryNum_(prev.points) + ' จุด)',
    'ค่าใช้จ่ายรวม ' + summaryNum_(cur.cost) + ' บาท ' + summaryChangeText_(cur.cost, prev.cost, 'บาท') + ' จากเดือนก่อน — EXAT ' + summaryNum_(cur.exat.cost) + ' บาท · BEM ' + summaryNum_(cur.bem.cost) + ' บาท',
    'เทียบเดือนเดียวกันปีที่แล้ว (' + lyName + '): งาน' + summaryChangeText_(cur.points, ly.points, 'จุด') + ' · ค่าใช้จ่าย' + summaryChangeText_(cur.cost, ly.cost, 'บาท'),
    'เฉลี่ย ' + summaryNum_(cur.points ? cur.cost / cur.points : 0) + ' บาทต่อจุด · ' + summaryNum_(cur.workDays ? cur.points / cur.workDays : 0, 1) + ' จุดต่อวันที่มีงาน · ทำงาน ' + cur.workDays + ' วันจาก ' + days + ' วัน',
    'ตั้งแต่ต้นปีถึงเดือนนี้ รวม ' + summaryNum_(ytd.points) + ' จุด ' + summaryNum_(ytd.cost) + ' บาท — ค่าใช้จ่าย' + summaryChangeText_(ytd.cost, lytd.cost, 'บาท') + ' จากช่วงเดียวกันปีก่อน',
    summaryTopWay_(cur),
  ]);

  h += summaryH2_('เทียบกับเดือนก่อนและเดือนเดียวกันปีที่แล้ว');
  const row = (label, f, unit) => [summaryEsc_(label), summaryNum_(f(cur)), summaryNum_(f(prev)), summaryDeltaHtml_(f(cur), f(prev), unit), summaryNum_(f(ly)), summaryDeltaHtml_(f(cur), f(ly), unit)];
  h += summaryTable_(['', summaryMonthShort_(ym), prevName, 'เทียบเดือนก่อน', lyName, 'เทียบปีที่แล้ว'], [
    row('จุดที่ทำงาน', a => a.points, 'จุด'),
    row('คืน / ครั้งที่คิดค่ารถ', a => a.nights, ''),
    row('ค่าใช้จ่ายรวม (บาท)', a => a.cost, 'บาท'),
    row('EXAT (บาท)', a => a.exat.cost, 'บาท'),
    row('BEM (บาท)', a => a.bem.cost, 'บาท'),
    row('วันที่มีงาน', a => a.workDays, 'วัน'),
  ]);

  h += summaryH2_('ค่าเฉลี่ย');
  const avg = a => [a.points ? a.cost / a.points : 0, a.nights ? a.cost / a.nights : 0, a.workDays ? a.points / a.workDays : 0, a.cost / days];
  const ac = avg(cur), ap = avg(prev);
  const prevDays = new Date(y, m - 1, 0).getDate();
  ap[3] = prev.cost / prevDays;
  h += summaryTable_(['ค่าเฉลี่ย', summaryMonthShort_(ym), prevName, 'เปลี่ยนแปลง'], [
    ['ค่าใช้จ่ายต่อจุด (บาท)', summaryNum_(ac[0]), summaryNum_(ap[0]), summaryDeltaHtml_(ac[0], ap[0], 'บาท')],
    ['ค่าใช้จ่ายต่อคืน / ครั้ง (บาท)', summaryNum_(ac[1]), summaryNum_(ap[1]), summaryDeltaHtml_(ac[1], ap[1], 'บาท')],
    ['จุดต่อวันที่มีงาน', summaryNum_(ac[2], 1), summaryNum_(ap[2], 1), ''],
    ['ค่าใช้จ่ายเฉลี่ยต่อวัน (ทั้งเดือน, บาท)', summaryNum_(ac[3]), summaryNum_(ap[3]), summaryDeltaHtml_(ac[3], ap[3], 'บาท')],
  ]);

  // กราฟ 12 เดือนล่าสุด เทียบเดือนเดียวกันปีก่อน
  const months = [];
  for (let i = 11; i >= 0; i--) months.push(summaryShiftYm_(ym, -i));
  const series = [{ name: '12 เดือนล่าสุด', color: SUMMARY_COLORS.cur }, { name: 'เดือนเดียวกันปีก่อน', color: SUMMARY_COLORS.prev }];
  h += summaryH2_('แนวโน้ม 12 เดือน');
  h += summaryBars_('ค่าใช้จ่ายรายเดือน (บาท)', months.map(k => ({ label: summaryMonthShort_(k), values: [by(k).cost, by(summaryShiftYm_(k, -12)).cost] })), series, v => summaryNum_(v));
  h += summaryBars_('จำนวนจุดที่ทำงานรายเดือน', months.map(k => ({ label: summaryMonthShort_(k), values: [by(k).points, by(summaryShiftYm_(k, -12)).points] })), series, v => summaryNum_(v) + ' จุด');

  h += summaryH2_('สะสมตั้งแต่ต้นปี (ม.ค.–' + THAI_MONTHS[m - 1] + ' ' + (y + 543) + ')');
  h += summaryTable_(['', 'ปี ' + (y + 543), 'ช่วงเดียวกันปี ' + (y + 542), 'เปลี่ยนแปลง'], [
    ['จุดที่ทำงาน', summaryNum_(ytd.points), summaryNum_(lytd.points), summaryDeltaHtml_(ytd.points, lytd.points, 'จุด')],
    ['ค่าใช้จ่ายรวม (บาท)', summaryNum_(ytd.cost), summaryNum_(lytd.cost), summaryDeltaHtml_(ytd.cost, lytd.cost, 'บาท')],
    ['เฉลี่ยต่อเดือน (บาท)', summaryNum_(ytd.cost / m), summaryNum_(lytd.cost / m), summaryDeltaHtml_(ytd.cost / m, lytd.cost / m, 'บาท')],
  ]);

  h += summaryBreakdown_(cur, prev, 'เดือนก่อน');
  h += summaryH2_('การจองในเดือนนี้');
  h += summaryBookingStats_(on);

  const subject = '[สรุปงานรายเดือน] Protection Fee ' + summaryMonthText_(ym) + ' · ' + summaryNum_(cur.points) + ' จุด · ' + summaryNum_(cur.cost) + ' บาท';
  const d = summaryDelta_(cur.cost, prev.cost, 'บาท');
  const plain = 'สรุปงานรายเดือน ' + summaryMonthText_(ym) + '\nงาน ' + cur.points + ' จุด ค่าใช้จ่าย ' + summaryNum_(cur.cost) + ' บาท (' + d.text + ' เทียบ ' + prevName + ')\n' +
    'EXAT ' + summaryNum_(cur.exat.cost) + ' · BEM ' + summaryNum_(cur.bem.cost) + '\nเปิดระบบ: ' + appUrl_();
  return { kind: 'monthly', ref: ym, subject, html: summaryWrap_('สรุปงานรายเดือน', summaryMonthText_(ym), h), plain, empty: !cur.points && !on.created.length,
    stats: { points: cur.points, cost: cur.cost, prevPoints: prev.points, prevCost: prev.cost, lyCost: ly.cost } };
}

/* ---------- สรุปรายปี ---------- */

function buildYearlySummary_(y, data) {
  data = data || {};
  y = Number(y);
  const entries = data.entries || summaryEntries_();
  const bookings = data.bookings || summaryBookings_();
  const ofYear = yy => summaryAgg_(entries.filter(e => e.ym && e.ym.slice(0, 4) === String(yy)));
  const ofMonth = k => summaryAgg_(entries.filter(e => e.ym === k));
  const cur = ofYear(y), prev = ofYear(y - 1);
  const on = summaryBookingsOn_(bookings, t => String(t || '').slice(0, 4) === String(y));
  const months = Array.from({ length: 12 }, (_, i) => summaryYm_(y, i + 1));
  const mc = months.map(ofMonth), mp = months.map(k => ofMonth(summaryShiftYm_(k, -12)));
  const active = mc.filter(a => a.points).length || 1;
  const yName = 'ปี ' + (y + 543), pName = 'ปี ' + (y + 542);
  const best = mc.reduce((b, a, i) => (a.cost > mc[b].cost ? i : b), 0);

  let h = summaryCards_([
    { label: 'จุดที่ทำงานทั้งปี', value: summaryNum_(cur.points), sub: summaryDeltaHtml_(cur.points, prev.points, 'จุด') + ' <span style="color:#6B7A72">เทียบ' + pName + '</span>' },
    { label: 'ค่าใช้จ่ายทั้งปี (บาท)', value: summaryNum_(cur.cost), sub: summaryDeltaHtml_(cur.cost, prev.cost, 'บาท') + ' <span style="color:#6B7A72">เทียบ' + pName + '</span>' },
    { label: 'เฉลี่ยต่อเดือน (บาท)', value: summaryNum_(cur.cost / active), sub: '<span style="color:#6B7A72">' + active + ' เดือนที่มีงาน</span>' },
    { label: 'เฉลี่ยต่อจุด (บาท)', value: summaryNum_(cur.points ? cur.cost / cur.points : 0), sub: '<span style="color:#6B7A72">' + pName + ' ' + summaryNum_(prev.points ? prev.cost / prev.points : 0) + '</span>' },
  ]);
  h += summaryHeadline_([
    yName + ' มีงานทั้งหมด ' + summaryNum_(cur.points) + ' จุด ' + summaryChangeText_(cur.points, prev.points, 'จุด') + ' จาก' + pName + ' (' + summaryNum_(prev.points) + ' จุด)',
    'ค่าใช้จ่ายรวม ' + summaryNum_(cur.cost) + ' บาท ' + summaryChangeText_(cur.cost, prev.cost, 'บาท') + ' จาก' + pName + ' — EXAT ' + summaryNum_(cur.exat.cost) + ' บาท · BEM ' + summaryNum_(cur.bem.cost) + ' บาท',
    'เฉลี่ยเดือนละ ' + summaryNum_(cur.cost / active) + ' บาท (' + active + ' เดือนที่มีงาน) · ' + summaryNum_(cur.points ? cur.cost / cur.points : 0) + ' บาทต่อจุด',
    mc[best].cost ? 'เดือนที่ค่าใช้จ่ายสูงสุด: ' + TH_MONTHS_FULL[best] + ' ' + summaryNum_(mc[best].cost) + ' บาท (' + summaryNum_(mc[best].points) + ' จุด)' : '',
    summaryTopWay_(cur),
  ]);

  h += summaryH2_(yName + ' เทียบ' + pName);
  const row = (label, f, unit, dg) => [summaryEsc_(label), summaryNum_(f(cur), dg), summaryNum_(f(prev), dg), summaryDeltaHtml_(f(cur), f(prev), unit)];
  const pActive = mp.filter(a => a.points).length || 1;
  h += summaryTable_(['', yName, pName, 'เปลี่ยนแปลง'], [
    row('จุดที่ทำงาน', a => a.points, 'จุด'),
    row('คืน / ครั้งที่คิดค่ารถ', a => a.nights, ''),
    row('วันที่มีงาน', a => a.workDays, 'วัน'),
    row('ค่าใช้จ่ายรวม (บาท)', a => a.cost, 'บาท'),
    row('EXAT (บาท)', a => a.exat.cost, 'บาท'),
    row('BEM (บาท)', a => a.bem.cost, 'บาท'),
    row('ค่าใช้จ่ายต่อจุด (บาท)', a => (a.points ? a.cost / a.points : 0), 'บาท'),
    [summaryEsc_('ค่าใช้จ่ายเฉลี่ยต่อเดือนที่มีงาน (บาท)'), summaryNum_(cur.cost / active), summaryNum_(prev.cost / pActive), summaryDeltaHtml_(cur.cost / active, prev.cost / pActive, 'บาท')],
    row('จุดเฉลี่ยต่อวันที่มีงาน', a => (a.workDays ? a.points / a.workDays : 0), '', 1),
  ]);
  if (mc[best].cost) h += summaryNote_('เดือนที่ค่าใช้จ่ายสูงสุด: ' + summaryMonthText_(months[best]) + ' ' + summaryNum_(mc[best].cost) + ' บาท (' + summaryNum_(mc[best].points) + ' จุด)');

  const series = [{ name: yName, color: SUMMARY_COLORS.cur }, { name: pName, color: SUMMARY_COLORS.prev }];
  h += summaryH2_('รายเดือน');
  h += summaryBars_('ค่าใช้จ่ายรายเดือน (บาท)', months.map((k, i) => ({ label: THAI_MONTHS[i], values: [mc[i].cost, mp[i].cost] })), series, v => summaryNum_(v));
  h += summaryBars_('จำนวนจุดที่ทำงานรายเดือน', months.map((k, i) => ({ label: THAI_MONTHS[i], values: [mc[i].points, mp[i].points] })), series, v => summaryNum_(v) + ' จุด');
  h += summaryTable_(['เดือน', 'จุด', 'EXAT (บาท)', 'BEM (บาท)', 'รวม (บาท)', 'เทียบเดือนเดียวกัน' + pName],
    months.map((k, i) => [summaryEsc_(TH_MONTHS_FULL[i]), summaryNum_(mc[i].points), summaryNum_(mc[i].exat.cost), summaryNum_(mc[i].bem.cost), summaryNum_(mc[i].cost), summaryDeltaHtml_(mc[i].cost, mp[i].cost, 'บาท')]),
    ['รวมทั้งปี', summaryNum_(cur.points), summaryNum_(cur.exat.cost), summaryNum_(cur.bem.cost), summaryNum_(cur.cost), summaryDeltaHtml_(cur.cost, prev.cost, 'บาท')]);

  h += summaryBreakdown_(cur, prev, pName);
  h += summaryH2_('การจองใน' + yName);
  h += summaryBookingStats_(on);

  const subject = '[สรุปงานรายปี] Protection Fee ' + yName + ' · ' + summaryNum_(cur.points) + ' จุด · ' + summaryNum_(cur.cost) + ' บาท';
  const plain = 'สรุปงานรายปี ' + yName + '\nงาน ' + cur.points + ' จุด ค่าใช้จ่าย ' + summaryNum_(cur.cost) + ' บาท (' + summaryDelta_(cur.cost, prev.cost, 'บาท').text + ' เทียบ' + pName + ')\nเปิดระบบ: ' + appUrl_();
  return { kind: 'yearly', ref: String(y), subject, html: summaryWrap_('สรุปงานรายปี', yName + ' (พ.ศ.) · ค.ศ. ' + y, h), plain, empty: !cur.points,
    stats: { points: cur.points, cost: cur.cost, prevPoints: prev.points, prevCost: prev.cost } };
}

/** kind + ref ตามที่ขอ — ref ว่าง = ช่วงล่าสุดที่จบแล้ว (เมื่อวาน / เดือนก่อน / ปีก่อน) */
function buildSummary_(kind, ref, data) {
  const now = new Date();
  const today = summaryIso_(now);
  if (kind === 'daily') {
    const iso = /^\d{4}-\d{2}-\d{2}$/.test(String(ref || '')) ? String(ref) : summaryAddDays_(today, -1);
    return buildDailySummary_(iso, data);
  }
  if (kind === 'monthly') {
    const ym = /^\d{4}-\d{2}$/.test(String(ref || '')) ? String(ref) : summaryShiftYm_(today.slice(0, 7), -1);
    return buildMonthlySummary_(ym, data);
  }
  if (kind === 'yearly') {
    const y = /^\d{4}$/.test(String(ref || '')) ? Number(ref) : Number(today.slice(0, 4)) - 1;
    return buildYearlySummary_(y, data);
  }
  throw new Error('ไม่รู้จักชนิดสรุป: ' + kind);
}

/** ส่ง 1 ฉบับ + บันทึก AuditLog (action "summary_<ชนิด>") — คืนผล ไม่โยนข้อผิดพลาด */
function sendSummaryMail_(mail, to, cc, by, test) {
  to = uniq_((to || []).map(e => String(e).trim().toLowerCase()).filter(e => NOTIFY_EMAIL_RE.test(e)));
  cc = uniq_((cc || []).map(e => String(e).trim().toLowerCase()).filter(e => NOTIFY_EMAIL_RE.test(e) && to.indexOf(e) < 0));
  const detail = { kind: mail.kind, ref: mail.ref, to: to.join(', '), cc: cc.join(', '), test: !!test, result: '' };
  try {
    if (!to.length) detail.result = 'skipped: ไม่มีอีเมลผู้รับ';
    else if (MailApp.getRemainingDailyQuota() < to.length + cc.length) detail.result = 'failed: โควตาอีเมลวันนี้ไม่พอ';
    else {
      const opts = { to: to.join(','), subject: (test ? '[ทดสอบ] ' : '') + mail.subject, body: mail.plain, htmlBody: mail.html, name: 'Protection Fee' };
      if (cc.length) opts.cc = cc.join(',');
      MailApp.sendEmail(opts);
      detail.result = 'ok';
    }
  } catch (err) {
    detail.result = 'failed: ' + String((err && err.message) || err).slice(0, 300);
  }
  try { audit_(by || 'system', 'summary_' + mail.kind, '', '', detail); } catch (err) { console.error('summary audit failed', err); }
  return detail;
}

/** ตัวตั้งเวลารายวัน (ตามชั่วโมงที่ตั้งไว้): รายวัน = เมื่อวาน · วันที่ 1 = เดือนก่อน · 1 ม.ค. = ปีก่อน — ส่งแต่ละรอบครั้งเดียว */
function summaryMailJob() {
  const s = summarySettings_();
  const props = PropertiesService.getScriptProperties();
  const today = summaryIso_(new Date());
  const d = Number(today.slice(8, 10)), m = Number(today.slice(5, 7));
  const want = [];
  if (s.daily) want.push(['daily', summaryAddDays_(today, -1)]);
  if (s.monthly && d === 1) want.push(['monthly', summaryShiftYm_(today.slice(0, 7), -1)]);
  if (s.yearly && d === 1 && m === 1) want.push(['yearly', String(Number(today.slice(0, 4)) - 1)]);
  if (!want.length) return [];
  const data = { entries: summaryEntries_(), bookings: summaryBookings_() };
  const to = summaryTo_(s), cc = summaryCc_(s, to);
  return want.map(w => {
    const key = 'SUMMARY_SENT_' + w[0];
    if (props.getProperty(key) === w[1]) return { kind: w[0], ref: w[1], result: 'already sent' };
    let mail;
    try { mail = buildSummary_(w[0], w[1], data); } catch (err) {
      const r = { kind: w[0], ref: w[1], result: 'failed: ' + String((err && err.message) || err).slice(0, 300) };
      try { audit_('system', 'summary_' + w[0], '', '', r); } catch (e) { /* ไม่เป็นไร */ }
      return r;
    }
    if (w[0] === 'daily' && s.skipEmpty && mail.empty) {
      props.setProperty(key, w[1]);
      return { kind: w[0], ref: w[1], result: 'skipped: ไม่มีงานและการจอง' };
    }
    const r = sendSummaryMail_(mail, to, cc, 'system');
    if (r.result === 'ok') props.setProperty(key, w[1]);
    return r;
  });
}

function summaryTriggerOn_() {
  try { return ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === SUMMARY_JOB); } catch (err) { return false; }
}

/** เปิด / ปิดตัวตั้งเวลารายวันตามการตั้งค่า (ชั่วโมงเปลี่ยน = สร้างใหม่) */
function ensureSummaryTrigger_(s) {
  const props = PropertiesService.getScriptProperties();
  const sig = s.daily || s.monthly || s.yearly ? 'daily@' + s.hour : '';
  const existing = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === SUMMARY_JOB);
  if (existing.length === (sig ? 1 : 0) && props.getProperty('SUMMARY_TRIGGER') === sig) return;
  existing.forEach(t => ScriptApp.deleteTrigger(t));
  if (sig) ScriptApp.newTrigger(SUMMARY_JOB).timeBased().everyDays(1).atHour(Number(s.hour)).inTimezone(CONFIG.TIMEZONE).create();
  props.setProperty('SUMMARY_TRIGGER', sig);
}

function summarySettingsOut_() {
  const s = summarySettings_();
  const props = PropertiesService.getScriptProperties();
  let quota = null;
  try { quota = MailApp.getRemainingDailyQuota(); } catch (err) { quota = null; }
  const last = {};
  SUMMARY_KINDS.forEach(k => { last[k] = props.getProperty('SUMMARY_SENT_' + k) || ''; });
  return { settings: s, to: summaryTo_(s), usingNotify: !emailList_(s.to).length, cc: summaryCc_(s), triggerOn: summaryTriggerOn_(), lastSent: last, quota };
}

/** ผู้ดูแลระบบ: การตั้งค่าอีเมลสรุป */
function getSummarySettings(token) {
  requireUser_(token, true);
  return summarySettingsOut_();
}

function saveSummarySettings(token, form) {
  const user = requireUser_(token, true);
  form = form || {};
  const s = summarySettings_();
  const flag = k => (form[k] === undefined ? s[k] : form[k] === true || form[k] === 'true' || form[k] === 'on');
  const next = {
    to: form.to === undefined ? s.to : checkEmails_(emailList_(String(form.to || '').toLowerCase().slice(0, 2000)), 'ส่งถึง').join(', '),
    cc: form.cc === undefined ? s.cc : checkEmails_(emailList_(String(form.cc || '').toLowerCase().slice(0, 2000)), 'สำเนา (CC)').join(', '),
    daily: flag('daily'), monthly: flag('monthly'), yearly: flag('yearly'), skipEmpty: flag('skipEmpty'), ccAdmins: flag('ccAdmins'),
    hour: Math.min(23, Math.max(0, Math.floor(Number(form.hour === undefined ? s.hour : form.hour)))),
  };
  if (isNaN(next.hour)) next.hour = SUMMARY_DEFAULTS.hour;
  PropertiesService.getScriptProperties().setProperty(SUMMARY_PROP, JSON.stringify(next));
  ensureSummaryTrigger_(next);
  audit_(user.username, 'summary_settings', '', '', next);
  return summarySettingsOut_();
}

/** ดูตัวอย่างอีเมลสรุป (HTML) ในหน้าเว็บ — ไม่ส่งอีเมล */
function previewSummary(token, kind, ref) {
  requireUser_(token, true);
  const mail = buildSummary_(String(kind || ''), ref);
  return { kind: mail.kind, ref: mail.ref, subject: mail.subject, html: mail.html, empty: mail.empty };
}

/** ส่งทดสอบถึงอีเมลของผู้กดเท่านั้น (ไม่ส่งสำเนาถึงผู้จัดการ) */
function sendSummaryTest(token, kind, ref) {
  const user = requireUser_(token, true);
  const me = String(user.email || userEmail_(user.username) || '').trim().toLowerCase();
  if (!NOTIFY_EMAIL_RE.test(me)) throw new Error('บัญชีของคุณยังไม่มีอีเมล — เพิ่มอีเมลในบัญชีของฉันก่อน');
  const mail = buildSummary_(String(kind || ''), ref);
  const r = sendSummaryMail_(mail, [me], [], user.username, true);
  if (r.result !== 'ok') throw new Error('ส่งไม่สำเร็จ — ' + r.result);
  return { to: me, subject: '[ทดสอบ] ' + mail.subject };
}

/** รันครั้งเดียวจากตัวแก้ไข: ให้สิทธิ์ส่งอีเมล / ตัวตั้งเวลา และเปิดการส่งสรุปอัตโนมัติ */
function setupSummary() {
  const s = summarySettings_();
  ensureSummaryTrigger_(s);
  console.log('สรุปงานทางอีเมล — ตัวตั้งเวลา: ' + (summaryTriggerOn_() ? 'เปิด ทุกวันเวลา ' + s.hour + ':00 น.' : 'ปิด') +
    ' · ถึง: ' + summaryTo_(s).join(', ') + ' · สำเนา: ' + (summaryCc_(s).join(', ') || '-') + ' · โควตาอีเมลวันนี้เหลือ ' + MailApp.getRemainingDailyQuota() + ' ฉบับ');
}

/* ------------------------------------------------------------------ */
/* แจ้งเตือนบนมือถือ / คอมพิวเตอร์ (Web Push) + ตัวเลขบนไอคอนแอป                     */
/* ------------------------------------------------------------------ */
// เครื่องที่ติดตั้งแอปแล้วกด "เปิดการแจ้งเตือน" จะได้แจ้งเตือนพร้อมตัวเลขบนไอคอน:
//   ผู้ดูแลระบบ = การจองที่รออนุมัติทั้งหมด · ผู้ใช้งาน = การจองของตัวเองที่ยังรออนุมัติ
// ส่งตรงจาก Apps Script ไปบริการ push ของเบราว์เซอร์ (Apple / Google / Mozilla / Microsoft) แบบไม่มีเนื้อหา
// — service worker (public/sw.js) ดึงข้อความจาก pushInbox แล้วแสดงเอง จึงไม่ต้องเข้ารหัสเนื้อหา
// ลายเซ็น VAPID (ES256 / P-256) คำนวณในสคริปต์นี้ กุญแจลับเก็บใน Script Property PUSH_VAPID ไม่ออกไปที่ไหน
// ส่งไม่สำเร็จไม่กระทบการจอง — ผลบันทึกใน AuditLog (action "push_<ชนิด>")

const PUSH_SHEET = 'PushSubscriptions';
const PUSH_HEADERS = ['username', 'endpoint', 'device', 'createdAt', 'lastSeen'];
const PUSH_PROP = 'PUSH_VAPID';
const PUSH_MSG_SECONDS = 6 * 60 * 60;
// รับเฉพาะที่อยู่ของบริการ push จริง — กันไม่ให้ใช้ระบบยิงคำขอไปที่อื่น
const PUSH_ENDPOINT_RE = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|android\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)\/[^\s]{8,}$/;

// ค่าคงที่ BigInt — ตัวแก้ไข Apps Script ไม่รับรูปแบบ 0n / 1n จึงสร้างด้วย BigInt()
const BN0 = BigInt(0), BN1 = BigInt(1), BN2 = BigInt(2), BN3 = BigInt(3), BN4 = BigInt(4), BN8 = BigInt(8), BN255 = BigInt(255);

// เส้นโค้ง P-256 (secp256r1)
const P256 = {
  p: BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
  n: BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
  gx: BigInt('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
  gy: BigInt('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'),
};

function modP_(a, m) { const r = a % m; return r < BN0 ? r + m : r; }

function invMod_(a, m) {
  let [r0, r1] = [modP_(a, m), m];
  let [s0, s1] = [BN1, BN0];
  while (r1) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return modP_(s0, m);
}

/** จุดบนเส้นโค้งแบบ Jacobian [X, Y, Z] — Z = 0 คือจุดอนันต์ */
function ecDouble_(P) {
  const p = P256.p;
  const [X, Y, Z] = P;
  if (!Y || !Z) return [BN0, BN1, BN0];
  const delta = Z * Z % p, gamma = Y * Y % p, beta = X * gamma % p;
  const alpha = BN3 * modP_(X - delta, p) * (X + delta) % p;
  const X3 = modP_(alpha * alpha - BN8 * beta, p);
  const Z3 = modP_((Y + Z) * (Y + Z) - gamma - delta, p);
  const Y3 = modP_(alpha * (BN4 * beta - X3) - BN8 * gamma * gamma, p);
  return [X3, Y3, Z3];
}

function ecAdd_(P, Q) {
  const p = P256.p;
  if (!P[2]) return Q;
  if (!Q[2]) return P;
  const Z1Z1 = P[2] * P[2] % p, Z2Z2 = Q[2] * Q[2] % p;
  const U1 = P[0] * Z2Z2 % p, U2 = Q[0] * Z1Z1 % p;
  const S1 = P[1] * Q[2] % p * Z2Z2 % p, S2 = Q[1] * P[2] % p * Z1Z1 % p;
  if (U1 === U2) return S1 === S2 ? ecDouble_(P) : [BN0, BN1, BN0];
  const H = modP_(U2 - U1, p), R = modP_(S2 - S1, p);
  const HH = H * H % p, HHH = HH * H % p;
  const X3 = modP_(R * R - HHH - BN2 * U1 * HH, p);
  const Y3 = modP_(R * (U1 * HH - X3) - S1 * HHH, p);
  return [X3, Y3, H * P[2] % p * Q[2] % p];
}

/** k·G → จุดแบบ affine { x, y } */
function ecMulG_(k) {
  let R = [BN0, BN1, BN0];
  const G = [P256.gx, P256.gy, BN1];
  for (let i = BigInt(k.toString(2).length) - BN1; i >= BN0; i--) {
    R = ecDouble_(R);
    if ((k >> i) & BN1) R = ecAdd_(R, G);
  }
  const zi = invMod_(R[2], P256.p);
  const zi2 = zi * zi % P256.p;
  return { x: R[0] * zi2 % P256.p, y: R[1] * zi2 % P256.p * zi % P256.p };
}

function bytesToBig_(bytes) {
  let x = BN0;
  for (let i = 0; i < bytes.length; i++) x = (x << BN8) | BigInt(bytes[i] & 255);
  return x;
}

/** BigInt → byte[] (ค่า -128..127 ตามแบบ Apps Script) ยาว len ไบต์ */
function bigToBytes_(x, len) {
  const out = new Array(len);
  for (let i = len - 1; i >= 0; i--) { const v = Number(x & BN255); out[i] = v > 127 ? v - 256 : v; x >>= BN8; }
  return out;
}

function b64url_(bytes) { return Utilities.base64EncodeWebSafe(bytes).replace(/=+$/, ''); }
function b64urlText_(s) { return b64url_(Utilities.newBlob(s).getBytes()); }

/** ตัวเลขสุ่ม 1..n-1 จาก UUID หลายชุด (ใช้สร้างกุญแจครั้งเดียว) */
function randomScalar_() {
  const seed = [0, 1, 2, 3].map(() => Utilities.getUuid()).join('|') + '|' + Date.now() + '|' + Math.random();
  return bytesToBig_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_512, seed)) % (P256.n - BN1) + BN1;
}

/** กุญแจ VAPID ของระบบ — สร้างครั้งแรกที่มีคนเปิดการแจ้งเตือน แล้วใช้ตลอด */
function pushKeys_() {
  const props = PropertiesService.getScriptProperties();
  let k = null;
  try { k = JSON.parse(props.getProperty(PUSH_PROP) || 'null'); } catch (err) { k = null; }
  if (k && k.d && k.pub) return k;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    try { k = JSON.parse(props.getProperty(PUSH_PROP) || 'null'); } catch (err) { k = null; }
    if (k && k.d && k.pub) return k;
    const d = randomScalar_();
    const Q = ecMulG_(d);
    k = { d: d.toString(16), pub: b64url_([4].concat(bigToBytes_(Q.x, 32), bigToBytes_(Q.y, 32))) };
    props.setProperty(PUSH_PROP, JSON.stringify(k));
    return k;
  } finally {
    lock.releaseLock();
  }
}

/** ลายเซ็น ES256 (r‖s 64 ไบต์) — k มาจาก HMAC ของกุญแจลับกับข้อความ + UUID จึงไม่ซ้ำกัน */
function es256Sign_(input, dHex) {
  const n = P256.n;
  const d = BigInt('0x' + dHex);
  const z = bytesToBig_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, input, Utilities.Charset.UTF_8));
  const dBytes = bigToBytes_(d, 32);
  for (let i = 0; i < 8; i++) {
    const kSeed = Utilities.newBlob(input + '|' + Utilities.getUuid() + '|' + i).getBytes();
    const k = bytesToBig_(Utilities.computeHmacSha256Signature(kSeed, dBytes)) % (n - BN1) + BN1;
    const r = ecMulG_(k).x % n;
    if (!r) continue;
    const s = invMod_(k, n) * ((z + r * d) % n) % n;
    if (!s) continue;
    return bigToBytes_(r, 32).concat(bigToBytes_(s, 32));
  }
  throw new Error('สร้างลายเซ็นไม่สำเร็จ');
}

/** หัว Authorization ของ VAPID ต่อบริการ push (เก็บไว้ใช้ซ้ำ 11 ชั่วโมง) */
function vapidAuth_(endpoint, keys) {
  const aud = endpoint.replace(/^(https:\/\/[^/]+).*$/, '$1');
  const cache = CacheService.getScriptCache();
  const key = 'vapid_' + aud;
  const hit = cache.get(key);
  if (hit) return hit;
  const head = b64urlText_(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64urlText_(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: appUrl_() }));
  const jwt = head + '.' + body + '.' + b64url_(es256Sign_(head + '.' + body, keys.d));
  const auth = 'vapid t=' + jwt + ', k=' + keys.pub;
  cache.put(key, auth, 11 * 3600);
  return auth;
}

function pushSheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(PUSH_SHEET);
  if (!sh) {
    sh = ss.insertSheet(PUSH_SHEET);
    sh.getRange(1, 1, 1, PUSH_HEADERS.length).setValues([PUSH_HEADERS]).setFontWeight('bold');
    sh.getRange(1, 1, sh.getMaxRows(), PUSH_HEADERS.length).setNumberFormat('@');
    sh.setFrozenRows(1);
  }
  return sh;
}

function readPushSubs_(sh) {
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, PUSH_HEADERS.length).getValues()
    .map((r, i) => ({ row: i + 2, username: String(r[0]), endpoint: String(r[1]), device: String(r[2]) }))
    .filter(s => s.endpoint);
}

function checkEndpoint_(endpoint) {
  const e = String(endpoint || '').trim();
  if (!PUSH_ENDPOINT_RE.test(e) || e.length > 1000) throw new Error('ที่อยู่สำหรับแจ้งเตือนไม่ถูกต้อง');
  return e;
}

function pushMsgKey_(endpoint) {
  return 'pushmsg_' + b64url_(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, endpoint)).slice(0, 43);
}

/** ตัวเลขบนไอคอน: ผู้ดูแลระบบ = รออนุมัติทั้งหมด · ผู้ใช้งาน = ของตัวเองที่รออนุมัติ */
function pendingBadges_() {
  const pending = readBookings_(bookingsSheet_(false)).filter(b => b.status === 'pending');
  const mine = {};
  pending.forEach(b => { mine[b.requestedBy] = (mine[b.requestedBy] || 0) + 1; });
  return { all: pending.length, mine };
}

function badgeFor_(user, counts) {
  return user && user.role === 'admin' ? counts.all : (counts.mine[user && user.username] || 0);
}

/** หน้าเว็บ: กุญแจสาธารณะสำหรับสมัครรับแจ้งเตือน */
function getPushConfig(token) {
  const user = requireUser_(token);
  return { publicKey: pushKeys_().pub, badge: badgeFor_(user, pendingBadges_()) };
}

/** เครื่องนี้รับแจ้งเตือนของผู้ใช้ที่เข้าสู่ระบบอยู่ (เครื่องเดียวรับได้ทีละบัญชี) */
function savePushSub(token, endpoint, device) {
  const user = requireUser_(token);
  const e = checkEndpoint_(endpoint);
  const dev = text_(device).slice(0, 80);
  withLock_(() => {
    const sh = pushSheet_();
    const hit = readPushSubs_(sh).find(s => s.endpoint === e);
    const now = nowText_();
    if (hit) sh.getRange(hit.row, 1, 1, PUSH_HEADERS.length).setValues([[user.username, e, dev, sh.getRange(hit.row, 4).getValue() || now, now]]);
    else sh.appendRow([user.username, e, dev, now, now]);
  });
  return { ok: true, badge: badgeFor_(user, pendingBadges_()) };
}

/** ออกจากระบบ / ปิดการแจ้งเตือน — เครื่องนี้ไม่รับแจ้งเตือนอีก */
function removePushSub(token, endpoint) {
  const e = String(endpoint || '').trim();
  let user = null;
  try { user = requireUser_(token); } catch (err) { user = null; } // ออกจากระบบหลังหมดเวลาก็ลบได้ (ต้องรู้ที่อยู่ของเครื่อง)
  withLock_(() => {
    const sh = pushSheet_();
    readPushSubs_(sh).filter(s => s.endpoint === e).reverse().forEach(s => sh.deleteRow(s.row));
  });
  if (user) audit_(user.username, 'push_unsubscribe', PUSH_SHEET, '', {});
  return { ok: true };
}

/**
 * service worker ถามข้อความของแจ้งเตือนล่าสุด (ไม่ต้องเข้าสู่ระบบ — ที่อยู่ของเครื่องเดาไม่ได้)
 * ไม่มีข้อความค้าง → ตอบตัวเลขปัจจุบันของเจ้าของเครื่อง
 */
function pushInbox(endpoint) {
  const e = String(endpoint || '').trim();
  if (!PUSH_ENDPOINT_RE.test(e)) return null;
  const cache = CacheService.getScriptCache();
  const hit = cache.get(pushMsgKey_(e));
  if (hit) { cache.remove(pushMsgKey_(e)); return JSON.parse(hit); }
  const sub = readPushSubs_(pushSheet_()).find(s => s.endpoint === e);
  if (!sub) return null;
  const user = readUsers_(usersSheet_()).find(u => u.username === sub.username);
  const badge = badgeFor_(user, pendingBadges_());
  return { title: 'Protection Fee', body: badge ? 'มีการจองรออนุมัติ ' + badge + ' รายการ' : 'ไม่มีการจองค้างอนุมัติ', badge, url: '/', tag: 'pf-badge' };
}

const PUSH_TEXT = {
  pending: b => ({ title: 'จองรถคุ้มครองใหม่ — รออนุมัติ', body: 'โดย ' + (b.requestedByName || b.requestedBy) }),
  resubmit: b => ({ title: 'ส่งขออนุมัติใหม่', body: 'แก้ไขโดย ' + (b.requestedByName || b.requestedBy) }),
  addition: b => ({ title: 'แก้ไข / แทรกจุดที่ไป — รออนุมัติอีกครั้ง', body: 'โดย ' + (b.changedByName || b.requestedByName || b.requestedBy) + ' · เพิ่ม ' + placeLines_(b.addedPlaces).length + ' จุด' + (placeLines_(b.removedPlaces).length ? ' · เอาออก ' + placeLines_(b.removedPlaces).length + ' จุด' : '') }),
  editLimit: b => ({ title: 'ขออนุญาตแก้ไขการจองเพิ่ม', body: (b.changedByName || '') + ' แก้ไขครบ ' + EDIT_LIMIT_PER_DAY + ' ครั้งวันนี้แล้ว — เปิดการจองเพื่ออนุญาต' }),
  dateMove: b => ({ title: 'ขอย้ายวันที่ — รออนุมัติอีกครั้ง', body: 'โดย ' + (b.changedByName || b.requestedByName || b.requestedBy) + ' · ' + moveText_(b) }),
  cancelled: b => ({ title: 'ยกเลิกการจองรถคุ้มครอง', body: 'โดย ' + (b.cancelledByName || b.cancelledBy || '') + (b.cancelReason ? ' · ' + b.cancelReason : '') }),
  approved: b => ({ title: 'อนุมัติการจองแล้ว ✓', body: b.reviewNote ? 'หมายเหตุ: ' + b.reviewNote : '' }),
  rejected: b => ({ title: 'ไม่อนุมัติการจอง', body: b.reviewNote ? 'เหตุผล: ' + b.reviewNote : 'แก้ไขแล้วส่งขออนุมัติใหม่ได้ในระบบ' }),
  changeRejected: b => ({ title: 'ไม่อนุมัติการแก้ไขการจอง', body: (b.reviewNote ? 'เหตุผล: ' + b.reviewNote + ' · ' : '') + 'การจองกลับเป็นรายการเดิมที่อนุมัติแล้ว' }),
  aiApproved: b => ({ title: 'AI อนุมัติการจองอัตโนมัติ ✓', body: 'โดย ' + (b.requestedByName || b.requestedBy) + ' · บันทึกลงตาราง ' + b.provider + ' แล้ว' }),
};

/** ส่งแจ้งเตือนถึงผู้ใช้ตามรายชื่อ — ไม่โยนข้อผิดพลาดออกไป คืน { sent, failed, removed } */
function sendPush_(kind, b, usernames, by) {
  const res = { sent: 0, failed: 0, removed: 0 };
  try {
    const want = {};
    usernames.forEach(u => { want[u] = true; });
    const sh = pushSheet_();
    const subs = readPushSubs_(sh).filter(s => want[s.username] && PUSH_ENDPOINT_RE.test(s.endpoint));
    if (!subs.length) return res;
    const users = {};
    readUsers_(usersSheet_()).forEach(u => { users[u.username] = u; });
    b = withRegisteredNames_(b, users);
    const counts = pendingBadges_();
    const keys = pushKeys_();
    const t = PUSH_TEXT[kind](b);
    const job = b.jobType || b.title || '';
    const time = String(b.time || '').trim();
    const what = [job, bookingDateShort_(b.date) + (time ? ' ' + time + (/น\.?$/.test(time) ? '' : ' น.') : ''), b.provider].filter(Boolean).join(' · ');
    const url = b.status === 'cancelled' ? '/?cancelled=' + encodeURIComponent(b.id) : '/?booking=' + encodeURIComponent(b.id) + '&d=' + encodeURIComponent(b.date);
    const cache = CacheService.getScriptCache();
    const reqs = subs.map(s => {
      const badge = badgeFor_(users[s.username], counts);
      const body = [what, t.body, badge ? 'รออนุมัติ ' + badge + ' รายการ' : ''].filter(Boolean).join('\n');
      cache.put(pushMsgKey_(s.endpoint), JSON.stringify({ title: t.title, body, badge, url, tag: 'pf-' + b.id }), PUSH_MSG_SECONDS);
      return {
        url: s.endpoint, method: 'post', payload: '', muteHttpExceptions: true,
        headers: { Authorization: vapidAuth_(s.endpoint, keys), TTL: '86400', Urgency: 'high', Topic: 'pf' + String(b.id).replace(/[^A-Za-z0-9]/g, '').slice(0, 30) },
      };
    });
    const gone = [];
    UrlFetchApp.fetchAll(reqs).forEach((r, i) => {
      const code = r.getResponseCode();
      if (code >= 200 && code < 300) res.sent++;
      else { res.failed++; if (code === 404 || code === 410 || code === 403) gone.push(subs[i]); }
    });
    // เครื่องที่ยกเลิกการแจ้งเตือนไปแล้ว (หรือกุญแจไม่ตรง) → ลบออก
    if (gone.length) {
      withLock_(() => {
        const ends = {};
        gone.forEach(s => { ends[s.endpoint] = true; });
        readPushSubs_(sh).filter(s => ends[s.endpoint]).reverse().forEach(s => sh.deleteRow(s.row));
      });
      res.removed = gone.length;
    }
  } catch (err) {
    res.error = String((err && err.message) || err).slice(0, 300);
  }
  try {
    if (res.sent || res.failed || res.error) audit_(by || 'system', 'push_' + kind, PUSH_SHEET, '', Object.assign({ id: b.id }, res));
  } catch (err) {
    console.error('push audit failed', err);
  }
  return res;
}

/** รันครั้งเดียวจากตัวแก้ไข: สร้างกุญแจ VAPID และทดสอบลายเซ็น (ไม่ส่งแจ้งเตือน) */
function setupPush() {
  const t0 = Date.now();
  const keys = pushKeys_();
  const auth = vapidAuth_('https://web.push.apple.com/selftest', keys);
  CacheService.getScriptCache().remove('vapid_https://web.push.apple.com');
  console.log('กุญแจสาธารณะ ' + keys.pub.length + ' ตัวอักษร · ลายเซ็น ' + auth.length + ' ตัวอักษร · ' + (Date.now() - t0) + ' ms · ' +
    'เครื่องที่เปิดแจ้งเตือน ' + readPushSubs_(pushSheet_()).length + ' เครื่อง');
}

function pushAdmins_(kind, b, by) {
  const s = notifySettings_();
  if (!(kind === 'cancelled' ? s.onCancel : s.onBooking)) return null;
  let admins = [];
  try { admins = readUsers_(usersSheet_()).filter(u => u.role === 'admin' && u.status === 'active').map(u => u.username); } catch (err) { admins = []; }
  return sendPush_(kind, b, admins.filter(u => u !== by), by);
}

function pushBooker_(kind, b, by) {
  const s = notifySettings_();
  if (!(kind === 'approved' ? s.userOnApprove : s.userOnReject)) return null;
  return sendPush_(kind, b, [b.requestedBy], by);
}

/* ------------------------------------------------------------------ */
/* File Accrue ค่ารถคุ้มครองรายเดือน (EXAT / BEM) + ส่งอีเมลวันที่ 19, 21, 25, 27, 30, 31 — เฉพาะผู้ดูแลระบบ */
/* ------------------------------------------------------------------ */

const ACCRUE_PROP = 'ACCRUE_SETTINGS';
const ACCRUE_DEFAULTS = {
  to: 'teraporn.ru@planbmedia.co.th', cc: '',
  greeting: 'น้องหม่อง', ccLabel: 'ผู้เกี่ยวข้อง', signOff: 'ขอบคุณครับ',
  checker: 'นายณัฐวุฒิ อู่ยายโสม', timeIn: '22', timeOut: '4',
  autoSend: true, sendDays: '19, 21, 25, 27, 30, 31', sendHour: 9,
  lateWatch: true, // วันที่ 22–30: ตรวจทุกชั่วโมง มีอัปเดตส่งฉบับแก้ไขทันที
  clearAuto: true, clearDay: 20, // File Clear ของเดือนก่อนหน้า — ส่งวันที่ 20 ของเดือนถัดไป
};
const ACCRUE_JOB = 'accrueMonthlyJob';
const ACCRUE_LATE_JOB = 'accrueLateJob';
const ACCRUE_EXACT_JOB = 'accrueExactJob'; // ตัวตั้งเวลาครั้งเดียว ตรงเวลาส่งของวันส่งถัดไป (เช่น 09:00 น.)
const ACCRUE_MAX_TRIES = 4; // รอบอัตโนมัติของวันส่ง ลองได้สูงสุดกี่ครั้งต่อวัน
const ACCRUE_LEASE_MS = 31 * 60 * 1000; // Apps Script หยุดการทำงานที่ 30 นาที — เกินนี้ถือว่ารอบก่อนหน้าจบแล้ว
const ACCRUE_LATE_FROM = 22;
const ACCRUE_LATE_TO = 30;
const ACCRUE_LOG_SHEET = 'ประวัติส่ง File Accrue';
const ACCRUE_LOG_HEADERS = ['วันที่ส่ง', 'เดือน', 'ส่งโดย', 'ถึง', 'สำเนา', 'EXAT (บาท)', 'BEM (บาท)', 'ไฟล์', 'สถานะ'];
const ACCRUE_FOLDER_NAME = 'Protection Fee – File Accrue';
const TH_MONTHS_FULL = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน', 'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];
const ACCRUE_FONT = 'Cordia New';

function accrueSettings_() {
  const props = PropertiesService.getScriptProperties();
  let saved = {};
  try { saved = JSON.parse(props.getProperty(ACCRUE_PROP) || '{}'); } catch (err) { saved = {}; }
  // เพิ่มวันที่ 19 ให้ค่าที่บันทึกไว้เดิมครั้งเดียว (ผู้ดูแลลบออกเองได้ภายหลัง — ไม่เติมกลับ)
  if (saved.sendDays && !props.getProperty('ACCRUE_DAY19_ADDED')) {
    const days = accrueDays_(saved);
    if (!days.some(x => Number(x) === 19)) {
      saved.sendDays = accrueDays_({ sendDays: days.concat(19).join(',') }).join(', ');
      props.setProperty(ACCRUE_PROP, JSON.stringify(saved));
    }
    props.setProperty('ACCRUE_DAY19_ADDED', nowText_());
  }
  // File Clear ย้ายจากวันที่ 25 มาเป็นวันที่ 20 ของเดือนถัดไป — เปลี่ยนค่าที่บันทึกไว้เดิมครั้งเดียว (ผู้ดูแลเปลี่ยนเองได้ภายหลัง)
  if (saved.clearDay !== undefined && !props.getProperty('CLEAR_DAY20_SET')) {
    saved.clearDay = 20;
    props.setProperty(ACCRUE_PROP, JSON.stringify(saved));
    props.setProperty('CLEAR_DAY20_SET', nowText_());
  }
  return Object.assign({}, ACCRUE_DEFAULTS, saved);
}

function emailList_(s) {
  return uniq_(String(s || '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean));
}

function checkEmails_(list, label) {
  list.forEach(e => { if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error(label + ': รูปแบบอีเมลไม่ถูกต้อง — ' + e); });
  return list;
}

/** "กันยายน 69" */
function accrueMonthShort_(y, m) { return TH_MONTHS_FULL[m - 1] + ' ' + String((y + 543) % 100).padStart(2, '0'); }

/** "1 ก.ค. 69" — ตามรูปแบบในไฟล์ตัวอย่าง */
function accrueDateText_(iso) {
  const p = String(iso || '').split('-').map(Number);
  return p.length === 3 ? p[2] + ' ' + THAI_MONTHS[p[1] - 1] + ' ' + String((p[0] + 543) % 100).padStart(2, '0') : String(iso || '');
}

function hourOf_(time, fallback) {
  const m = /(\d{1,2})\s*[.:]?\s*(\d{2})?/.exec(String(time || ''));
  return m ? String(Number(m[1])) : fallback;
}

/**
 * รายการ Accrue ทั้งปี: EXAT = แถวละ 1 จุด ราคาเต็มตามอัตรา (ไม่หักค่าอาหาร — เป็นทดรองจ่ายแยก)
 * BEM = แถวละ 1 คืน (รถ 1 คัน) เฉพาะคืนที่คิดค่ารถ — หลายจุดในคืนเดียวรวมเป็นแถวเดียว
 * นับตามคอลัมน์ "เดือน" ในชีท (เดือนที่ลงบัญชี)
 */
function accrueYear_(y) {
  const rates = readRates_();
  const s = accrueSettings_();
  const timeOf = {};
  readBookings_(bookingsSheet_(false)).forEach(b => {
    const mm = /^(EXAT|BEM)\s*ลำดับ\s*(.+)$/.exec(String(b.loggedRows || '').trim());
    if (mm && b.status !== 'cancelled') mm[2].split(/[,\s]+/).filter(Boolean).forEach(n => { timeOf[mm[1] + ':' + n] = b.time; });
  });
  const months = [];
  for (let m = 1; m <= 12; m++) months.push({ m, exat: [], bem: [] });

  ['exat', 'bem'].forEach(key => {
    const P = key.toUpperCase();
    const rows = logRows_(key).rows;
    const costs = computeCosts_(rates, P, rows);
    let night = null;
    rows.forEach((r, i) => {
      const c = costs[i];
      if (!r.has || !r.ym || r.ym.y !== y) { if (c && c.night) night = null; return; }
      const bucket = months[r.ym.m - 1];
      if (key === 'exat') {
        const price = c.cost === '' ? 0 : (Number(c.cost) || 0) + (Number(c.food) || 0);
        bucket.exat.push({
          no: r.no, iso: r.iso, project: r.project, expressway: r.expressway, jobType: r.jobType, place: r.place,
          worker: r.worker, qty: 1, price, amount: price, noRate: c.note === 'no-rate',
          food: c.cost === '' ? 0 : Number(c.food) || 0, // ค่าอาหาร (จุดแรกของคืน) — ใช้ใน File Clear
        });
        return;
      }
      if (c.note === 'free' || c.cost === '') { if (c.night || c.note === 'free') night = null; return; }
      if (c.night || !night || night.iso !== r.iso || night.m !== r.ym.m) {
        night = { m: r.ym.m, iso: r.iso, no: r.no, jobs: [], places: [], amount: 0,
          timeIn: hourOf_(timeOf['BEM:' + r.no], s.timeIn), timeOut: s.timeOut };
        bucket.bem.push(night);
      }
      night.jobs.push(r.jobType);
      night.places.push(r.place);
      night.amount += Number(c.cost) || 0;
    });
  });

  months.forEach(b => {
    b.exat.sort((a, c) => a.iso.localeCompare(c.iso));
    b.bem = b.bem.filter(n => n.amount > 0).sort((a, c) => a.iso.localeCompare(c.iso));
    b.exatTotal = b.exat.reduce((t, x) => t + x.amount, 0);
    b.bemTotal = b.bem.reduce((t, x) => t + x.amount, 0);
  });
  return months;
}

function accrueFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('ACCRUE_FOLDER_ID');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (err) { /* สร้างใหม่ */ }
  }
  let parent = null;
  try {
    const parents = DriveApp.getFileById(spreadsheet_().getId()).getParents();
    if (parents.hasNext()) parent = parents.next();
  } catch (err) { /* ใช้ My Drive */ }
  const folder = parent ? parent.createFolder(ACCRUE_FOLDER_NAME) : DriveApp.createFolder(ACCRUE_FOLDER_NAME);
  props.setProperty('ACCRUE_FOLDER_ID', folder.getId());
  return folder;
}

function accrueFileName_(key, y, m, total) {
  const mon = TH_MONTHS_FULL[m - 1] + String((y + 543) % 100).padStart(2, '0');
  return (key === 'exat' ? 'ค่ารถคุ้มครองEXAT' : 'ค่ารถคุ้มครอง BEM') + ' (' + mon + ') = ' + Number(total).toLocaleString('en-US') + ' บาท';
}

/** สร้าง Google Sheet ตามรูปแบบไฟล์ตัวอย่าง (เก็บไว้ในโฟลเดอร์ File Accrue) แล้วส่งออกเป็น .xlsx */
function buildAccrueFile_(key, y, m, bucket) {
  const s = accrueSettings_();
  const total = key === 'exat' ? bucket.exatTotal : bucket.bemTotal;
  const name = accrueFileName_(key, y, m, total);
  const ss = SpreadsheetApp.create(name);
  try { ss.setSpreadsheetLocale('th_TH'); ss.setSpreadsheetTimeZone(CONFIG.TIMEZONE); } catch (err) { /* ใช้ค่าเริ่มต้น */ }
  const sh = ss.getSheets()[0];
  if (key === 'exat') layoutExatAccrue_(sh, y, m, bucket.exat, s);
  else layoutBemAccrue_(sh, y, m, bucket.bem);
  SpreadsheetApp.flush();
  const blob = archiveAndExport_(ss, 'ACCRUE_FILE_' + key + '_' + y + '_' + m, name);
  return { key, name: name + '.xlsx', total, count: (key === 'exat' ? bucket.exat : bucket.bem).length, url: ss.getUrl(), blob };
}

/** เก็บไฟล์ไว้ในโฟลเดอร์ File Accrue (แทนไฟล์เดิมของเดือนเดียวกัน) แล้วส่งออกเป็น .xlsx */
function archiveAndExport_(ss, prop, name) {
  const props = PropertiesService.getScriptProperties();
  const old = props.getProperty(prop);
  const file = DriveApp.getFileById(ss.getId());
  try { file.moveTo(accrueFolder_()); } catch (err) { /* อยู่ใน My Drive */ }
  if (old && old !== ss.getId()) { try { DriveApp.getFileById(old).setTrashed(true); } catch (err) { /* ลบไปแล้ว */ } }
  props.setProperty(prop, ss.getId());
  const res = UrlFetchApp.fetch('https://docs.google.com/spreadsheets/d/' + ss.getId() + '/export?format=xlsx', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) throw new Error('ส่งออกไฟล์ Excel ไม่สำเร็จ (HTTP ' + res.getResponseCode() + ')');
  return res.getBlob().setName(name + '.xlsx');
}

function styleBlock_(range, opts) {
  range.setFontFamily(ACCRUE_FONT).setFontSize(opts.size || 16).setVerticalAlignment('middle');
  if (opts.bold) range.setFontWeight('bold');
  if (opts.align) range.setHorizontalAlignment(opts.align);
  if (opts.wrap) range.setWrap(true);
  if (opts.bg) range.setBackground(opts.bg);
  if (opts.border) range.setBorder(true, true, true, true, true, true, '#000000', SpreadsheetApp.BorderStyle.SOLID);
  return range;
}

function layoutExatAccrue_(sh, y, m, items, s) {
  sh.setName('All');
  const W = 12;
  const n = items.length;
  sh.getRange(1, 3, 1, W - 2).merge().setValue('รายการค่ารถคุ้มครองการทางพิเศษแห่งประเทศไทย ประจำเดือน : ' + TH_MONTHS_FULL[m - 1] + ' ' + (y + 543));
  styleBlock_(sh.getRange(1, 1, 1, W), { size: 20, bold: true, align: 'center' });
  sh.setRowHeight(1, 52);
  const head = ['ลำดับ', 'วันที่', 'โครงการ', 'รถคุ้มครอง', 'พื้นที่', 'ประเภทป้าย', 'ประเภทงาน', 'สถานที่', 'จำนวน\n(จุด)', 'ราคา / จุด', 'จำนวน\n(บาท)', 'ผู้ควบคุมงาน'];
  sh.getRange(3, 1, 1, W).setValues([head]);
  styleBlock_(sh.getRange(3, 1, 1, W), { bold: true, align: 'center', wrap: true, bg: '#FCE4D6', border: true });
  sh.setRowHeight(3, 48);
  if (n) {
    const values = items.map((x, i) => [i + 1, accrueDateText_(x.iso), x.project, 'EXAT', x.expressway, x.project, x.jobType, x.place, x.qty, x.price, '', x.worker]);
    sh.getRange(4, 1, n, W).setValues(values);
    sh.getRange(4, 11, n, 1).setFormulas(items.map((x, i) => ['=I' + (4 + i) + '*J' + (4 + i)]));
    styleBlock_(sh.getRange(4, 1, n, W), { align: 'center', border: true });
    styleBlock_(sh.getRange(4, 7, n, 2), { align: 'left', wrap: true });
    sh.getRange(4, 10, n, 2).setNumberFormat('#,##0');
  }
  const tr = 4 + n;
  sh.getRange(tr, 8).setValue('รวมเป็นเงินทั้งสิ้น');
  sh.getRange(tr, 11).setFormula(n ? '=SUM(K4:K' + (tr - 1) + ')' : '=0').setNumberFormat('#,##0');
  styleBlock_(sh.getRange(tr, 8, 1, 5), { bold: true, align: 'center' });
  sh.getRange(tr, 11).setBorder(null, null, true, null, null, null, '#000000', SpreadsheetApp.BorderStyle.DOUBLE);
  const sign = [
    ['ค่าใช้จ่ายดังกล่าวได้มีการตรวจสอบเรียบร้อยสามารถทำการเบิกจ่ายได้'],
    ['___________________________________\n(' + s.checker + ')'],
    ['ผู้ตรวจสอบ'],
  ];
  sign.forEach((v, i) => sh.getRange(tr + 2 + i, 8, 1, 5).merge().setValue(v[0]));
  styleBlock_(sh.getRange(tr + 2, 8, 3, 5), { align: 'center', wrap: true });
  sh.setRowHeight(tr + 3, 110);
  [62, 110, 150, 95, 105, 150, 430, 380, 80, 95, 105, 150].forEach((w, i) => sh.setColumnWidth(i + 1, w));
  sh.setFrozenRows(3);
}

function layoutBemAccrue_(sh, y, m, nights) {
  sh.setName('BEM');
  const W = 7;
  const n = nights.length;
  sh.getRange(1, 1, 1, W).merge().setValue('ตารางสรุปการใช้บริการรถคุ้มครอง บริษัท ทางด่วนและรถไฟฟ้ากรุงเทพ จำกัด(มหาชน)');
  sh.getRange(2, 1, 1, W).merge().setValue('รายละเอียดการใช้รถคุ้มครอง เดือน ' + accrueMonthShort_(y, m));
  sh.getRange(3, 1, 1, W).merge().setValue('รายละเอียดการใช้รถคุ้มครอง');
  styleBlock_(sh.getRange(1, 1, 2, W), { size: 18, bold: true, align: 'center' });
  styleBlock_(sh.getRange(3, 1, 1, W), { bold: true, align: 'center', bg: '#DDEBF7', border: true });
  sh.getRange(4, 1, 2, W).setValues([
    ['ที่', 'วันที่', 'เวลาทำงาน', '', 'รายละเอียดงาน', 'สถานที่', 'ค่าบริการ(บาท)'],
    ['', '', 'เข้า', 'ออก', '', '', ''],
  ]);
  [[4, 1, 2, 1], [4, 2, 2, 1], [4, 3, 1, 2], [4, 5, 2, 1], [4, 6, 2, 1], [4, 7, 2, 1]].forEach(a => sh.getRange(a[0], a[1], a[2], a[3]).merge());
  styleBlock_(sh.getRange(4, 1, 2, W), { bold: true, align: 'center', bg: '#DDEBF7', border: true });
  if (n) {
    const num = v => (/^\d+$/.test(String(v)) ? Number(v) : v);
    sh.getRange(6, 1, n, W).setValues(nights.map((x, i) => [i + 1, accrueDateText_(x.iso), num(x.timeIn), num(x.timeOut), x.jobs.join('\n'), x.places.join('\n'), x.amount]));
    styleBlock_(sh.getRange(6, 1, n, W), { align: 'center', border: true });
    styleBlock_(sh.getRange(6, 5, n, 2), { align: 'left', wrap: true });
    sh.getRange(6, 7, n, 1).setNumberFormat('#,##0.00');
  }
  const tr = 6 + n;
  sh.getRange(tr, 1, 1, 6).merge().setValue('รวมทั้งสิ้น');
  sh.getRange(tr, 7).setFormula(n ? '=SUM(G6:G' + (tr - 1) + ')' : '=0').setNumberFormat('#,##0.00');
  styleBlock_(sh.getRange(tr, 1, 1, W), { bold: true, align: 'center', border: true, bg: '#FFF2CC' });
  [50, 95, 70, 60, 300, 440, 120].forEach((w, i) => sh.setColumnWidth(i + 1, w));
}

function accrueLogSheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(ACCRUE_LOG_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ACCRUE_LOG_SHEET);
    sh.getRange(1, 1, 1, ACCRUE_LOG_HEADERS.length).setValues([ACCRUE_LOG_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function logAccrue_(row) {
  const sh = accrueLogSheet_();
  const r = Math.max(sh.getLastRow(), 1) + 1;
  const range = sh.getRange(r, 1, 1, ACCRUE_LOG_HEADERS.length);
  range.setNumberFormat('@');
  range.setValues([row.map(longText_)]);
}

/** ส่ง File Accrue ของเดือนนี้สำเร็จไปแล้วกี่ครั้ง (นับจากแท็บประวัติการส่ง — ไม่นับ File Clear / ส่งไม่สำเร็จ / ระงับการส่ง) */
function accrueSendCount_(y, m) {
  const sh = spreadsheet_().getSheetByName(ACCRUE_LOG_SHEET);
  if (!sh || sh.getLastRow() < 2) return 0;
  const label = accrueMonthShort_(y, m);
  return sh.getRange(2, 1, sh.getLastRow() - 1, ACCRUE_LOG_HEADERS.length).getDisplayValues()
    .filter(r => String(r[1]).trim() === label && /^ส่งแล้ว/.test(String(r[8]).trim())).length;
}

/** ครั้งที่ของการส่งถัดไปในรอบเดือนนั้น (ฉบับแรก = 1) */
function accrueNextNo_(y, m) {
  const sent = !!PropertiesService.getScriptProperties().getProperty('ACCRUE_SENT_' + y + '_' + m);
  return Math.max(accrueSendCount_(y, m) + 1, sent ? 2 : 1);
}

/** อีเมลแจ้ง — ครั้งแรกของเดือนตามรูปแบบเดิม · ส่งซ้ำเพราะข้อมูลเปลี่ยน = "RE: … (ส่งเพิ่มเติม ครั้งที่ N)" */
function accrueEmail_(y, m, s, revised, no) {
  const label = accrueMonthShort_(y, m);
  const base = 'นำส่ง File Accrue ค่ารถคุ้มครอง เดือน' + label;
  const nth = revised && no > 1 ? ' ครั้งที่ ' + no : '';
  const subject = revised ? 'RE: ' + base + ' (ส่งเพิ่มเติม' + nth + ')' : base;
  const lines = [['เรียน', s.greeting], ['สำเนา', s.ccLabel]];
  if (revised) {
    lines.push(['เรื่อง', 'นำส่ง File Accrue ส่งเพิ่มเติม' + nth + ' ค่ารถคุ้มครอง เดือน' + label],
      ['', 'มีการอัปเดตข้อมูลรถคุ้มครอง จึงส่งไฟล์ล่าสุดเพิ่มเติม' + (nth ? ' (เป็นการส่ง' + nth.trim() + ' ของรอบเดือน' + label + ')' : '')],
      ['', base + '  รายละเอียดตามไฟล์แนบ']);
  } else {
    lines.push(['เรื่อง', base + '  รายละเอียดตามไฟล์แนบ']);
  }
  const plain = lines.map(l => l[0] + '\t' + l[1]).join('\n') + '\n\n\t\t' + s.signOff;
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = '<div style="font-family:Tahoma,sans-serif;font-size:14px;line-height:1.9">' +
    '<table style="border-collapse:collapse">' + lines.map(l => '<tr><td style="padding:2px 28px 2px 0;vertical-align:top">' + esc(l[0]) + '</td><td style="padding:2px 0">' + esc(l[1]) + '</td></tr>').join('') + '</table>' +
    '<p style="margin:28px 0 0 120px">' + esc(s.signOff) + '</p></div>';
  return { subject, plain, html };
}

/** ลายนิ้วมือของข้อมูลเดือนนั้น — ถ้าเหมือนครั้งที่ส่งล่าสุด = ไม่มีการอัปเดต ไม่ต้องส่งซ้ำ */
function accrueHash_(bucket) {
  const data = {
    exat: bucket.exat.map(x => [x.iso, x.project, x.expressway, x.jobType, x.place, x.worker, x.qty, x.price]),
    bem: bucket.bem.map(x => [x.iso, x.timeIn, x.timeOut, x.jobs, x.places, x.amount]),
  };
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(data), Utilities.Charset.UTF_8));
}

/** สร้างไฟล์ EXAT / BEM ของเดือนนั้นแล้วส่งอีเมล — คืนผลการส่ง */
function sendAccrue_(y, m, by, bucket) {
  const s = accrueSettings_();
  const to = checkEmails_(emailList_(s.to), 'ถึง');
  const cc = checkEmails_(emailList_(s.cc), 'สำเนา');
  if (!to.length) throw new Error('ยังไม่ได้ตั้งอีเมลผู้รับ (ถึง)');
  bucket = bucket || accrueYear_(y)[m - 1];
  const props = PropertiesService.getScriptProperties();
  const revised = !!props.getProperty('ACCRUE_SENT_' + y + '_' + m);
  const stage = text => { if (by === 'ส่งอัตโนมัติ') accrueStage_(text); };
  const files = [];
  stage('สร้างไฟล์ EXAT');
  if (bucket.exat.length) files.push(buildAccrueFile_('exat', y, m, bucket));
  stage('สร้างไฟล์ BEM');
  if (bucket.bem.length) files.push(buildAccrueFile_('bem', y, m, bucket));
  const when = nowText_();
  const label = accrueMonthShort_(y, m);
  if (!files.length) {
    logAccrue_([when, label, by, to.join(', '), cc.join(', '), '0', '0', '', 'ไม่ได้ส่ง — ไม่มีการใช้รถคุ้มครองในเดือนนี้']);
    return { sent: false, reason: 'ไม่มีการใช้รถคุ้มครองในเดือน ' + label };
  }
  const no = accrueNextNo_(y, m);
  const mail = accrueEmail_(y, m, s, revised, no);
  stage('ตรวจยอดกับชีท');
  // ตรวจก่อนส่ง (โค้ด): อ่านชีทใหม่แล้วเทียบยอด จำนวนรายการ และยอดรวมในไฟล์แนบ — ไม่ตรง = ระงับการส่ง + แจ้งผู้ดูแลระบบ
  const verify = verifySend_('accrue', y, m, {
    facts: accrueFacts_(bucket), email: mail.plain,
    files: files.map(f => ({ label: f.name, url: f.url, row: (f.key === 'exat' ? 4 : 6) + f.count, col: f.key === 'exat' ? 11 : 7, total: f.total })),
  });
  if (!verify.ok) verifyBlocked_(verify, by, [when, label, by, to.join(', '), cc.join(', '), String(bucket.exatTotal), String(bucket.bemTotal), files.map(f => f.name + ' ' + f.url).join('\n')]);
  stage('AI ตรวจ');
  // AI ตรวจเป็นความเห็นที่สอง — ไม่ขวาง ไม่เปลี่ยนยอดหรือไฟล์
  const ai = aiCheck_('accrue', y, m, by, { email: mail.plain + '\nไฟล์แนบ: ' + files.map(f => f.name).join(', '), facts: verify.facts });
  const msg = { to: to.join(','), subject: mail.subject, body: mail.plain, htmlBody: mail.html, attachments: files.map(f => f.blob) };
  if (cc.length) msg.cc = cc.join(',');
  stage('ส่งอีเมล');
  MailApp.sendEmail(msg);
  // จดว่าส่งแล้วทันทีหลังส่ง — ถ้าขั้นถัดไปหยุดกลางคัน รอบที่ลองใหม่จะไม่ส่งซ้ำ
  props.setProperty('ACCRUE_SENT_' + y + '_' + m, when);
  props.setProperty('ACCRUE_HASH_' + y + '_' + m, accrueHash_(bucket));
  aiNotifyAdmins_(ai, 'ส่ง File Accrue ' + (revised ? 'ฉบับแก้ไขเพิ่มเติม ' : '') + 'ถึง ' + to.join(', ') + ' แล้ว เมื่อ ' + when, by, verify);
  logAccrue_([when, label, by, to.join(', '), cc.join(', '), String(bucket.exatTotal), String(bucket.bemTotal), files.map(f => f.name + ' ' + f.url).join('\n'), revised ? 'ส่งแล้ว (ส่งเพิ่มเติม ครั้งที่ ' + no + ')' : 'ส่งแล้ว (ครั้งที่ 1)']);
  return { sent: true, at: when, to, cc, subject: mail.subject, revised, no, files: files.map(f => ({ name: f.name, total: f.total, count: f.count })), ai: aiBrief_(ai) };
}

/** วันที่ที่ตั้งให้ส่ง เช่น "19, 21, 25, 27, 30, 31" → [19, 21, 25, 27, 30, 31] */
function accrueDays_(s) {
  const list = String(s.sendDays || '').split(/[\s,;]+/).map(Number).filter(d => d >= 1 && d <= 31);
  return uniq_(list.length ? list : [21]).sort((a, b) => a - b);
}

/**
 * วันนี้เป็นวันส่งหรือไม่ — เดือนที่ไม่มีวันที่ 30 / 31 (เช่น ก.พ.) วันนั้นเลื่อนมาเป็นวันสุดท้ายของเดือน
 * เพื่อให้ข้อมูลที่อัปเดตช่วงปลายเดือนยังถูกส่ง
 */
function isAccrueDay_(s, y, m, d) {
  const last = new Date(y, m, 0).getDate();
  return accrueDays_(s).some(x => Math.min(x, last) === d);
}

/** วัน เวลาปัจจุบันตามเขตเวลาของระบบ (Asia/Bangkok) */
function accrueNow_(now) {
  now = now || new Date();
  const part = f => Number(Utilities.formatDate(now, CONFIG.TIMEZONE, f));
  return { y: part('yyyy'), m: part('M'), d: part('d'), h: part('H'), iso: Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy-MM-dd') };
}

/** จดขั้นตอนที่รอบอัตโนมัติกำลังทำ — ถ้าหยุดกลางคันจะรู้ว่าค้างที่ขั้นไหน (ดูได้ใน AuditLog: accrue_retry) */
function accrueStage_(text) {
  console.log('File Accrue อัตโนมัติ: ' + text);
  PropertiesService.getScriptProperties().setProperty('ACCRUE_STAGE', nowText_() + ' ' + text);
}

/** มีรอบอัตโนมัติกำลังทำงานอยู่หรือไม่ */
function accrueBusy_() {
  const at = Number(PropertiesService.getScriptProperties().getProperty('ACCRUE_RUNNING') || 0);
  return !!at && Date.now() - at < ACCRUE_LEASE_MS;
}

/**
 * ให้รอบอัตโนมัติทำงานทีละรอบ โดยไม่ถือ script lock ตลอดการส่ง
 * (ถ้าส่งช้าหรือค้าง ผู้ใช้ยังจอง / บันทึกข้อมูลได้ตามปกติ) — คืน false เมื่อมีรอบอื่นทำงานอยู่
 */
function accrueLease_(fn) {
  const props = PropertiesService.getScriptProperties();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) return false;
  try {
    if (accrueBusy_()) return false;
    props.setProperty('ACCRUE_RUNNING', String(Date.now()));
  } finally {
    lock.releaseLock();
  }
  try {
    fn();
    return true;
  } finally {
    props.deleteProperty('ACCRUE_RUNNING');
  }
}

/** ลองครบจำนวนครั้งแล้วยังไม่สำเร็จ → บันทึกประวัติ + แจ้งผู้ดูแลระบบให้กดส่งเอง (ครั้งเดียวต่อวัน) */
function accrueGiveUp_(s, t, stage) {
  const props = PropertiesService.getScriptProperties();
  const key = 'ACCRUE_ALERT_' + t.y + '_' + t.m + '_' + t.d;
  if (props.getProperty(key)) return;
  props.setProperty(key, nowText_());
  const why = 'ส่งอัตโนมัติไม่สำเร็จ ลองครบ ' + ACCRUE_MAX_TRIES + ' ครั้งแล้ว' + (stage ? ' (ค้างล่าสุดที่: ' + stage + ')' : '');
  logAccrue_([nowText_(), accrueMonthShort_(t.y, t.m), 'ส่งอัตโนมัติ', s.to, s.cc, '', '', '', why]);
  audit_('system', 'accrue_give_up', ACCRUE_LOG_SHEET, '', { y: t.y, m: t.m, d: t.d, stage });
  try {
    const to = adminNotifyEmails_();
    if (to.length && MailApp.getRemainingDailyQuota() >= to.length) {
      MailApp.sendEmail({ to: to.join(','), subject: '[ส่งไม่สำเร็จ] File Accrue เดือน ' + accrueMonthShort_(t.y, t.m) + ' รอบวันที่ ' + t.d,
        body: why + '\n\nกรุณาเปิดหน้า File Accrue แล้วกด “ส่งอีเมลตอนนี้”\n' + appUrl_() + '\n\n— ระบบ Protection Fee (อีเมลอัตโนมัติ)', name: 'Protection Fee' });
    }
  } catch (err) {
    console.error('accrueGiveUp_ notify failed', err);
  }
}

/**
 * รอบส่งของวันนี้: ถ้าวันนี้เป็นวันส่ง
 * - ยังไม่เคยส่งเดือนนี้ → ส่ง
 * - เคยส่งแล้ว และข้อมูลเปลี่ยนจากครั้งที่ส่งล่าสุด → ส่ง "แก้ไขเพิ่มเติม"
 * - ข้อมูลไม่เปลี่ยน หรือวันนี้ส่งไปแล้ว → ไม่ส่งซ้ำ
 * รอบที่หยุดกลางคัน (เช่นหมดเวลา 30 นาที) ตัวตรวจรายชั่วโมงจะลองใหม่ให้ สูงสุด ACCRUE_MAX_TRIES ครั้งต่อวัน
 */
function accrueRunToday_(source) {
  const s = accrueSettings_();
  try { ensureAccrueTrigger_(s); } catch (err) { console.error('ensureAccrueTrigger_ failed', err); } // ตัวตั้งเวลาหายไป → สร้างใหม่
  if (!s.autoSend && !s.clearAuto) return;
  const t = accrueNow_();
  const props = PropertiesService.getScriptProperties();
  const dayKey = 'ACCRUE_DAY_' + t.y + '_' + t.m + '_' + t.d;
  const tryKey = 'ACCRUE_TRY_' + t.y + '_' + t.m + '_' + t.d;
  let error = null;
  accrueLease_(() => {
    // File Accrue ของเดือนนี้ (วันที่ตั้งไว้ · เฉพาะเมื่อข้อมูลเปลี่ยน)
    if (s.autoSend && isAccrueDay_(s, t.y, t.m, t.d) && !props.getProperty(dayKey)) {
      const sentAt = String(props.getProperty('ACCRUE_SENT_' + t.y + '_' + t.m) || '');
      const tries = Number(props.getProperty(tryKey) || 0);
      const stage = props.getProperty('ACCRUE_STAGE') || '';
      if (sentAt.indexOf(t.iso) === 0) {
        props.setProperty(dayKey, nowText_()); // วันนี้ส่งแล้ว (เช่นกดส่งเอง) — รอบนี้ไม่ต้องส่งซ้ำ
      } else if (tries >= ACCRUE_MAX_TRIES) {
        accrueGiveUp_(s, t, stage);
      } else {
        if (tries) audit_('system', 'accrue_retry', ACCRUE_LOG_SHEET, '', { y: t.y, m: t.m, d: t.d, try: tries + 1, source, lastStage: stage });
        props.setProperty(tryKey, String(tries + 1));
        accrueStage_('เริ่มรอบ ' + source + ' ครั้งที่ ' + (tries + 1));
        try {
          accrueDailyCheck_(s, t.y, t.m, props, dayKey);
          props.deleteProperty('ACCRUE_STAGE');
        } catch (err) { error = err; }
      }
    }
    // File Clear ของเดือนก่อนหน้า (วันที่ 25 · ครั้งเดียว)
    try { clearDailyCheck_(s, t.y, t.m, t.d, props); } catch (err) { error = error || err; }
  });
  if (error) throw error;
}

/** ตัวตั้งเวลาสำรองรายวัน — Google เลือกเวลาให้เองในช่วงชั่วโมงที่ตั้ง (เช่น 09:00–10:00) */
function accrueMonthlyJob() {
  accrueRunToday_('รายวัน');
}

/** ตัวตั้งเวลาครั้งเดียว ตรงเวลาส่ง (เช่น 09:00 น.) */
function accrueExactJob() {
  accrueRunToday_('ตรงเวลา');
}

function accrueDailyCheck_(s, y, m, props, dayKey) {
  try {
    const bucket = accrueYear_(y)[m - 1];
    const hash = accrueHash_(bucket);
    const sentAt = props.getProperty('ACCRUE_SENT_' + y + '_' + m);
    const lastHash = props.getProperty('ACCRUE_HASH_' + y + '_' + m);
    if (sentAt && !lastHash) {
      // ส่งไปก่อนมีระบบตรวจการเปลี่ยนแปลง — ใช้ข้อมูลตอนนี้เป็นจุดเริ่ม ไม่ส่งซ้ำ
      props.setProperty('ACCRUE_HASH_' + y + '_' + m, hash);
    } else if (sentAt && lastHash === hash) {
      // ไม่มีการอัปเดต
    } else if (bucket.exat.length || bucket.bem.length) {
      sendAccrue_(y, m, 'ส่งอัตโนมัติ', bucket);
    }
    if (dayKey) props.setProperty(dayKey, nowText_());
  } catch (err) {
    logAccrue_([nowText_(), accrueMonthShort_(y, m), 'ส่งอัตโนมัติ', s.to, s.cc, '', '', '', 'ส่งไม่สำเร็จ: ' + String(err && err.message || err)]);
    throw err;
  }
}

/**
 * ตัวตั้งเวลารายชั่วโมง: วันที่ 22–30 ถ้าข้อมูลเดือนนี้เปลี่ยนจากฉบับที่ส่งล่าสุด (จองเพิ่ม แก้ไข ยกเลิก อนุมัติ)
 * ส่ง File Accrue "แก้ไขเพิ่มเติม" ภายใน 1 ชั่วโมง · ยังไม่เคยส่งเดือนนี้ → ส่งฉบับแรก · ไม่เปลี่ยน → ไม่ส่ง
 * ใช้ลายนิ้วมือข้อมูลชุดเดียวกับรอบรายวัน จึงไม่ส่งซ้ำกัน
 */
function accrueLateJob() {
  try { ensureUpdateWatch_(); } catch (err) { console.error('ensureUpdateWatch_ failed', err); } // ตัวตรวจเวอร์ชันใหม่ของระบบ
  const s = accrueSettings_();
  try { ensureAccrueTrigger_(s); } catch (err) { console.error('ensureAccrueTrigger_ failed', err); } // ตั้งเวลา 09:00 ของวันส่งถัดไป
  const t = accrueNow_();
  const props = PropertiesService.getScriptProperties();
  // วันส่งที่เลยเวลาแล้วแต่รอบวันนี้ยังไม่สำเร็จ (หมดเวลา / ผิดพลาด / ตัวตั้งเวลาไม่ทำงาน) → ลองใหม่
  const accrueDue = s.autoSend && isAccrueDay_(s, t.y, t.m, t.d) && !props.getProperty('ACCRUE_DAY_' + t.y + '_' + t.m + '_' + t.d);
  if (t.h >= Number(s.sendHour) && (accrueDue || clearPending_(s, t, props))) {
    accrueRunToday_('ลองใหม่');
    return;
  }
  if (!s.autoSend || !s.lateWatch || t.d < ACCRUE_LATE_FROM || t.d > ACCRUE_LATE_TO) return;
  accrueLease_(() => accrueDailyCheck_(s, t.y, t.m, props, ''));
}

/** เวลาส่งถัดไปที่ยังไม่ถึง (วันส่ง + ชั่วโมงที่ตั้ง ตามเขตเวลาของระบบ) */
function nextAccrueMoment_(s, now) {
  const start = accrueNow_(now);
  let y = start.y, m = start.m, d = start.d;
  for (let i = 0; i < 70; i++) {
    const last = new Date(y, m, 0).getDate();
    if (d > last) { d = 1; m++; if (m > 12) { m = 1; y++; } }
    if ((s.autoSend && isAccrueDay_(s, y, m, d)) || isClearDay_(s, y, m, d)) {
      const iso = y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
      const at = Utilities.parseDate(iso + ' ' + String(s.sendHour).padStart(2, '0') + ':00', CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm');
      if (at.getTime() > now.getTime() + 60 * 1000) return { at, sig: iso + '@' + s.sendHour };
    }
    d++;
  }
  return null;
}

/** ตั้งตัวตั้งเวลาครั้งเดียวไว้ที่เวลาส่งถัดไป (everyDays().atHour() ของ Google เลือกนาทีเอง จึงช้าได้ถึงเกือบ 1 ชั่วโมง) */
function scheduleAccrueExact_(s) {
  const props = PropertiesService.getScriptProperties();
  const existing = ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === ACCRUE_EXACT_JOB);
  const next = s.autoSend || s.clearAuto ? nextAccrueMoment_(s, new Date()) : null;
  const sig = next ? next.sig : '';
  if (existing.length === (sig ? 1 : 0) && props.getProperty('ACCRUE_EXACT_AT') === sig) return;
  existing.forEach(t => ScriptApp.deleteTrigger(t));
  if (next) ScriptApp.newTrigger(ACCRUE_EXACT_JOB).timeBased().at(next.at).create();
  props.setProperty('ACCRUE_EXACT_AT', sig);
}

/** เปิด / ปิด ตัวตั้งเวลา: ตรงเวลาส่ง (ครั้งเดียวต่อรอบ) + รายวัน (สำรอง) + รายชั่วโมง (ลองใหม่เมื่อรอบวันนี้ไม่สำเร็จ และตรวจวันที่ 22–30) */
function ensureAccrueTrigger_(s) {
  const props = PropertiesService.getScriptProperties();
  const all = ScriptApp.getProjectTriggers();
  const sync = (handler, key, sig, create) => {
    const existing = all.filter(t => t.getHandlerFunction() === handler);
    if (existing.length && props.getProperty(key) === sig) return;
    existing.forEach(t => ScriptApp.deleteTrigger(t));
    if (sig) create();
    props.setProperty(key, sig);
  };
  sync(ACCRUE_JOB, 'ACCRUE_TRIGGER', s.autoSend || s.clearAuto ? 'daily@' + s.sendHour : '',
    () => ScriptApp.newTrigger(ACCRUE_JOB).timeBased().everyDays(1).atHour(s.sendHour).inTimezone(CONFIG.TIMEZONE).create());
  sync(ACCRUE_LATE_JOB, 'ACCRUE_LATE_TRIGGER', s.autoSend ? 'hourly' : '',
    () => ScriptApp.newTrigger(ACCRUE_LATE_JOB).timeBased().everyHours(1).create());
  scheduleAccrueExact_(s);
}

/** วันส่งถัดไป (วันนี้นับด้วย ถ้ายังไม่ถึงเวลาส่ง) เป็น ISO */
function nextAccrueDay_(s, now) {
  let y = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy'));
  let m = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'M'));
  let d = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'd'));
  if (Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'H')) > Number(s.sendHour)) d++;
  for (let i = 0; i < 62; i++) {
    const last = new Date(y, m, 0).getDate();
    if (d > last) { d = 1; m++; if (m > 12) { m = 1; y++; } continue; }
    if (isAccrueDay_(s, y, m, d)) return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    d++;
  }
  return '';
}

function accrueTriggerOn_(handler) {
  try { return ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === (handler || ACCRUE_JOB)); } catch (err) { return false; }
}

/** ประวัติการส่ง — kind = 'accrue' หรือ 'clear' (แถว File Clear ขึ้นต้นด้วย "File Clear") */
function readAccrueLog_(kind) {
  const sh = spreadsheet_().getSheetByName(ACCRUE_LOG_SHEET);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, ACCRUE_LOG_HEADERS.length).getDisplayValues()
    .map(r => ({ at: r[0], month: r[1], by: r[2], to: r[3], cc: r[4], exat: Number(r[5]) || 0, bem: Number(r[6]) || 0, files: r[7], status: r[8] }))
    .filter(x => !kind || (kind === 'clear') === /^File Clear/.test(x.month))
    .reverse().slice(0, 24);
}

function accrueSettingsOut_() {
  const s = accrueSettings_();
  return Object.assign({}, s, { triggerOn: accrueTriggerOn_() || accrueTriggerOn_(ACCRUE_EXACT_JOB), lateOn: accrueTriggerOn_(ACCRUE_LATE_JOB),
    lateFrom: ACCRUE_LATE_FROM, lateTo: ACCRUE_LATE_TO });
}

/** หน้า File Accrue: สรุปทั้งปี + รายการของเดือนที่เลือก + ตัวอย่างอีเมล */
function getAccrue(token, y, m) {
  requireUser_(token, true);
  const now = new Date();
  y = Number(y) || Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy'));
  m = Number(m) || Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'M'));
  const months = accrueYear_(y);
  const props = PropertiesService.getScriptProperties();
  const b = months[m - 1];
  const s = accrueSettingsOut_();
  return {
    y, m, label: accrueMonthShort_(y, m),
    exat: { items: b.exat, total: b.exatTotal, name: accrueFileName_('exat', y, m, b.exatTotal) + '.xlsx' },
    bem: { items: b.bem, total: b.bemTotal, name: accrueFileName_('bem', y, m, b.bemTotal) + '.xlsx' },
    summary: months.map(x => {
      const sentAt = props.getProperty('ACCRUE_SENT_' + y + '_' + x.m) || '';
      const last = props.getProperty('ACCRUE_HASH_' + y + '_' + x.m);
      return { m: x.m, exatCount: x.exat.length, exatTotal: x.exatTotal, bemCount: x.bem.length, bemTotal: x.bemTotal, sentAt,
        changed: !!(sentAt && last && last !== accrueHash_(x)) };
    }),
    email: Object.assign(accrueEmail_(y, m, s, !!props.getProperty('ACCRUE_SENT_' + y + '_' + m), accrueNextNo_(y, m)), { to: s.to, cc: s.cc }),
    nextSend: nextAccrueDay_(s, now),
    settings: s,
    log: readAccrueLog_('accrue'),
    ai: aiLatest_('accrue', y, m), aiStatus: aiStatus_(), verify: verifyLatest_('accrue', y, m),
  };
}

/** ดาวน์โหลดไฟล์ .xlsx (base64) */
function downloadAccrue(token, y, m, key) {
  requireUser_(token, true);
  if (key !== 'exat' && key !== 'bem') throw new Error('ประเภทไฟล์ไม่ถูกต้อง');
  y = Number(y); m = Number(m);
  if (!(m >= 1 && m <= 12) || !(y > 2000)) throw new Error('เดือนไม่ถูกต้อง');
  const bucket = accrueYear_(y)[m - 1];
  const f = buildAccrueFile_(key, y, m, bucket);
  return { name: f.name, mime: f.blob.getContentType(), data: Utilities.base64Encode(f.blob.getBytes()), url: f.url };
}

/** ผู้ดูแลระบบสั่งส่งอีเมล File Accrue ทันที */
function sendAccrueNow(token, y, m) {
  const user = requireUser_(token, true);
  y = Number(y); m = Number(m);
  if (!(m >= 1 && m <= 12) || !(y > 2000)) throw new Error('เดือนไม่ถูกต้อง');
  if (accrueBusy_()) throw new Error('ระบบกำลังส่งอัตโนมัติอยู่ — รอสักครู่แล้วดูประวัติการส่งก่อนกดส่งอีกครั้ง');
  const res = withLock_(() => sendAccrue_(y, m, user.fullName || user.username));
  audit_(user.username, 'send_accrue', ACCRUE_LOG_SHEET, '', { y, m, sent: res.sent });
  return res;
}

function saveAccrueSettings(token, form) {
  const user = requireUser_(token, true);
  form = form || {};
  const s = accrueSettings_();
  const str = (k, max) => String(form[k] === undefined || form[k] === null ? s[k] : form[k]).trim().slice(0, max || 200);
  const next = {
    to: checkEmails_(emailList_(str('to', 1000)), 'ถึง').join(', '),
    cc: checkEmails_(emailList_(str('cc', 2000)), 'สำเนา').join(', '),
    greeting: str('greeting'), ccLabel: str('ccLabel'), signOff: str('signOff'), checker: str('checker'),
    timeIn: str('timeIn', 10), timeOut: str('timeOut', 10),
    autoSend: form.autoSend === undefined ? s.autoSend : form.autoSend === true || form.autoSend === 'true' || form.autoSend === 'on',
    sendDays: accrueDays_({ sendDays: form.sendDays === undefined ? s.sendDays : form.sendDays }).join(', '),
    sendHour: Math.min(23, Math.max(0, Math.floor(Number(form.sendHour === undefined ? s.sendHour : form.sendHour)))),
    lateWatch: form.lateWatch === undefined ? s.lateWatch : form.lateWatch === true || form.lateWatch === 'true' || form.lateWatch === 'on',
    clearAuto: form.clearAuto === undefined ? s.clearAuto : form.clearAuto === true || form.clearAuto === 'true' || form.clearAuto === 'on',
    clearDay: Math.min(31, Math.max(1, Math.floor(Number(form.clearDay) || s.clearDay || 20))),
  };
  if (!next.to) throw new Error('กรุณากรอกอีเมลผู้รับ (ถึง)');
  PropertiesService.getScriptProperties().setProperty(ACCRUE_PROP, JSON.stringify(next));
  ensureAccrueTrigger_(next);
  audit_(user.username, 'accrue_settings', '', '', { to: next.to, cc: next.cc, autoSend: next.autoSend, days: next.sendDays, hour: next.sendHour, lateWatch: next.lateWatch });
  return accrueSettingsOut_();
}

/** รันครั้งเดียวจากตัวแก้ไข: ให้สิทธิ์ (อีเมล / ตัวตั้งเวลา / ส่งออกไฟล์) และเปิดการส่งอัตโนมัติตามวันที่ตั้งไว้ (19, 21, 25, 27, 30, 31) */
function setupAccrue() {
  ensureAccrueTrigger_(accrueSettings_());
  accrueFolder_();
  UrlFetchApp.fetch('https://www.googleapis.com/discovery/v1/apis', { muteHttpExceptions: true });
  console.log('MailApp เหลือโควตาวันนี้: ' + MailApp.getRemainingDailyQuota() + ' ฉบับ · ตัวตั้งเวลา: ' + (accrueTriggerOn_() ? 'เปิด' : 'ปิด') +
    ' · ตรวจรายชั่วโมงวันที่ ' + ACCRUE_LATE_FROM + '–' + ACCRUE_LATE_TO + ': ' + (accrueTriggerOn_(ACCRUE_LATE_JOB) ? 'เปิด' : 'ปิด'));
}

/* ------------------------------------------------------------------ */
/* File Clear — สรุป EXAT ของเดือนก่อนหน้า เพื่อสั่งจ่ายเช็คให้การทางพิเศษฯ (ส่งทุกวันที่ 25)    */
/* ------------------------------------------------------------------ */

const CLEAR_WAYS = ['ฉลองรัช', 'เฉลิมมหานคร', 'ศรีรัช'];

function prevMonth_(y, m) { return m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 }; }

function money_(n) { return Number(n || 0).toLocaleString('en-US'); }

/** รายการ EXAT ของเดือน + สรุปแยกสายทาง (จำนวน − ค่าอาหาร = คงเหลือ ที่ต้องสั่งจ่าย) */
function clearData_(bucket) {
  const items = bucket.exat;
  const ways = CLEAR_WAYS.slice();
  items.forEach(x => { if (x.expressway && !ways.some(w => norm_(w) === norm_(x.expressway))) ways.push(x.expressway); });
  const byWay = ways.map(w => {
    const xs = items.filter(x => norm_(x.expressway) === norm_(w));
    const amount = xs.reduce((t, x) => t + x.price, 0);
    const food = xs.reduce((t, x) => t + (x.food || 0), 0);
    return { way: w, amount, food, net: amount - food };
  });
  const amount = items.reduce((t, x) => t + x.price, 0);
  const food = items.reduce((t, x) => t + (x.food || 0), 0);
  return { items, byWay, amount, food, net: amount - food };
}

function clearFileName_(y, m) {
  return 'File Clear ค่ารถคุ้มครองเดือน ' + THAI_MONTHS[m - 1] + ' ' + String((y + 543) % 100).padStart(2, '0');
}

function layoutClear_(sh, y, m, data) {
  sh.setName('All');
  const W = 12;
  const items = data.items;
  const n = items.length;
  sh.getRange(1, 1, 1, W).merge().setValue('รายการค่ารถคุ้มครองการทางพิเศษแห่งประเทศไทย ประจำเดือน : ' + TH_MONTHS_FULL[m - 1] + ' ' + (y + 543));
  styleBlock_(sh.getRange(1, 1, 1, W), { size: 20, bold: true, align: 'center' });
  sh.setRowHeight(1, 52);
  const head = ['ลำดับ', 'วันที่', 'โครงการ', 'EXAT/BEM', 'พื้นที่', 'ประเภทป้าย', 'ประเภทงาน', 'สถานที่', 'จำนวน\n(จุด)', 'ราคา / จุด', 'ค่าอาหาร', 'ผู้ควบคุมงาน'];
  sh.getRange(3, 1, 1, W).setValues([head]);
  styleBlock_(sh.getRange(3, 1, 1, W), { bold: true, align: 'center', wrap: true, bg: '#FCE4D6', border: true });
  sh.setRowHeight(3, 48);
  if (n) {
    sh.getRange(4, 1, n, W).setValues(items.map((x, i) => [i + 1, accrueDateText_(x.iso), x.project, 'EXAT', x.expressway, x.project, x.jobType, x.place, x.qty, x.price, x.food || 0, x.worker]));
    styleBlock_(sh.getRange(4, 1, n, W), { align: 'center', border: true });
    styleBlock_(sh.getRange(4, 7, n, 2), { align: 'left', wrap: true });
    sh.getRange(4, 10, n, 2).setNumberFormat('#,##0');
  }
  const tr = 4 + n;
  sh.getRange(tr, 8).setValue('รวม');
  sh.getRange(tr, 10).setFormula(n ? '=SUM(J4:J' + (tr - 1) + ')' : '=0');
  sh.getRange(tr, 11).setFormula(n ? '=SUM(K4:K' + (tr - 1) + ')' : '=0');
  sh.getRange(tr, 10, 1, 2).setNumberFormat('#,##0');
  styleBlock_(sh.getRange(tr, 8, 1, 4), { bold: true, align: 'center' });

  // สรุปแยกสายทาง (คงเหลือ = จำนวน − ค่าอาหาร = ยอดสั่งจ่ายเช็ค)
  const s0 = tr + 5;
  sh.getRange(s0, 8, 1, 4).setValues([['สายทาง', 'จำนวน', 'ค่าอาหาร', 'คงเหลือ']]);
  styleBlock_(sh.getRange(s0, 8, 1, 4), { bold: true, align: 'center', bg: '#DDEBF7', border: true });
  const k = data.byWay.length;
  sh.getRange(s0 + 1, 8, k, 3).setValues(data.byWay.map(w => [w.way, w.amount, w.food]));
  sh.getRange(s0 + 1, 11, k, 1).setFormulas(data.byWay.map((w, i) => ['=I' + (s0 + 1 + i) + '-J' + (s0 + 1 + i)]));
  const st = s0 + 1 + k;
  sh.getRange(st, 8).setValue('รวม');
  sh.getRange(st, 9, 1, 3).setFormulas([['=SUM(I' + (s0 + 1) + ':I' + (st - 1) + ')', '=SUM(J' + (s0 + 1) + ':J' + (st - 1) + ')', '=SUM(K' + (s0 + 1) + ':K' + (st - 1) + ')']]);
  styleBlock_(sh.getRange(s0 + 1, 8, k + 1, 4), { align: 'center', border: true });
  styleBlock_(sh.getRange(st, 8, 1, 4), { bold: true, bg: '#FFF2CC' });
  sh.getRange(s0 + 1, 9, k + 1, 3).setNumberFormat('#,##0');
  [62, 110, 150, 95, 105, 150, 380, 430, 80, 95, 95, 150].forEach((w, i) => sh.setColumnWidth(i + 1, w));
  sh.setFrozenRows(3);
}

function buildClearFile_(y, m, bucket) {
  const data = clearData_(bucket);
  const name = clearFileName_(y, m);
  const ss = SpreadsheetApp.create(name);
  try { ss.setSpreadsheetLocale('th_TH'); ss.setSpreadsheetTimeZone(CONFIG.TIMEZONE); } catch (err) { /* ใช้ค่าเริ่มต้น */ }
  layoutClear_(ss.getSheets()[0], y, m, data);
  SpreadsheetApp.flush();
  const blob = archiveAndExport_(ss, 'CLEAR_FILE_' + y + '_' + m, name);
  return { name: name + '.xlsx', data, url: ss.getUrl(), blob };
}

/** อีเมล File Clear ตามข้อความที่กำหนด */
function clearEmail_(y, m, s, data, revised) {
  const mon = TH_MONTHS_FULL[m - 1];
  const yr = y + 543;
  const subject = (revised ? 'RE: ' : '') + 'นำส่ง File Clear ค่ารถคุ้มครอง เดือน' + mon + ' ปี ' + yr;
  const intro = (revised ? 'นำส่ง File Clear แก้ไขเพิ่มเติม ค่ารถคุ้มครอง เดือน ' : 'นำส่ง File Clear ค่ารถคุ้มครอง เดือน ') + mon + ' ปี ' + yr + ' พร้อมรายละเอียดดังนี้';
  const detail = ['สรุปค่ารถคุ้มครอง เดือน ' + mon + ' ' + yr]
    .concat(data.byWay.map(w => '- ' + w.way + ' จำนวน ' + money_(w.net) + ' บาท'));
  const total = 'รวม ' + money_(data.net) + ' บาท';
  const plain = 'เรียน\t' + s.greeting + '\nสำเนา\t' + s.ccLabel + '\nเรื่อง\tนำส่ง File Clear ค่ารถคุ้มครอง เดือน' + mon + ' ปี ' + yr +
    '\n\t' + intro + '\n\nรายละเอียด\n\n' + detail.join('\n') + '\n\n' + total + '\n\n\t\t' + s.signOff;
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const row = (a, b) => '<tr><td style="padding:2px 28px 2px 0;vertical-align:top">' + esc(a) + '</td><td style="padding:2px 0">' + esc(b) + '</td></tr>';
  const html = '<div style="font-family:Tahoma,sans-serif;font-size:14px;line-height:1.9">' +
    '<table style="border-collapse:collapse">' + row('เรียน', s.greeting) + row('สำเนา', s.ccLabel) +
    row('เรื่อง', 'นำส่ง File Clear ค่ารถคุ้มครอง เดือน' + mon + ' ปี ' + yr) + row('', intro) + '</table>' +
    '<p style="margin:16px 0 4px"><b>รายละเอียด</b></p>' +
    '<p style="margin:0">' + detail.map(esc).join('<br>') + '</p>' +
    '<p style="margin:12px 0 0"><b>' + esc(total) + '</b></p>' +
    '<p style="margin:28px 0 0 120px">' + esc(s.signOff) + '</p></div>';
  return { subject, plain, html };
}

/** สร้าง File Clear ของเดือน y/m แล้วส่งอีเมล */
function sendClear_(y, m, by) {
  const s = accrueSettings_();
  const to = checkEmails_(emailList_(s.to), 'ถึง');
  const cc = checkEmails_(emailList_(s.cc), 'สำเนา');
  if (!to.length) throw new Error('ยังไม่ได้ตั้งอีเมลผู้รับ (ถึง)');
  const bucket = accrueYear_(y)[m - 1];
  const props = PropertiesService.getScriptProperties();
  const when = nowText_();
  const label = 'File Clear ' + accrueMonthShort_(y, m);
  if (!bucket.exat.length) {
    logAccrue_([when, label, by, to.join(', '), cc.join(', '), '0', '', '', 'ไม่ได้ส่ง — ไม่มีการใช้รถคุ้มครอง EXAT ในเดือนนี้']);
    return { sent: false, reason: 'ไม่มีการใช้รถคุ้มครอง EXAT ในเดือน ' + accrueMonthShort_(y, m) };
  }
  const revised = !!props.getProperty('CLEAR_SENT_' + y + '_' + m);
  const f = buildClearFile_(y, m, bucket);
  const mail = clearEmail_(y, m, s, f.data, revised);
  // ตรวจก่อนส่ง (โค้ด): ยอดแยกสายทางในอีเมล ยอดรวม และยอดสั่งจ่ายในไฟล์แนบ ต้องตรงกับชีทที่อ่านใหม่ — ไม่ตรง = ระงับการส่ง
  const verify = verifySend_('clear', y, m, {
    facts: clearFacts_(f.data), email: mail.plain,
    files: [{ label: f.name, url: f.url, row: 10 + f.data.items.length + f.data.byWay.length, col: 11, total: f.data.net }],
  });
  if (!verify.ok) verifyBlocked_(verify, by, [when, label, by, to.join(', '), cc.join(', '), String(f.data.net), '', f.name + ' ' + f.url]);
  // AI ตรวจเป็นความเห็นที่สอง — ไม่ขวาง ไม่เปลี่ยนยอดเช็ค
  if (by === 'ส่งอัตโนมัติ') accrueStage_('File Clear: AI ตรวจ');
  const ai = aiCheck_('clear', y, m, by, { email: mail.plain, facts: verify.facts });
  const msg = { to: to.join(','), subject: mail.subject, body: mail.plain, htmlBody: mail.html, attachments: [f.blob] };
  if (cc.length) msg.cc = cc.join(',');
  if (by === 'ส่งอัตโนมัติ') accrueStage_('File Clear: ส่งอีเมล');
  MailApp.sendEmail(msg);
  props.setProperty('CLEAR_SENT_' + y + '_' + m, when); // จดทันทีหลังส่ง — ถ้าขั้นถัดไปหยุดกลางคัน รอบที่ลองใหม่จะไม่ส่งซ้ำ
  aiNotifyAdmins_(ai, 'ส่ง File Clear ' + (revised ? 'ฉบับแก้ไขเพิ่มเติม ' : '') + 'ถึง ' + to.join(', ') + ' แล้ว เมื่อ ' + when, by, verify);
  logAccrue_([when, label, by, to.join(', '), cc.join(', '), String(f.data.net), '', f.name + ' ' + f.url, revised ? 'ส่งแล้ว (แก้ไขเพิ่มเติม)' : 'ส่งแล้ว']);
  return { sent: true, at: when, to, cc, subject: mail.subject, revised, file: f.name, net: f.data.net, ai: aiBrief_(ai) };
}

/** วันส่ง File Clear ของเดือนนี้ (เดือนที่ไม่มีวันนั้น → วันสุดท้ายของเดือน) */
function clearDayOf_(s, y, m) {
  return Math.min(Number(s.clearDay) || 20, new Date(y, m, 0).getDate());
}

function isClearDay_(s, y, m, d) {
  return !!s.clearAuto && d === clearDayOf_(s, y, m);
}

/** File Clear ของเดือนก่อนหน้ายังค้างส่ง (เลยวันส่งแล้ว ยังไม่ส่ง และวันนี้ยังลองไม่ครบ) */
function clearPending_(s, t, props) {
  if (!s.clearAuto || t.d < clearDayOf_(s, t.y, t.m)) return false;
  const p = prevMonth_(t.y, t.m);
  if (props.getProperty('CLEAR_SENT_' + p.y + '_' + p.m)) return false;
  if (props.getProperty('CLEAR_DAY_' + t.y + '_' + t.m + '_' + t.d)) return false;
  return Number(props.getProperty('CLEAR_TRY_' + t.y + '_' + t.m + '_' + t.d) || 0) < ACCRUE_MAX_TRIES;
}

/**
 * ตรวจรายวัน: ตั้งแต่วันที่ส่ง (ค่าเริ่มต้น 20) ของเดือนนี้ ถ้ายังไม่เคยส่ง File Clear ของเดือนก่อนหน้า → ส่ง (ครั้งเดียว)
 * เช่น 20 พ.ย. ส่ง File Clear เดือน ต.ค. · ไม่สำเร็จ (หมดเวลา / ผิดพลาด) ตัวตรวจรายชั่วโมงลองใหม่ สูงสุด 4 ครั้งต่อวัน แล้ววันถัดไปลองต่อ
 */
function clearDailyCheck_(s, y, m, d, props) {
  const t = { y, m, d };
  if (!clearPending_(s, t, props)) return;
  const p = prevMonth_(y, m);
  const dayKey = 'CLEAR_DAY_' + y + '_' + m + '_' + d;
  const tryKey = 'CLEAR_TRY_' + y + '_' + m + '_' + d;
  const tries = Number(props.getProperty(tryKey) || 0);
  if (tries) audit_('system', 'clear_retry', ACCRUE_LOG_SHEET, '', { y: p.y, m: p.m, try: tries + 1, lastStage: props.getProperty('ACCRUE_STAGE') || '' });
  props.setProperty(tryKey, String(tries + 1));
  accrueStage_('File Clear ' + accrueMonthShort_(p.y, p.m) + ' ครั้งที่ ' + (tries + 1));
  try {
    const res = sendClear_(p.y, p.m, 'ส่งอัตโนมัติ');
    if (!res.sent) props.setProperty('CLEAR_SENT_' + p.y + '_' + p.m, 'ไม่มีรายการ ' + nowText_()); // ไม่ต้องตรวจซ้ำทุกวัน
    props.setProperty(dayKey, nowText_());
    props.deleteProperty('ACCRUE_STAGE');
  } catch (err) {
    logAccrue_([nowText_(), 'File Clear ' + accrueMonthShort_(p.y, p.m), 'ส่งอัตโนมัติ', s.to, s.cc, '', '', '', 'ส่งไม่สำเร็จ: ' + String(err && err.message || err)]);
    throw err;
  }
}

/** วันส่ง File Clear ของเดือน y/m (วันที่ตั้งไว้ของเดือนถัดไป) เป็น ISO */
function clearDueDate_(y, m, s) {
  const due = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 };
  const d = clearDayOf_(s, due.y, due.m);
  return due.y + '-' + String(due.m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

/** หน้า File Clear: สรุปทั้งปี + รายการ EXAT ของเดือนที่เลือก + ตัวอย่างอีเมล */
function getClear(token, y, m) {
  requireUser_(token, true);
  const now = new Date();
  if (!Number(y) || !Number(m)) { // ค่าเริ่มต้น = เดือนก่อนหน้า (เดือนที่จะส่ง File Clear รอบถัดไป)
    const p = prevMonth_(Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'yyyy')), Number(Utilities.formatDate(now, CONFIG.TIMEZONE, 'M')));
    y = Number(y) || p.y;
    m = Number(m) || p.m;
  }
  y = Number(y); m = Number(m);
  const months = accrueYear_(y);
  const props = PropertiesService.getScriptProperties();
  const s = accrueSettingsOut_();
  const data = clearData_(months[m - 1]);
  const sentAt = props.getProperty('CLEAR_SENT_' + y + '_' + m) || '';
  return {
    y, m, label: accrueMonthShort_(y, m),
    items: data.items, byWay: data.byWay, amount: data.amount, food: data.food, net: data.net,
    name: clearFileName_(y, m) + '.xlsx', sentAt, dueDate: clearDueDate_(y, m, s),
    email: Object.assign(clearEmail_(y, m, s, data, !!sentAt), { to: s.to, cc: s.cc }),
    summary: months.map(x => {
      const d = clearData_(x);
      return { m: x.m, count: d.items.length, amount: d.amount, food: d.food, net: d.net,
        sentAt: props.getProperty('CLEAR_SENT_' + y + '_' + x.m) || '', dueDate: clearDueDate_(y, x.m, s) };
    }),
    settings: s,
    log: readAccrueLog_('clear'),
    ai: aiLatest_('clear', y, m), aiStatus: aiStatus_(), verify: verifyLatest_('clear', y, m),
  };
}

/** ดาวน์โหลด File Clear (.xlsx) ของเดือน y/m */
function downloadClear(token, y, m) {
  requireUser_(token, true);
  y = Number(y); m = Number(m);
  if (!(m >= 1 && m <= 12) || !(y > 2000)) throw new Error('เดือนไม่ถูกต้อง');
  const f = buildClearFile_(y, m, accrueYear_(y)[m - 1]);
  return { name: f.name, mime: f.blob.getContentType(), data: Utilities.base64Encode(f.blob.getBytes()), url: f.url };
}

/** ผู้ดูแลระบบสั่งส่ง File Clear ของเดือน y/m ทันที */
function sendClearNow(token, y, m) {
  const user = requireUser_(token, true);
  y = Number(y); m = Number(m);
  if (!(m >= 1 && m <= 12) || !(y > 2000)) throw new Error('เดือนไม่ถูกต้อง');
  if (accrueBusy_()) throw new Error('ระบบกำลังส่งอัตโนมัติอยู่ — รอสักครู่แล้วดูประวัติการส่งก่อนกดส่งอีกครั้ง');
  const res = withLock_(() => sendClear_(y, m, user.fullName || user.username));
  audit_(user.username, 'send_clear', ACCRUE_LOG_SHEET, '', { y, m, sent: res.sent, net: res.net || 0 });
  return res;
}


/* ------------------------------------------------------------------ */
/* AI ตรวจรายการก่อนส่ง — Google Gemini (ฟรี · ค่าเริ่มต้น) หรือ Claude      */
/* File Accrue / File Clear / การจอง                                       */
/* ------------------------------------------------------------------ */
// ลำดับงาน: ตารางใช้รถ (ชีท) → Apps Script → โค้ดตรวจตัวเลขอีเมล / ไฟล์แนบกับชีท (verify) → AI (ai_check)
//          → โค้ดตรวจผล AI → AuditLog + อีเมลผลตรวจถึงผู้ดูแลระบบ + หน้า File Accrue / File Clear
// ตัวเลขไม่ตรงชีท → ระงับการส่ง + แจ้งผู้ดูแลระบบ · AI ชี้รายการที่น่าสงสัยเท่านั้น ยอดเงินและไฟล์มาจากโค้ดเสมอ
// ไม่มีกุญแจ / ปิดใช้งาน / โควตาหมด / เรียกไม่สำเร็จ → ส่งตามปกติ (ไม่มีส่วนผล AI) และบันทึก ai_skipped / ai_check (failed)
// ส่งเฉพาะข้อมูลที่ไม่ระบุตัวบุคคล: รหัสแถว วันที่ EXAT/BEM สายทาง สถานที่ ประเภทงาน โครงการ ค่าอาหาร/ค่ารถ ยอดเงิน
//   — ไม่ส่งชื่อ เบอร์โทร หรืออีเมล (Gemini รุ่นฟรี Google อาจนำข้อมูลไปปรับปรุงบริการ)
// กุญแจตั้งจากหน้าเว็บ (ปุ่ม 🔑 API KEY — ผู้ดูแลระบบ) เก็บใน Script Properties ไม่ส่งกลับไปที่หน้าเว็บ (แสดงแบบปิดบัง)
// Script Properties: AI_PROVIDER (gemini / claude), GEMINI_API_KEY, ANTHROPIC_API_KEY, AI_MODEL_GEMINI, AI_MODEL (Claude),
//                    AI_CHECK_ENABLED (false = ปิด), AI_EFFORT (Claude: low / medium / high)
// Apps Script ไม่มี SDK ของทั้งสองเจ้า จึงเรียก REST ตรงด้วย UrlFetchApp

const AI_DEFAULT_MODEL = 'claude-opus-5-5';
const AI_API_URL = 'https://api.anthropic.com/v1/messages';
const AI_API_VERSION = '2026-10-21';
const AI_FALLBACK_BETA = 'server-side-fallback-2026-07-01'; // ถ้าโมเดลหลักปฏิเสธ ให้ API ส่งต่อโมเดลสำรองที่แนะนำเอง
const AI_FALLBACK_MODELS = ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-sonnet-5-5'];
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
// gemini-3.5-flash-lite: รุ่น Stable ที่ใช้ฟรีได้ (Free of charge) และ Google แนะนำสำหรับโปรเจกต์ใหม่ — โควตาฟรีดูใน AI Studio
const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const AI_PROVIDERS = {
  gemini: { label: 'Google Gemini (ฟรี)', keyProp: 'GEMINI_API_KEY', modelProp: 'AI_MODEL_GEMINI', model: GEMINI_DEFAULT_MODEL,
    keyRe: /^[A-Za-z0-9._-]{20,200}$/, keyHint: 'คัดลอกจาก AI Studio (มักขึ้นต้นด้วย AIza)' },
  claude: { label: 'Claude (Anthropic · มีค่าใช้จ่าย)', keyProp: 'ANTHROPIC_API_KEY', modelProp: 'AI_MODEL', model: AI_DEFAULT_MODEL,
    keyRe: /^sk-ant-[0-9A-Za-z_-]{20,200}$/, keyHint: 'ขึ้นต้นด้วย sk-ant-' },
};
const AI_TYPES = ['duplicate', 'food_fee', 'expressway', 'missing_field', 'unusual_count', 'email_mismatch', 'other'];
const AI_MONTH_TYPES = ['unusual_count', 'email_mismatch']; // ชนิดที่ไม่อ้างแถว (rowId "")
const AI_SEVERITY = ['high', 'medium', 'low'];
const AI_TYPE_TEXT = { duplicate: 'ซ้ำ', food_fee: 'ค่าอาหาร / ค่ารถ', expressway: 'สายทาง', missing_field: 'ข้อมูลไม่ครบ',
  unusual_count: 'จำนวนผิดปกติ', email_mismatch: 'อีเมลไม่ตรงชีท', other: 'อื่น ๆ' };
const AI_KIND_TEXT = { accrue: 'File Accrue', clear: 'File Clear' };
const AI_MAX_ANOMALIES = 40;

const AI_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['anomalies', 'summary_th'],
  properties: {
    anomalies: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['rowId', 'type', 'severity', 'message_th'],
        properties: {
          rowId: { type: 'string' },
          type: { type: 'string', enum: AI_TYPES },
          severity: { type: 'string', enum: AI_SEVERITY },
          message_th: { type: 'string' },
        },
      },
    },
    summary_th: { type: 'string' },
  },
};

const AI_SYSTEM = [
  'You review the monthly protection-vehicle (รถคุ้มครอง) usage log of Plan B Media before it is emailed to accounting.',
  'Each row is one stop on an expressway job. Rows are given in sheet order ("order"). A "night" is all rows of the same provider on the same date.',
  '"amount" is the cost the system computed for the row in baht (EXAT amount includes the ค่าอาหาร "fee").',
  'Flag only clear, checkable problems. Do not guess and do not flag anything the rules below allow.',
  '',
  'Rules:',
  '1. duplicate: two or more rows with the same provider, the same date and the same place (ignore spacing and letter case). Flag every row of the group except the first.',
  '2. food_fee (EXAT only): in each night, the row with the lowest "order" must have fee 400 and every other row fee 0. Flag a night with no 400, more than one 400, 400 on a row that is not first, or any fee other than 0 or 400.',
  '   BEM: the first row of each night is the one that bills the night (feeText usually "คิดค่ารถ 1 คืน"); later rows are blank or 0. Flag only a night that bills more than once. Never flag payment status values.',
  '3. expressway: must be exactly ศรีรัช, ฉลองรัช or เฉลิมมหานคร. BEM rows must be ศรีรัช.',
  '4. missing_field: date, place, expressway or jobType is empty.',
  '5. unusual_count: compare this month\'s row count per provider with the previous months given. Flag only when the previous average is at least 5 and this month is more than double or less than half of it. Use rowId "".',
  '6. email_mismatch: when an "email" and "facts" section is given, check that every amount, total and count stated in the email and facts equals what the rows add up to',
  '   (EXAT per expressway: sum of amount; File Clear net = sum of amount − sum of fee). Flag each difference with rowId "" and say both numbers.',
  '7. other: only for something plainly wrong that the rules above do not cover (for example a date outside the month). Use sparingly.',
  '',
  'Write message_th as one short Thai sentence that names the problem and what to check. Write summary_th as 1-3 short Thai sentences;',
  'if nothing is wrong, say that every row passed the checks. Use the exact rowId strings from the input.',
].join('\n');

// AI ล่ม / คนใช้มากชั่วคราว (ไม่ใช่ปัญหากุญแจหรือโควตา) — ลองใหม่ได้
const AI_TRANSIENT_RE = /UNAVAILABLE|high demand|overloaded|\b50[0234]\b|INTERNAL|DEADLINE_EXCEEDED/i;

function aiProvider_() {
  const v = String(PropertiesService.getScriptProperties().getProperty('AI_PROVIDER') || '').trim();
  return AI_PROVIDERS[v] ? v : 'gemini';
}

function aiConfig_(provider) {
  const p = PropertiesService.getScriptProperties();
  const prov = AI_PROVIDERS[provider] ? provider : aiProvider_();
  const P = AI_PROVIDERS[prov];
  const effort = String(p.getProperty('AI_EFFORT') || '').trim().toLowerCase();
  return {
    provider: prov,
    label: P.label,
    key: String(p.getProperty(P.keyProp) || '').trim(),
    enabled: String(p.getProperty('AI_CHECK_ENABLED') || 'true').trim().toLowerCase() !== 'false',
    model: String(p.getProperty(P.modelProp) || '').trim() || P.model,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(effort) >= 0 ? effort : 'low', // Claude: กฎชัดเจน + UrlFetch จำกัด ~60 วินาที
  };
}

/** สถานะสำหรับหน้าเว็บ (ไม่ส่งกุญแจออกไป) */
function aiStatus_() {
  const c = aiConfig_();
  return { provider: c.provider, label: c.label, configured: !!c.key, enabled: c.enabled, model: c.model, health: aiHealth_(c.provider, c.key) };
}

/** แถวของเดือน y/m ที่ส่งให้ AI (เฉพาะฟิลด์ที่จำเป็น) + ยอดที่โค้ดคำนวณ + จำนวนแถว 3 เดือนก่อนหน้า */
function aiRows_(kind, y, m) {
  const keys = kind === 'clear' ? ['exat'] : ['exat', 'bem'];
  const prev = [1, 2, 3].map(k => { const t = new Date(y, m - 1 - k, 1); return t.getFullYear() + '-' + (t.getMonth() + 1); });
  const rates = readRates_();
  const rows = [];
  const history = {};
  keys.forEach(key => {
    const P = key.toUpperCase();
    history[P] = {};
    prev.forEach(k => { history[P][k] = 0; });
    const seen = {};
    const all = logRows_(key).rows;
    const costs = computeCosts_(rates, P, all);
    all.forEach((r, i) => {
      if (!r.has || !r.ym) return;
      const ymk = r.ym.y + '-' + r.ym.m;
      if (ymk in history[P]) history[P][ymk]++;
      if (r.ym.y !== y || r.ym.m !== m) return;
      let id = P + '-' + (r.no || 'แถว' + (i + 1));
      seen[id] = (seen[id] || 0) + 1;
      if (seen[id] > 1) id += '#' + seen[id];
      const c = costs[i] || {};
      const amount = c.cost === '' || c.cost === undefined ? 0 : (Number(c.cost) || 0) + (key === 'exat' ? Number(c.food) || 0 : 0);
      const row = { rowId: id, order: i + 1, provider: P, date: r.iso, expressway: r.expressway, place: r.place, jobType: r.jobType, project: r.project, amount };
      if (key === 'exat') row.fee = r.fee;
      else { row.feeText = r.feeText; row.payment = r.payment; }
      rows.push(row);
    });
  });
  return { rows, history };
}

/** เรียก AI ตามผู้ให้บริการ — คืน { parsed, usage, model } หรือโยนข้อผิดพลาด */
function aiCall_(cfg, system, prompt, schema, maxTokens) {
  const once = () => cfg.provider === 'claude' ? aiCallClaude_(cfg, system, prompt, schema, maxTokens) : aiCallGemini_(cfg, system, prompt, schema, maxTokens);
  try {
    let r;
    try {
      r = once();
    } catch (first) {
      // ผู้ให้บริการล่มชั่วคราว (503 / high demand / overloaded) → รอ 2 วินาทีแล้วลองใหม่ 1 ครั้ง · โควตาเต็ม (429) ไม่ลองซ้ำ
      if (!AI_TRANSIENT_RE.test(String((first && first.message) || first))) throw first;
      Utilities.sleep(2000);
      r = once();
    }
    aiHealthSet_(cfg, 'ok', '', r.model);
    return r;
  } catch (err) {
    const msg = String((err && err.message) || err);
    // มี usage = AI ตอบกลับมาแล้ว (กุญแจใช้ได้) แค่ผลไม่ตรงรูปแบบ
    const state = err && err.usage ? 'ok' : /429|RESOURCE_EXHAUSTED|rate_limit|โควตา/i.test(msg) ? 'limited' : AI_TRANSIENT_RE.test(msg) ? 'busy'
      : /\b(400|401|403|404)\b|API_KEY|PERMISSION_DENIED|UNAUTHENTICATED|authentication|invalid.*key|NOT_FOUND/i.test(msg) ? 'bad' : 'error';
    aiHealthSet_(cfg, state, state === 'ok' ? '' : msg, (err && err.model) || cfg.model);
    throw err;
  }
}

/* ---------- สถานะกุญแจ AI (🟢 ใช้งานได้ / 🟡 โควตาเต็ม / 🔴 ใช้งานไม่ได้ / ⚪ ยังไม่ทดสอบ) — อัปเดตจากการเรียก AI จริงทุกครั้ง ---------- */
function aiKeyTail_(k) { return k ? k.slice(-6) : ''; }

function aiHealthSet_(cfg, state, error, model) {
  try {
    PropertiesService.getScriptProperties().setProperty('AI_HEALTH_' + cfg.provider, JSON.stringify({
      state, at: nowText_(), error: String(error || '').slice(0, 200), model: model || cfg.model, tail: aiKeyTail_(cfg.key),
    }));
  } catch (err) { /* บันทึกสถานะไม่ได้ ไม่กระทบการตรวจ */ }
}

/** สถานะกุญแจของผู้ให้บริการ — เปลี่ยนกุญแจ (แม้ใส่ตรงใน Script Properties) = กลับเป็น "ยังไม่ทดสอบ" */
function aiHealth_(provider, key) {
  if (!key) return { state: 'none' };
  let h = null;
  try { h = JSON.parse(PropertiesService.getScriptProperties().getProperty('AI_HEALTH_' + provider) || 'null'); } catch (err) { h = null; }
  if (!h || h.tail !== aiKeyTail_(key)) return { state: 'unknown' };
  return { state: h.state, at: h.at, error: h.error || '', model: h.model || '' };
}

function aiParseJson_(text, usage, model) {
  const clean = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(clean); } catch (err) { throw Object.assign(new Error('อ่านผล JSON ไม่ได้'), { usage, model }); }
}

/** Claude Messages API — ผลเป็น JSON ตาม schema (structured outputs) */
function aiCallClaude_(cfg, system, prompt, schema, maxTokens) {
  const body = {
    model: cfg.model,
    max_tokens: maxTokens || 16000,
    system,
    output_config: { effort: cfg.effort, format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content: prompt }],
  };
  const headers = { 'x-api-key': cfg.key, 'anthropic-version': AI_API_VERSION };
  if (AI_FALLBACK_MODELS.indexOf(cfg.model) >= 0) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = AI_FALLBACK_BETA;
  }
  const res = UrlFetchApp.fetch(AI_API_URL, {
    method: 'post', contentType: 'application/json', headers, payload: JSON.stringify(body), muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let json = null;
  try { json = JSON.parse(res.getContentText()); } catch (err) { json = null; }
  if (code !== 200 || !json) {
    const msg = json && json.error ? json.error.type + ': ' + json.error.message : 'HTTP ' + code;
    throw new Error((code === 429 ? 'โควตาเต็ม — ' : '') + 'Claude API ' + msg);
  }
  const usage = { input: (json.usage && json.usage.input_tokens) || 0, output: (json.usage && json.usage.output_tokens) || 0 };
  if (json.stop_reason === 'refusal') throw Object.assign(new Error('Claude ปฏิเสธคำขอ (' + ((json.stop_details && json.stop_details.category) || 'refusal') + ')'), { usage, model: json.model });
  if (json.stop_reason === 'max_tokens') throw Object.assign(new Error('คำตอบยาวเกิน max_tokens'), { usage, model: json.model });
  const text = (json.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  return { parsed: aiParseJson_(text, usage, json.model), usage, model: json.model || cfg.model };
}

/** Gemini generateContent — ขอผลเป็น JSON (application/json) และแนบ schema ไว้ในคำสั่ง แล้วโค้ดตรวจผลเองอีกชั้น */
function aiCallGemini_(cfg, system, prompt, schema, maxTokens) {
  const body = {
    systemInstruction: { parts: [{ text: system + '\n\nReply with one JSON object only, matching this JSON Schema:\n' + JSON.stringify(schema) }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', maxOutputTokens: maxTokens || 8192 },
  };
  const res = UrlFetchApp.fetch(GEMINI_API_BASE + encodeURIComponent(cfg.model) + ':generateContent', {
    method: 'post', contentType: 'application/json', headers: { 'x-goog-api-key': cfg.key }, payload: JSON.stringify(body), muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let json = null;
  try { json = JSON.parse(res.getContentText()); } catch (err) { json = null; }
  if (code !== 200 || !json) {
    const msg = json && json.error ? (json.error.status || json.error.code) + ': ' + json.error.message : 'HTTP ' + code;
    throw new Error((code === 429 ? 'โควตาฟรีเต็ม (ลองใหม่ภายหลัง) — ' : '') + 'Gemini API ' + String(msg).slice(0, 200));
  }
  const um = json.usageMetadata || {};
  const usage = { input: um.promptTokenCount || 0, output: um.candidatesTokenCount || 0 };
  const model = json.modelVersion || cfg.model;
  const cand = (json.candidates || [])[0];
  if (!cand) throw Object.assign(new Error('Gemini ไม่ตอบ' + (json.promptFeedback && json.promptFeedback.blockReason ? ' (' + json.promptFeedback.blockReason + ')' : '')), { usage, model });
  if (cand.finishReason === 'MAX_TOKENS') throw Object.assign(new Error('คำตอบยาวเกินกำหนด'), { usage, model });
  const text = ((cand.content && cand.content.parts) || []).map(p => p.text || '').join('');
  return { parsed: aiParseJson_(text, usage, model), usage, model };
}

/** ตรวจผลจาก AI ด้วยโค้ด: ทิ้งรายการที่อ้างแถวที่ไม่มีจริง / ชนิดไม่รู้จัก / ซ้ำ แล้วเติมวันที่และสถานที่จากชีท */
function aiValidate_(parsed, rows) {
  const byId = {};
  rows.forEach(r => { byId[r.rowId] = r; });
  const out = [];
  const seen = {};
  let dropped = 0;
  (Array.isArray(parsed && parsed.anomalies) ? parsed.anomalies : []).forEach(a => {
    const id = String((a && a.rowId) || '').trim();
    const type = AI_TYPES.indexOf(a && a.type) >= 0 ? a.type : '';
    const row = byId[id];
    const monthLevel = !id && AI_MONTH_TYPES.indexOf(type) >= 0;
    const msg = String((a && a.message_th) || '').trim().slice(0, 240);
    const key = id + '|' + type + (monthLevel ? '|' + msg : '');
    if (!type || (!row && !monthLevel) || seen[key]) { dropped++; return; }
    seen[key] = 1;
    out.push({
      rowId: id, type, severity: AI_SEVERITY.indexOf(a.severity) >= 0 ? a.severity : 'medium', message: msg,
      date: row ? row.date : '', place: row ? row.place : '', provider: row ? row.provider : '',
    });
  });
  if (out.length > AI_MAX_ANOMALIES) { dropped += out.length - AI_MAX_ANOMALIES; out.length = AI_MAX_ANOMALIES; }
  return { anomalies: out, dropped, summary: String((parsed && parsed.summary_th) || '').trim().slice(0, 600) };
}

function aiKey_(kind, y, m) { return 'AI_CHECK_' + kind.toUpperCase() + '_' + y + '_' + m; }

/** ผลตรวจล่าสุดของเดือนนั้น (เก็บใน Script Properties) */
function aiLatest_(kind, y, m) {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(aiKey_(kind, y, m)) || 'null'); } catch (err) { return null; }
}

function aiSave_(prop, res, listField) {
  try {
    const keep = Object.assign({}, res);
    let text = JSON.stringify(keep);
    while (text.length > 8500 && keep[listField] && keep[listField].length) { keep[listField] = keep[listField].slice(0, -1); text = JSON.stringify(keep); }
    PropertiesService.getScriptProperties().setProperty(prop, text);
  } catch (err) {
    console.error('save failed ' + prop, err);
  }
}

/**
 * ให้ AI ตรวจรายการเดือน y/m — ไม่โยนข้อผิดพลาดออกไปเสมอ (ไม่ขวางการส่งอีเมล)
 * ctx = { email, facts } (ถ้ามี) → AI ตรวจข้อความอีเมล / ยอดที่จะส่งกับแถวในชีทด้วย
 * คืน { ok, skipped, error, provider, model, at, summary, anomalies, dropped, rows, usage, ms }
 */
function aiCheck_(kind, y, m, by, ctx) {
  const t0 = Date.now();
  const res = { kind, y, m, ok: false, skipped: false, at: nowText_(), anomalies: [], summary: '', dropped: 0, rows: 0 };
  const cfg = aiConfig_();
  res.provider = cfg.provider;
  res.model = cfg.model;
  try {
    if (!cfg.enabled || !cfg.key) {
      res.skipped = true;
      res.error = !cfg.key ? 'ยังไม่ได้ใส่กุญแจ ' + cfg.label + ' (ปุ่ม API KEY)' : 'ปิดใช้งาน (AI_CHECK_ENABLED=false)';
    } else {
      const data = aiRows_(kind, y, m);
      res.rows = data.rows.length;
      if (!data.rows.length) {
        res.skipped = true;
        res.error = 'ไม่มีรายการในเดือนนี้';
      } else {
        ctx = ctx || checkContext_(kind, y, m);
        const prompt = 'ตรวจ ' + AI_KIND_TEXT[kind] + ' เดือน ' + accrueMonthShort_(y, m) + ' (' + y + '-' + String(m).padStart(2, '0') + ')\n' +
          'Row counts in previous months (provider → { "year-month": rows }): ' + JSON.stringify(data.history) + '\n' +
          (ctx.facts ? 'facts (totals the system will send, computed by code): ' + JSON.stringify(ctx.facts) + '\n' : '') +
          (ctx.email ? 'email (text that will be sent to accounting):\n"""\n' + ctx.email + '\n"""\n' : '') +
          'Rows (' + data.rows.length + '):\n' + JSON.stringify(data.rows);
        const r = aiCall_(cfg, AI_SYSTEM, prompt, AI_SCHEMA);
        const v = aiValidate_(r.parsed, data.rows);
        Object.assign(res, { ok: true, model: r.model, usage: r.usage, anomalies: v.anomalies, dropped: v.dropped, summary: v.summary });
      }
    }
  } catch (err) {
    res.error = String((err && err.message) || err).slice(0, 300);
    if (err && err.usage) res.usage = err.usage;
    if (err && err.model) res.model = err.model;
  }
  res.ms = Date.now() - t0;
  try {
    audit_(by || 'system', res.skipped ? 'ai_skipped' : 'ai_check', '', '', {
      kind, y, m, provider: res.provider, model: res.model, ok: res.ok, rows: res.rows, anomalies: res.anomalies.length, dropped: res.dropped,
      input_tokens: (res.usage && res.usage.input) || 0, output_tokens: (res.usage && res.usage.output) || 0, ms: res.ms,
      error: res.error || '',
    });
  } catch (err) {
    console.error('ai audit failed', err);
  }
  if (!res.skipped) aiSave_(aiKey_(kind, y, m), res, 'anomalies');
  return res;
}

/* ---------- ตรวจตัวเลขอีเมล / ไฟล์แนบกับชีทด้วยโค้ด (ก่อนส่งทุกครั้ง) ---------- */

/** อ่านชีทใหม่แล้วสรุปยอดที่จะส่ง + ข้อความอีเมล (ใช้เทียบกับชุดที่สร้างไฟล์ และส่งให้ AI) */
function checkContext_(kind, y, m) {
  const bucket = accrueYear_(y)[m - 1];
  const s = accrueSettings_();
  const props = PropertiesService.getScriptProperties();
  if (kind === 'clear') {
    const data = clearData_(bucket);
    const mail = clearEmail_(y, m, s, data, !!props.getProperty('CLEAR_SENT_' + y + '_' + m));
    return { bucket, data, email: mail.plain, facts: clearFacts_(data) };
  }
  const mail = accrueEmail_(y, m, s, !!props.getProperty('ACCRUE_SENT_' + y + '_' + m), accrueNextNo_(y, m));
  return { bucket, email: mail.plain, facts: accrueFacts_(bucket) };
}

function accrueFacts_(bucket) {
  return { exatRows: bucket.exat.length, exatTotal: bucket.exatTotal, bemNights: bucket.bem.length, bemTotal: bucket.bemTotal };
}

function clearFacts_(data) {
  const byWay = {};
  data.byWay.forEach(w => { byWay[w.way] = { amount: w.amount, food: w.food, net: w.net }; });
  return { rows: data.items.length, amount: data.amount, food: data.food, net: data.net, byWay };
}

function verifyKey_(kind, y, m) { return 'VERIFY_' + kind.toUpperCase() + '_' + y + '_' + m; }

function verifyLatest_(kind, y, m) {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(verifyKey_(kind, y, m)) || 'null'); } catch (err) { return null; }
}

/** อ่านยอดรวมจากไฟล์ที่สร้าง (แถว "รวม") — อ่านไม่ได้คืน null */
function fileTotal_(url, row, col) {
  try {
    const v = SpreadsheetApp.openByUrl(url).getSheets()[0].getRange(row, col).getValue();
    return typeof v === 'number' ? v : null;
  } catch (err) {
    return null;
  }
}

/**
 * เทียบสิ่งที่จะส่งกับชีท: อ่านชีทใหม่อีกรอบ แล้วเทียบยอด จำนวนรายการ ยอดแยกสายทางในอีเมล และยอดรวมในไฟล์แนบ
 * sent = { facts, email, files: [{ label, url, row, col, total }] } — ชุดที่ใช้สร้างไฟล์ / อีเมล
 */
function verifySend_(kind, y, m, sent) {
  const fresh = checkContext_(kind, y, m);
  const checks = [];
  const add = (label, expected, actual) => checks.push({ label, expected, actual, ok: expected === actual });
  const f0 = sent.facts, f1 = fresh.facts;
  if (kind === 'clear') {
    add('จำนวนรายการ EXAT', f1.rows, f0.rows);
    add('ยอดรวม (บาท)', f1.amount, f0.amount);
    add('ค่าอาหาร (บาท)', f1.food, f0.food);
    add('ยอดสั่งจ่ายเช็ค (บาท)', f1.net, f0.net);
    Object.keys(f1.byWay).forEach(w => {
      add(w + ' (บาท)', f1.byWay[w].net, f0.byWay[w] ? f0.byWay[w].net : null);
      if (f1.byWay[w].net) add('อีเมลระบุ ' + w + ' ' + money_(f1.byWay[w].net) + ' บาท', true, sent.email.indexOf(w + ' จำนวน ' + money_(f1.byWay[w].net) + ' บาท') >= 0);
    });
    add('อีเมลระบุยอดรวม ' + money_(f1.net) + ' บาท', true, sent.email.indexOf('รวม ' + money_(f1.net) + ' บาท') >= 0);
  } else {
    add('จำนวนรายการ EXAT', f1.exatRows, f0.exatRows);
    add('ยอด EXAT (บาท)', f1.exatTotal, f0.exatTotal);
    add('จำนวนคืน BEM', f1.bemNights, f0.bemNights);
    add('ยอด BEM (บาท)', f1.bemTotal, f0.bemTotal);
  }
  const notes = [];
  (sent.files || []).forEach(file => {
    const v = fileTotal_(file.url, file.row, file.col);
    if (v === null) notes.push('อ่านยอดรวมในไฟล์ ' + file.label + ' ไม่ได้ — ตรวจจากยอดที่ใช้สร้างไฟล์แทน');
    else add('ยอดรวมในไฟล์ ' + file.label + ' (บาท)', file.total, Math.round(v * 100) / 100);
  });
  const issues = checks.filter(c => !c.ok).map(c => (c.expected === true ? c.label + ' — ไม่พบข้อความนี้ในอีเมล' : c.label + ': ชีท ' + c.expected + ' / ที่จะส่ง ' + c.actual));
  const res = { kind, y, m, at: nowText_(), ok: !issues.length, checks, issues, notes, facts: f1 };
  aiSave_(verifyKey_(kind, y, m), res, 'checks');
  return res;
}

/** ตัวเลขไม่ตรงชีท: บันทึกประวัติ "ระงับการส่ง" + แจ้งผู้ดูแลระบบ แล้วหยุด (ไม่ส่งถึงฝ่ายบัญชี) */
function verifyBlocked_(verify, by, logRow) {
  logAccrue_(logRow.concat(['ระงับการส่ง — ตัวเลขไม่ตรงชีท: ' + verify.issues.join(' · ')]));
  verifyAlertAdmins_(verify, by);
  audit_(by || 'system', 'verify_failed', '', '', { kind: verify.kind, y: verify.y, m: verify.m, issues: verify.issues });
  throw new Error('ระงับการส่ง ' + AI_KIND_TEXT[verify.kind] + ' — ตัวเลขในอีเมล / ไฟล์แนบไม่ตรงกับ Google Sheet: ' + verify.issues.join(' · ') + ' (แจ้งผู้ดูแลระบบแล้ว)');
}

/** ตรวจก่อนส่ง (หน้าเว็บ / ปุ่มให้ AI ตรวจ) — เทียบการอ่านชีทสองรอบ และตัวเลขในอีเมล โดยยังไม่สร้างไฟล์ */
function verifyPreview_(kind, y, m) {
  const first = checkContext_(kind, y, m);
  return verifySend_(kind, y, m, { facts: first.facts, email: first.email, files: [] });
}

/** ตัวเลขไม่ตรงชีท → แจ้งผู้ดูแลระบบ (ระงับการส่งแล้ว) */
function verifyAlertAdmins_(verify, by) {
  try {
    const to = adminNotifyEmails_();
    if (!to.length || MailApp.getRemainingDailyQuota() < to.length) return null;
    const label = AI_KIND_TEXT[verify.kind] + ' เดือน ' + accrueMonthShort_(verify.y, verify.m);
    const subject = '[ระงับการส่ง] ' + label + ' — ตัวเลขในอีเมล / ไฟล์แนบไม่ตรงกับ Google Sheet';
    const body = 'ระบบตรวจก่อนส่งแล้วพบตัวเลขไม่ตรงกับชีท จึงยังไม่ส่ง ' + label + ' ถึงฝ่ายบัญชี\n\n' + verify.issues.map(x => '- ' + x).join('\n') +
      '\n\nตรวจข้อมูลในชีทแล้วกด “ส่งอีเมลตอนนี้” ในระบบอีกครั้ง\n' + appUrl_() + '\n\n— ระบบ Protection Fee (อีเมลอัตโนมัติ)';
    MailApp.sendEmail({ to: to.join(','), subject, body, name: 'Protection Fee' });
    audit_(by || 'system', 'notify_verify_failed', '', '', { kind: verify.kind, y: verify.y, m: verify.m, issues: verify.issues.length });
    return { to };
  } catch (err) {
    console.error('verifyAlertAdmins_ failed', err);
    return null;
  }
}

/** อีเมลผลตรวจถึงผู้ดูแลระบบ (แยกจากอีเมลถึงฝ่ายบัญชี) — ส่งเมื่อ AI ตรวจสำเร็จ ไม่โยนข้อผิดพลาด */
function aiNotifyAdmins_(ai, sentText, by, verify) {
  if (!ai || !ai.ok) return null;
  try {
    const to = adminNotifyEmails_();
    if (!to.length || MailApp.getRemainingDailyQuota() < to.length) return null;
    const label = AI_KIND_TEXT[ai.kind] + ' เดือน ' + accrueMonthShort_(ai.y, ai.m);
    const n = ai.anomalies.length;
    const who = (AI_PROVIDERS[ai.provider] || AI_PROVIDERS.gemini).label;
    const subject = '[ผลตรวจโดย AI] ' + label + (n ? ' — พบ ' + n + ' รายการที่ควรตรวจ' : ' — ไม่พบรายการผิดปกติ');
    const lines = ai.anomalies.map(a => '- ' + (a.rowId || 'ทั้งเดือน') + (a.date ? ' · ' + a.date : '') + (a.place ? ' · ' + a.place : '') +
      ' [' + AI_TYPE_TEXT[a.type] + '] ' + a.message);
    const vText = verify ? 'ตรวจตัวเลขกับ Google Sheet (โค้ด): ' + (verify.ok ? 'ตรงกันทั้ง ' + verify.checks.length + ' รายการ' : 'ไม่ตรง ' + verify.issues.length + ' รายการ') : '';
    const note = 'ยอดเงินและไฟล์ที่ส่งฝ่ายบัญชีคำนวณจากระบบ ไม่ได้มาจาก AI — ผลนี้ใช้ช่วยตรวจทานเท่านั้น';
    const link = appUrl_();
    const plain = 'ผลตรวจโดย AI (' + who + ') — ' + label + '\n' + sentText + '\n' + vText + '\n\n' + (ai.summary || '') + '\n\n' +
      (lines.length ? lines.join('\n') + '\n\n' : '') + note + '\nโมเดล ' + ai.model + ' · ' + ai.at + '\n\nเปิดระบบ: ' + link;
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = '<div style="font-family:Tahoma,sans-serif;font-size:14px;line-height:1.7;color:#14211B">' +
      '<p style="margin:0 0 6px"><b>ผลตรวจโดย AI (' + esc(who) + ')</b> — ' + esc(label) + '</p>' +
      '<p style="margin:0 0 4px;color:#56655D">' + esc(sentText) + '</p>' +
      (vText ? '<p style="margin:0 0 12px;color:' + (verify.ok ? '#0D5C3B' : '#B42318') + '"><b>' + esc(vText) + '</b></p>' : '') +
      '<p style="margin:0 0 12px">' + esc(ai.summary || '') + '</p>' +
      (lines.length ? '<table style="border-collapse:collapse;font-size:13px">' + ai.anomalies.map(a =>
        '<tr><td style="padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">' + esc(a.rowId || 'ทั้งเดือน') + '</td>' +
        '<td style="padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">' + esc(a.date) + '</td>' +
        '<td style="padding:3px 12px 3px 0;vertical-align:top">' + esc(a.place) + '</td>' +
        '<td style="padding:3px 12px 3px 0;white-space:nowrap;vertical-align:top">' + esc(AI_TYPE_TEXT[a.type]) + '</td>' +
        '<td style="padding:3px 0;vertical-align:top">' + esc(a.message) + '</td></tr>').join('') + '</table>' : '') +
      '<p style="margin:16px 0 0;color:#6B7A72;font-size:12px">' + esc(note) + '<br>โมเดล ' + esc(ai.model) + ' · ' + esc(ai.at) +
      ' · <a href="' + esc(link) + '">เปิดระบบ</a></p></div>';
    MailApp.sendEmail({ to: to.join(','), subject, body: plain, htmlBody: html, name: 'Protection Fee' });
    audit_(by || 'system', 'notify_ai', '', '', { kind: ai.kind, y: ai.y, m: ai.m, to: to.join(', '), anomalies: n });
    return { to };
  } catch (err) {
    console.error('aiNotifyAdmins_ failed', err);
    return null;
  }
}

/** ผลย่อสำหรับตอบหน้าเว็บหลังส่งอีเมล */
function aiBrief_(ai) {
  return ai ? { ok: ai.ok, skipped: ai.skipped, count: ai.anomalies.length, error: ai.error || '' } : null;
}

/** ผู้ดูแลระบบกด "ให้ AI ตรวจตอนนี้" ที่หน้า File Accrue / File Clear — ตรวจตัวเลขด้วยโค้ดก่อน แล้วให้ AI ตรวจ */
function aiCheckNow(token, kind, y, m) {
  const user = requireUser_(token, true);
  if (!AI_KIND_TEXT[kind]) throw new Error('ชนิดไม่ถูกต้อง');
  y = Number(y); m = Number(m);
  if (!(m >= 1 && m <= 12) || !(y > 2000)) throw new Error('เดือนไม่ถูกต้อง');
  const verify = verifyPreview_(kind, y, m);
  const ctx = checkContext_(kind, y, m);
  return Object.assign(aiCheck_(kind, y, m, user.username, ctx), { status: aiStatus_(), verify });
}

/* ---------- กุญแจ API (ผู้ดูแลระบบเท่านั้น) ---------- */

function maskKey_(k) { return k ? k.slice(0, 4) + '…' + k.slice(-4) : ''; }

/** ตั้งค่า AI สำหรับหน้าเว็บ — คืนกุญแจแบบปิดบังเท่านั้น */
function getAiSettings(token) {
  requireUser_(token, true);
  const p = PropertiesService.getScriptProperties();
  const providers = {};
  Object.keys(AI_PROVIDERS).forEach(id => {
    const P = AI_PROVIDERS[id];
    const k = String(p.getProperty(P.keyProp) || '').trim();
    providers[id] = { label: P.label, configured: !!k, masked: maskKey_(k), model: String(p.getProperty(P.modelProp) || '').trim() || P.model, hint: P.keyHint, health: aiHealth_(id, k) };
  });
  return { provider: aiProvider_(), enabled: aiConfig_().enabled, autoApprove: aiAutoEnabled_(), autoCap: AI_AUTO_DAILY_CAP, providers };
}

/** บันทึกผู้ให้บริการ / กุญแจใหม่ (เว้นว่าง = ใช้กุญแจเดิม) — AuditLog ไม่เก็บค่ากุญแจ */
function saveAiSettings(token, form) {
  const user = requireUser_(token, true);
  form = form || {};
  const prov = String(form.provider || '');
  if (!AI_PROVIDERS[prov]) throw new Error('กรุณาเลือกผู้ให้บริการ AI');
  const P = AI_PROVIDERS[prov];
  const p = PropertiesService.getScriptProperties();
  const key = String(form.key || '').replace(/\s+/g, '');
  if (key) {
    if (!P.keyRe.test(key)) throw new Error('รูปแบบกุญแจไม่ถูกต้อง — กุญแจ ' + P.label + ' ' + P.keyHint);
    p.setProperty(P.keyProp, key);
  }
  p.setProperty('AI_PROVIDER', prov);
  if (form.enabled !== undefined) p.setProperty('AI_CHECK_ENABLED', form.enabled === false || form.enabled === 'false' ? 'false' : 'true');
  if (form.autoApprove !== undefined) p.setProperty(AI_AUTO_PROP, form.autoApprove === false || form.autoApprove === 'false' ? 'false' : 'true');
  audit_(user.username, 'ai_settings', '', '', { provider: prov, keyChanged: !!key, enabled: aiConfig_().enabled, autoApprove: aiAutoEnabled_() });
  return getAiSettings(token);
}

function deleteAiKey(token, provider) {
  const user = requireUser_(token, true);
  const P = AI_PROVIDERS[provider];
  if (!P) throw new Error('ผู้ให้บริการไม่ถูกต้อง');
  PropertiesService.getScriptProperties().deleteProperty(P.keyProp);
  audit_(user.username, 'ai_key_deleted', '', '', { provider });
  return getAiSettings(token);
}

const AI_TEST_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['ok', 'reply_th'],
  properties: { ok: { type: 'boolean' }, reply_th: { type: 'string' } },
};

/** ทดสอบกุญแจด้วยคำขอสั้น ๆ หนึ่งครั้ง */
function testAiKey(token, provider) {
  const user = requireUser_(token, true);
  const cfg = aiConfig_(provider);
  if (!cfg.key) throw new Error('ยังไม่ได้ใส่กุญแจ ' + cfg.label);
  const t0 = Date.now();
  const out = { provider: cfg.provider, model: cfg.model, ok: false };
  try {
    const r = aiCall_(cfg, 'You are a connection test. Set ok to true and reply_th to a short Thai greeting.', 'ทดสอบการเชื่อมต่อ', AI_TEST_SCHEMA, 2048);
    out.ok = r.parsed && r.parsed.ok === true;
    out.reply = String((r.parsed && r.parsed.reply_th) || '').slice(0, 120);
    out.model = r.model;
    out.usage = r.usage;
    if (!out.ok) out.error = 'คำตอบไม่ตรงรูปแบบที่ขอ';
  } catch (err) {
    out.error = String((err && err.message) || err).slice(0, 300);
  }
  out.ms = Date.now() - t0;
  audit_(user.username, 'ai_key_test', '', '', { provider: out.provider, model: out.model, ok: out.ok, ms: out.ms, error: out.error || '' });
  return out;
}

/* ---------- ตรวจการกรอกการจองด้วย AI (คำแนะนำเท่านั้น ไม่ขวางการจอง) ---------- */

const BOOKING_AI_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['warnings', 'summary_th'],
  properties: {
    warnings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['field', 'message_th'],
        properties: { field: { type: 'string', enum: ['jobType', 'places', 'time', 'meetingPoint', 'note', 'other'] }, message_th: { type: 'string' } },
      },
    },
    summary_th: { type: 'string' },
  },
};

const BOOKING_AI_SYSTEM = [
  'You check one protection-vehicle (รถคุ้มครอง) booking form of Plan B Media for data-entry mistakes before an admin approves it.',
  'Places marked inDatabase=false were typed by hand. Look for: a typed place that looks like a misspelling of a database place or is not a road / toll / sign location,',
  'a place that belongs to the other provider (owner differs from provider), a time that is not a valid time, a job type or note that contradicts the places or provider,',
  'and text that looks unfinished or garbled. Do not comment on style. Return at most 5 warnings; return none when the form looks fine.',
  'Write message_th as one short polite Thai sentence that says what to check.',
].join('\n');

/** ลบข้อมูลที่ระบุตัวบุคคลออกจากข้อความอิสระก่อนส่งให้ AI */
function maskPersonal_(s) {
  return String(s || '').replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[อีเมล]').replace(/\+?\d[\d\-\s]{6,}\d/g, '[เบอร์]').slice(0, 500);
}

/** หน้าเว็บเรียกหลังบันทึกการจอง (เบื้องหลัง) — คืนคำแนะนำ ถ้า AI ไม่พร้อม / โควตาหมด คืนว่าง */
function aiReviewBooking(token, id) {
  const user = requireUser_(token);
  const b = readBookings_(bookingsSheet_(false)).find(x => x.id === String(id || ''));
  if (!b || (b.requestedBy !== user.username && user.role !== 'admin')) throw new Error('ไม่พบการจองนี้');
  const cfg = aiConfig_();
  const out = { ok: false, skipped: false, warnings: [], summary: '' };
  if (!cfg.enabled || !cfg.key) return Object.assign(out, { skipped: true });
  const t0 = Date.now();
  try {
    const locs = sharedAppData_().locations;
    const types = placeTypesOf_(b);
    const places = placeLines_(b.places).map((p, i) => {
      const np = norm_(p);
      const loc = locs.find(l => norm_(l.area) === np || (l.code && norm_(l.code) === np));
      return { place: p, inDatabase: !!loc, owner: loc ? (/^BEM/i.test(loc.operator) || /BECL|BEM/i.test(loc.mediaSite) ? 'BEM' : 'EXAT') : '',
        dbExpressway: loc ? loc.expressway : '', mediaType: types[i] || '' };
    });
    const form = { provider: b.provider, date: b.date, time: b.time, expressway: b.expressway, meetingPoint: b.meetingPoint,
      jobType: b.jobType, places, note: maskPersonal_(b.note) };
    const r = aiCall_(cfg, BOOKING_AI_SYSTEM, 'Booking form (JSON):\n' + JSON.stringify(form), BOOKING_AI_SCHEMA, 2048);
    out.ok = true;
    out.warnings = (Array.isArray(r.parsed && r.parsed.warnings) ? r.parsed.warnings : []).slice(0, 5)
      .map(w => ({ field: String(w.field || 'other'), message: String(w.message_th || '').trim().slice(0, 200) })).filter(w => w.message);
    out.summary = String((r.parsed && r.parsed.summary_th) || '').slice(0, 300);
    out.usage = r.usage;
    out.model = r.model;
  } catch (err) {
    out.error = String((err && err.message) || err).slice(0, 300);
  }
  try {
    audit_(user.username, 'ai_check', BOOKING_SHEET, b.row, { kind: 'booking', id: b.id, provider: cfg.provider, model: out.model || cfg.model, ok: out.ok,
      warnings: out.warnings.length, input_tokens: (out.usage && out.usage.input) || 0, output_tokens: (out.usage && out.usage.output) || 0,
      ms: Date.now() - t0, error: out.error || '' });
  } catch (err) {
    console.error('ai audit failed', err);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* AI เป็นแกนของการจอง                                                  */
/*  (1) aiIntakeBooking — ผู้ใช้วางข้อความสั่งงาน (แบบที่เคยส่งในแชต) → AI แปลงเป็นร่างการจอง      */
/*      โค้ดจับคู่จุดกับฐานข้อมูลป้าย / ตรวจเจ้าของจุด / วันที่ แล้วให้ผู้ใช้ตรวจก่อนส่ง            */
/*  (2) aiDecideBooking_ — ทุกการจองที่รออนุมัติ AI เป็นผู้พิจารณาก่อน:                           */
/*      ผ่านกฎของโค้ดทุกข้อ (aiGuard_) + AI ประเมินว่าความเสี่ยงต่ำ = อนุมัติเอง และบันทึกลงตาราง     */
/*      ไม่ผ่าน = ส่งให้ผู้ดูแลระบบพร้อมเหตุผล · ยอดเงินยังคำนวณด้วยโค้ดเสมอ                        */
/*  ไม่มี AI (ปิด / ไม่มีกุญแจ / ล่ม) = กรอกฟอร์มเอง และทุกการจองรอผู้ดูแลระบบอนุมัติแบบเดิม        */
/* ------------------------------------------------------------------ */

const AI_AUTO_PROP = 'AI_AUTO_APPROVE'; // 'false' = ปิดการอนุมัติอัตโนมัติ (ค่าเริ่มต้นเปิด เมื่อมีกุญแจ AI)
const AI_AUTO_COUNT_PROP = 'AI_AUTO_COUNT'; // { day, n } — นับการอนุมัติอัตโนมัติของวันนี้
const AI_AUTO_DAILY_CAP = 15; // อนุมัติอัตโนมัติได้วันละไม่เกิน (กันระบบอนุมัติเกินปกติ)
const AI_AUTO_MAX_PLACES = 10;
const AI_AUTO_MAX_DAYS_AHEAD = 60;
const AI_REVIEWER = { username: 'ai', fullName: 'AI (อนุมัติอัตโนมัติ)', role: 'admin', status: 'active' };

function aiAutoEnabled_() {
  return String(PropertiesService.getScriptProperties().getProperty(AI_AUTO_PROP) || 'true').trim().toLowerCase() !== 'false';
}

/** ผลพิจารณาของ AI ที่เก็บในการจอง — อ่านไม่ได้ / ไม่มี = null */
function aiDecisionOf_(b) {
  if (!b || !b.aiDecision) return null;
  try {
    const d = JSON.parse(b.aiDecision);
    return { at: String(d.at || ''), result: String(d.result || ''), risk: String(d.risk || ''), summary: String(d.summary || ''),
      reasons: Array.isArray(d.reasons) ? d.reasons.map(String) : [], model: String(d.model || '') };
  } catch (err) {
    return null;
  }
}

/** ส่วนที่หน้าเว็บใช้แสดงผล */
function aiOut_(ai) {
  return { skipped: !!ai.skipped, decided: !!ai.decided, auto: !!ai.auto, risk: ai.risk || '', summary: ai.summary || '',
    reasons: (ai.guard || []).concat(ai.reasons || []).slice(0, 6), error: ai.error || '' };
}

/** ฐานข้อมูลป้ายแบบย่อสำหรับ AI (id = L1, L2 …) */
function aiCatalog_(locs) {
  return locs.filter(l => l.area).map((l, i) => ({ id: 'L' + (i + 1), loc: l,
    row: { id: 'L' + (i + 1), code: l.code || '', area: l.area, expressway: l.expressway || '', owner: locOwner_(l), mediaType: locMediaType_(l), meetingPoint: l.meetingPoint || '' } }));
}

/** จุดในฐานข้อมูลป้าย — รับทั้งชื่อเต็ม ("6.2 ถนนเอกมัย…") เลขป้าย ("6.2") และชื่อที่ไม่มีเลขป้ายนำหน้า (ชื่อจากประวัติตาราง EXAT / BEM) */
function locByPlace_(locs, p) {
  const np = norm_(p);
  if (!np) return null;
  const bare = a => norm_(String(a || '').replace(/^\s*\d+(\.\d+)*\s+/, ''));
  // เลขล้วนจากชีต (เช่น "25") ใช้ได้เมื่อมีป้ายเดียวที่ใช้เลขนี้ — "1"–"8" มีทั้ง Mainline และด่าน จึงไม่เดา
  const bySheet = locs.filter(l => l.sheetCode && l.sheetCode !== l.code && norm_(l.sheetCode) === np);
  return locs.find(l => norm_(l.area) === np || (l.code && norm_(l.code) === np)) ||
    locs.find(l => /^\s*\d/.test(l.area || '') && bare(l.area) === np) || (bySheet.length === 1 ? bySheet[0] : null);
}

/* ---------- (1) รับงานจากข้อความ ---------- */

const INTAKE_AI_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['date', 'time', 'provider', 'expressway', 'meetingPoint', 'jobCategory', 'jobDetail', 'places', 'note', 'questions_th', 'summary_th'],
  properties: {
    date: { type: 'string' },
    time: { type: 'string' },
    provider: { type: 'string', enum: ['EXAT', 'BEM', ''] },
    expressway: { type: 'string', enum: EXPRESSWAYS.concat(['']) },
    meetingPoint: { type: 'string' },
    jobCategory: { type: 'string', enum: JOB_CATEGORIES.concat([JOB_OTHER, '']) },
    jobDetail: { type: 'string' },
    places: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['id', 'text'], properties: { id: { type: 'string' }, text: { type: 'string' } } },
    },
    note: { type: 'string' },
    questions_th: { type: 'array', items: { type: 'string' } },
    summary_th: { type: 'string' },
  },
};

const INTAKE_AI_SYSTEM = [
  'You turn a Thai work-order message (the kind staff used to send in a chat) into a booking for a protection vehicle (รถคุ้มครอง) of Plan B Media,',
  'which escorts crews working on advertising signs on Bangkok expressways at night. Fill the booking fields from the message only — never invent facts.',
  'date: ISO YYYY-MM-DD. Resolve relative words (คืนนี้ = today, พรุ่งนี้ = tomorrow, วันศุกร์นี้ …) from the given today date. Work that starts after midnight',
  '("ตี 1 คืนวันศุกร์") belongs to the evening date the crew calls that night. Use "" when no date is given.',
  'time: format "HH.MM น." (e.g. "22.00 น.", "00.30 น."); "" when not given.',
  'places: one item per sign the crew goes to, in the order written. id = the catalog id whose code or area matches (codes look like "6.2", "3.1");',
  'text = the words used in the message. When a sign is not in the catalog use id "" — do not guess an id.',
  'provider: EXAT or BEM only when the message says so, otherwise "". expressway / meetingPoint: only when stated (meetingPoint may also come from the catalog later).',
  'jobCategory: pick from the enum by meaning (ติดตั้ง/เปลี่ยนป้าย/สินค้า = งานติดตั้งสินค้า, ตรวจโครงสร้าง = งานตรวจสอบโครงสร้างประจำปี, ไฟ/ไฟฟ้า = งานตรวจสอบระบบไฟฟ้า).',
  'jobDetail: the customer / product / campaign words only (e.g. "COM7 (Studio7)"), "" if none. note: other useful instructions (e.g. ต้องการรถ 2 คัน).',
  'Names, phone numbers and e-mails were removed as [ชื่อ] [เบอร์] [อีเมล]; never put them anywhere.',
  'questions_th: short Thai questions for anything required that is missing or unclear (date, places, job). summary_th: one short Thai sentence of what you understood.',
].join('\n');

/** ผู้ใช้วางข้อความสั่งงาน → ร่างการจองที่โค้ดตรวจแล้ว (ยังไม่บันทึก) */
function aiIntakeBooking(token, text) {
  const user = requireUser_(token);
  const raw = String(text || '').trim();
  if (raw.length < 6) throw new Error('กรุณาวางข้อความสั่งงานก่อน เช่น “คืนพรุ่งนี้ 22.00 ติดตั้ง COM7 จุด 6.2 และ 3.1”');
  if (raw.length > 3000) throw new Error('ข้อความยาวเกินไป (สูงสุด 3,000 ตัวอักษร)');
  const cfg = aiConfig_();
  if (!cfg.enabled || !cfg.key) throw new Error('AI ยังไม่พร้อมใช้งาน — กรอกฟอร์มด้านล่างเองได้ตามปกติ');
  const t0 = Date.now();
  const phone = (raw.match(/(?:\+?66|0)\d[\d\-\s]{7,11}\d/) || [''])[0].replace(/\s+/g, '');
  const masked = raw.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[อีเมล]').replace(/\+?\d[\d\-\s]{7,}\d/g, '[เบอร์]').replace(/(คุณ|พี่|น้อง|นาย|นาง|นางสาว)\s*[ก-๙A-Za-z]+/g, '[ชื่อ]');
  const locs = sharedAppData_().locations;
  const catalog = aiCatalog_(locs);
  const today = todayIso_();
  const weekday = Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'EEEE');
  const prompt = 'Today: ' + today + ' (' + weekday + ', Asia/Bangkok)\n\nSign catalog (JSON):\n' + JSON.stringify(catalog.map(c => c.row)) +
    '\n\nWork-order message:\n' + masked;
  let res = null;
  let error = '';
  try {
    res = aiCall_(cfg, INTAKE_AI_SYSTEM, prompt, INTAKE_AI_SCHEMA, 2048);
  } catch (err) {
    error = String((err && err.message) || err).slice(0, 300);
  }
  const draft = res ? intakeDraft_(res.parsed, catalog, phone, today) : null;
  try {
    audit_(user.username, 'ai_intake', BOOKING_SHEET, '', { provider: cfg.provider, model: (res && res.model) || cfg.model, ok: !!draft, chars: raw.length,
      places: draft ? draft.places.length : 0, matched: draft ? draft.places.filter(p => p.inDatabase).length : 0, warnings: draft ? draft.warnings.length : 0,
      input_tokens: (res && res.usage && res.usage.input) || 0, output_tokens: (res && res.usage && res.usage.output) || 0, ms: Date.now() - t0, error });
  } catch (err) {
    console.error('ai intake audit failed', err);
  }
  if (!draft) throw new Error('AI อ่านข้อความไม่สำเร็จ (' + error + ') — กรอกฟอร์มเองได้ตามปกติ');
  draft.model = res.model;
  draft.ms = Date.now() - t0;
  return draft;
}

/** ตรวจผลจาก AI ด้วยโค้ด: จุดต้องมีในฐานข้อมูลป้ายจริง เจ้าของจุดตรงกับ EXAT/BEM วันที่ถูกต้อง — ที่ผิดแจ้งเป็นคำเตือน */
function intakeDraft_(p, catalog, phone, today) {
  p = p || {};
  const byId = {};
  catalog.forEach(c => { byId[c.id] = c.loc; });
  const warnings = [];
  const seen = {};
  let places = (Array.isArray(p.places) ? p.places : []).map(x => {
    const loc = byId[String((x && x.id) || '').trim()] || null;
    const typed = String((x && x.text) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return loc ? { place: loc.area, type: locMediaType_(loc), inDatabase: true, loc } : typed ? { place: typed, type: '', inDatabase: false, loc: null } : null;
  }).filter(x => x && !seen[norm_(x.place)] && (seen[norm_(x.place)] = true));
  // EXAT / BEM: ตามข้อความ ถ้าไม่ระบุ ใช้ EXAT (รถ EXAT ใช้ได้ทุกสายทาง · BEM เฉพาะศรีรัช)
  let provider = p.provider === 'EXAT' || p.provider === 'BEM' ? p.provider : 'EXAT';
  places = places.filter(x => {
    if (!x.loc || placeAllowed_(x.loc, provider)) return true;
    warnings.push(placeRuleText_(x.loc, provider) + ' จึงไม่ได้ใส่ให้');
    return false;
  });
  places.filter(x => !x.inDatabase).forEach(x => warnings.push('“' + x.place + '” ไม่พบในฐานข้อมูลป้าย — ตรวจชื่อจุดก่อนส่ง'));
  let date = /^\d{4}-\d{2}-\d{2}$/.test(String(p.date || '')) ? String(p.date) : '';
  if (date) {
    try { parseDate_(date); } catch (err) { date = ''; }
  }
  if (date && date < today) warnings.push('วันที่ ' + date + ' ผ่านมาแล้ว — ตรวจวันที่อีกครั้ง');
  const first = places.find(x => x.loc);
  let expressway = validExpressway_(p.expressway) || (first ? validExpressway_(first.loc.expressway) : '');
  if (provider === 'BEM') expressway = BEM_EXPRESSWAY;
  const meetingPoint = String(p.meetingPoint || '').trim().slice(0, 120) || (first ? String(first.loc.meetingPoint || '').trim() : '');
  const cat = JOB_CATEGORIES.indexOf(p.jobCategory) >= 0 || p.jobCategory === JOB_OTHER ? p.jobCategory : '';
  const detail = String(p.jobDetail || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const time = /^\d{1,2}[.:]\d{2}/.test(String(p.time || '').trim()) ? String(p.time).trim().replace(':', '.').replace(/\s*น\.?$/, '') + ' น.' : '';
  const questions = (Array.isArray(p.questions_th) ? p.questions_th : []).map(q => String(q || '').trim().slice(0, 160)).filter(Boolean).slice(0, 4);
  if (!date) questions.unshift('วันที่ใช้รถคุ้มครองคือวันไหน?');
  if (!places.length) questions.unshift('ไปจุดไหนบ้าง (เลขป้าย เช่น 6.2)?');
  return {
    date, time, provider, expressway, meetingPoint,
    jobCategory: cat, jobDetail: detail, jobType: cat ? composeJobType_(cat, detail) : detail,
    mediaType: (first && locMediaType_(first.loc)) || 'Flyover 2.0',
    places: places.map(x => ({ place: x.place, type: x.type, inDatabase: x.inDatabase })),
    phone, note: String(p.note || '').trim().slice(0, 300),
    warnings: warnings.slice(0, 6), questions: uniq_(questions).slice(0, 4), summary: String(p.summary_th || '').trim().slice(0, 300),
  };
}

/* ---------- (2) AI พิจารณาอนุมัติ ---------- */

const DECIDE_AI_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['decision', 'risk', 'reasons_th', 'summary_th'],
  properties: {
    decision: { type: 'string', enum: ['approve', 'escalate'] },
    risk: { type: 'string', enum: ['low', 'medium', 'high'] },
    reasons_th: { type: 'array', items: { type: 'string' } },
    summary_th: { type: 'string' },
  },
};

const DECIDE_AI_SYSTEM = [
  'You are the dispatcher who reviews protection-vehicle (รถคุ้มครอง) bookings of Plan B Media before the vehicle is requested from EXAT or BEM.',
  'Crews install products on, or inspect, advertising signs on Bangkok expressways, normally at night (about 21.00–05.00 น.). Approve routine bookings yourself;',
  'escalate to a human admin when anything needs judgement. Escalate when: the job type does not fit the places or media types; the note asks for something unusual',
  '(extra vehicles, daytime work, special permission, urgent same-day change, a complaint); the time is outside the night window or unclear;',
  'the same night already has many bookings on the same expressway for this provider (sameNight); the requester has many recent cancellations;',
  'an edit removes or moves places already written to the cost table (logged); the text looks unfinished, garbled or like a test; codeChecks lists problems.',
  'Money is calculated by code, never by you. Use risk "low" only when you would approve without hesitation.',
  'reasons_th: up to 4 short Thai sentences, each naming one concrete thing the admin should check (empty when approving). summary_th: one short Thai sentence.',
].join('\n');

/** กฎของโค้ด — ทุกข้อต้องผ่าน AI ถึงอนุมัติเองได้ (คืนรายการเหตุผลที่ไม่ผ่าน) */
function aiGuard_(b, all, locs) {
  const out = [];
  const today = todayIso_();
  if (b.status !== 'pending') out.push('สถานะไม่ใช่รออนุมัติ');
  if (b.date < today) out.push('วันที่ใช้รถผ่านมาแล้ว');
  const limit = new Date(); limit.setDate(limit.getDate() + AI_AUTO_MAX_DAYS_AHEAD);
  if (b.date > Utilities.formatDate(limit, CONFIG.TIMEZONE, 'yyyy-MM-dd')) out.push('จองล่วงหน้าเกิน ' + AI_AUTO_MAX_DAYS_AHEAD + ' วัน');
  const places = placeLines_(b.places);
  if (places.length > AI_AUTO_MAX_PLACES) out.push('จุดที่ไปมากกว่า ' + AI_AUTO_MAX_PLACES + ' จุด');
  const typed = places.filter(p => !locByPlace_(locs, p));
  if (typed.length) out.push('มีจุดที่พิมพ์เอง ไม่อยู่ในฐานข้อมูลป้าย: ' + typed.slice(0, 3).join(', '));
  const wrong = places.map(p => locByPlace_(locs, p)).filter(l => l && !placeAllowed_(l, b.provider));
  if (wrong.length) out.push('มีจุดที่ใช้รถ ' + b.provider + ' ไม่ได้: ' + wrong[0].area);
  const mine = {};
  places.forEach(p => { mine[norm_(p)] = true; });
  const dup = all.find(x => x.id !== b.id && x.status !== 'cancelled' && x.status !== 'rejected' && x.date === b.date && placeLines_(x.places).some(p => mine[norm_(p)]));
  if (dup) out.push('วันเดียวกันมีการจองไปจุดเดียวกันอยู่แล้ว (' + (dup.jobType || dup.title) + ')');
  if (b.loggedRows && placeLines_(b.removedPlaces).length) out.push('มีการเอาจุดที่บันทึกลงตารางแล้วออก');
  if (aiAutoCount_().n >= AI_AUTO_DAILY_CAP) out.push('วันนี้ AI อนุมัติอัตโนมัติครบ ' + AI_AUTO_DAILY_CAP + ' รายการแล้ว');
  return out;
}

function aiAutoCount_() {
  const day = todayIso_();
  let c = null;
  try { c = JSON.parse(PropertiesService.getScriptProperties().getProperty(AI_AUTO_COUNT_PROP) || 'null'); } catch (err) { c = null; }
  return c && c.day === day ? { day, n: Number(c.n) || 0 } : { day, n: 0 };
}

function aiAutoBump_() {
  const c = aiAutoCount_();
  c.n += 1;
  PropertiesService.getScriptProperties().setProperty(AI_AUTO_COUNT_PROP, JSON.stringify(c));
}

/** ข้อมูลที่ส่งให้ AI พิจารณา — ไม่มีชื่อ เบอร์ อีเมลของใคร */
function aiDecideInput_(b, all, locs, guard) {
  const types = placeTypesOf_(b);
  const logged = {};
  loggedPlaces_(b).forEach(p => { logged[norm_(p)] = (logged[norm_(p)] || 0) + 1; });
  const places = placeLines_(b.places).map((p, i) => {
    const loc = locByPlace_(locs, p);
    const k = norm_(p);
    const isLogged = logged[k] > 0 && logged[k]--;
    return { place: p, inDatabase: !!loc, owner: loc ? locOwner_(loc) : '', expressway: loc ? loc.expressway : '', mediaType: types[i] || '', logged: !!isLogged };
  });
  const night = all.filter(x => x.id !== b.id && x.status !== 'cancelled' && x.status !== 'rejected' && x.date === b.date);
  const since = new Date(); since.setDate(since.getDate() - 60);
  const sinceIso = Utilities.formatDate(since, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const hist = all.filter(x => x.id !== b.id && x.requestedBy === b.requestedBy && x.date >= sinceIso);
  return {
    kind: b.changeFrom ? (pendingMove_(b) ? 'date move of an approved booking' : 'edit of an approved booking') : b.reviewedBy ? 'resubmitted after rejection' : 'new booking',
    provider: b.provider, date: b.date, weekday: Utilities.formatDate(parseDate_(b.date), CONFIG.TIMEZONE, 'EEEE'), time: b.time,
    expressway: b.expressway, meetingPoint: b.meetingPoint, jobType: b.jobType, jobCategory: b.jobCategory || jobCategoryOf_(b.jobType),
    places, note: maskPersonal_(b.note), changes: b.changeFrom ? fieldChanges_(b) : [],
    removedLoggedPlaces: placeLines_(b.removedPlaces), addedPlaces: placeLines_(b.addedPlaces),
    sameNight: { bookings: night.length, sameProvider: night.filter(x => x.provider === b.provider).length,
      sameExpressway: night.filter(x => x.provider === b.provider && x.expressway && x.expressway === b.expressway).length },
    requesterLast60Days: { approved: hist.filter(x => x.status === 'approved').length, cancelled: hist.filter(x => x.status === 'cancelled').length,
      rejected: hist.filter(x => x.status === 'rejected').length },
    codeChecks: guard,
  };
}

/**
 * AI พิจารณาการจองที่รออนุมัติ → { skipped, decided, auto, risk, reasons, summary, guard, result }
 * auto = อนุมัติแล้ว (result = ผลจาก reviewBookingAs_) · ไม่ auto = รอผู้ดูแลระบบ (บันทึกเหตุผลไว้ในการจอง)
 */
function aiDecideBooking_(id) {
  const out = { skipped: false, decided: false, auto: false, risk: '', reasons: [], summary: '', guard: [], result: null, error: '' };
  const cfg = aiConfig_();
  if (!aiAutoEnabled_() || !cfg.enabled || !cfg.key) return Object.assign(out, { skipped: true });
  const t0 = Date.now();
  const sh = bookingsSheet_();
  const all = readBookings_(sh);
  const b = all.find(x => x.id === String(id || ''));
  if (!b || b.status !== 'pending') return Object.assign(out, { skipped: true });
  const locs = sharedAppData_().locations;
  out.guard = aiGuard_(b, all, locs);
  let usage = null;
  let model = cfg.model;
  try {
    const r = aiCall_(cfg, DECIDE_AI_SYSTEM, 'Booking to review (JSON):\n' + JSON.stringify(aiDecideInput_(b, all, locs, out.guard)), DECIDE_AI_SCHEMA, 1024);
    const p = r.parsed || {};
    usage = r.usage;
    model = r.model;
    out.decided = true;
    out.risk = ['low', 'medium', 'high'].indexOf(p.risk) >= 0 ? p.risk : 'high';
    out.reasons = (Array.isArray(p.reasons_th) ? p.reasons_th : []).map(x => String(x || '').trim().slice(0, 200)).filter(Boolean).slice(0, 4);
    out.summary = String(p.summary_th || '').trim().slice(0, 300);
    out.auto = p.decision === 'approve' && out.risk === 'low' && !out.guard.length;
    if (!out.auto && p.decision === 'approve' && !out.reasons.length && !out.guard.length) out.reasons = ['AI ประเมินความเสี่ยงระดับ' + ({ medium: 'กลาง', high: 'สูง' }[out.risk] || out.risk) + ' — ให้ผู้ดูแลระบบตรวจ'];
  } catch (err) {
    out.error = String((err && err.message) || err).slice(0, 300);
  }
  const rec = { at: nowText_(), result: out.auto ? 'approved' : out.decided ? 'escalated' : 'error', risk: out.risk,
    reasons: out.guard.concat(out.reasons).slice(0, 6), summary: out.summary || (out.error ? 'AI ไม่ตอบ — รอผู้ดูแลระบบ' : ''), model };
  withLock_(() => {
    const cur = readBookings_(sh).find(x => x.id === b.id);
    if (cur) { cur.aiDecision = JSON.stringify(rec); writeBooking_(sh, cur.row, cur); }
  });
  if (out.auto) {
    try {
      out.result = reviewBookingAs_(AI_REVIEWER, b.id, 'approved', 'อนุมัติโดย AI' + (out.summary ? ' — ' + out.summary : ''), true);
      if (out.result) aiAutoBump_(); else out.auto = false;
    } catch (err) {
      out.auto = false;
      out.error = 'อนุมัติอัตโนมัติไม่สำเร็จ: ' + String((err && err.message) || err).slice(0, 250);
    }
  }
  try {
    audit_(AI_REVIEWER.username, 'ai_decision', BOOKING_SHEET, b.row, { id: b.id, result: out.auto ? 'approved' : rec.result, risk: out.risk,
      guard: out.guard.length, reasons: rec.reasons.join(' | ').slice(0, 400), provider: cfg.provider, model,
      input_tokens: (usage && usage.input) || 0, output_tokens: (usage && usage.output) || 0, ms: Date.now() - t0, error: out.error });
  } catch (err) {
    console.error('ai decision audit failed', err);
  }
  return out;
}

/** รันจากตัวแก้ไข: ทดสอบ AI กับข้อมูลจริงหนึ่งเดือน (ค่าเริ่มต้น ส.ค. 2569) — ไม่ส่งอีเมล */
function testAiCheck() {
  const res = aiCheck_('accrue', 2026, 8, 'test');
  console.log(JSON.stringify({ ok: res.ok, skipped: res.skipped, error: res.error, provider: res.provider, model: res.model, rows: res.rows,
    usage: res.usage, ms: res.ms, dropped: res.dropped, summary: res.summary, anomalies: res.anomalies }, null, 1));
}

/* ------------------------------------------------------------------ */
/* วันหยุดนักขัตฤกษ์ — เก็บในแท็บ "วันหยุดนักขัตฤกษ์" (แก้ไข/เพิ่มได้จากหน้า ตารางจอง โดยผู้ดูแลระบบ) */
/* ------------------------------------------------------------------ */

const HOLIDAY_SHEET = 'วันหยุดนักขัตฤกษ์';
const HOLIDAY_HEADERS = ['วันที่', 'ชื่อวันหยุด', 'ประเภท', 'ที่มา'];
const HOLIDAY_TYPES = ['วันหยุด', 'ชดเชย', 'พิเศษ', 'บริษัท']; // บริษัท = วันหยุดของบริษัท (คำสั่งบริษัท)
const BOT_2569 = 'ประกาศ ธปท. ที่ 31/2568 (วันหยุดสถาบันการเงิน ปี 2569)';
const BOT_2570 = 'ประกาศ ธปท. ที่ 37/2569 (วันหยุดสถาบันการเงิน ปี 2570)';
const BOT_WEEKEND = ' — ตรงวันหยุดสุดสัปดาห์ (ระบุในวันชดเชยของประกาศ)';
// ที่มา: หน้า "วันหยุดของสถาบันการเงิน" ของธนาคารแห่งประเทศไทย (bot.or.th) ตรวจเมื่อ 21 ต.ค. 2569
const HOLIDAY_SEED = [
  ['2026-01-01', 'วันขึ้นปีใหม่', 'วันหยุด', BOT_2569],
  ['2026-01-02', 'วันหยุดพิเศษ (เพิ่มเป็นกรณีพิเศษ)', 'พิเศษ', BOT_2569],
  ['2026-03-03', 'วันมาฆบูชา', 'วันหยุด', BOT_2569],
  ['2026-04-06', 'วันจักรี', 'วันหยุด', BOT_2569],
  ['2026-04-13', 'วันสงกรานต์', 'วันหยุด', BOT_2569],
  ['2026-04-14', 'วันสงกรานต์', 'วันหยุด', BOT_2569],
  ['2026-04-15', 'วันสงกรานต์', 'วันหยุด', BOT_2569],
  ['2026-05-01', 'วันแรงงานแห่งชาติ', 'วันหยุด', BOT_2569],
  ['2026-05-04', 'วันฉัตรมงคล', 'วันหยุด', BOT_2569],
  ['2026-05-31', 'วันวิสาขบูชา', 'วันหยุด', BOT_2569 + BOT_WEEKEND],
  ['2026-06-01', 'ชดเชยวันวิสาขบูชา', 'ชดเชย', BOT_2569],
  ['2026-06-03', 'วันเฉลิมพระชนมพรรษา พระบรมราชินี', 'วันหยุด', BOT_2569],
  ['2026-07-28', 'วันเฉลิมพระชนมพรรษา พระบาทสมเด็จพระเจ้าอยู่หัว', 'วันหยุด', BOT_2569],
  ['2026-07-29', 'วันอาสาฬหบูชา', 'วันหยุด', BOT_2569],
  ['2026-08-12', 'วันแม่แห่งชาติ', 'วันหยุด', BOT_2569],
  ['2026-10-13', 'วันนวมินทรมหาราช', 'วันหยุด', BOT_2569],
  ['2026-10-16', 'วันหยุดพิเศษ สถาบันการเงินในกรุงเทพฯ', 'พิเศษ', 'ประกาศ ธปท. ที่ 26/2569'],
  ['2026-10-23', 'วันปิยมหาราช', 'วันหยุด', BOT_2569],
  ['2026-12-05', 'วันพ่อแห่งชาติ', 'วันหยุด', BOT_2569 + BOT_WEEKEND],
  ['2026-12-07', 'ชดเชยวันพ่อแห่งชาติ', 'ชดเชย', BOT_2569],
  ['2026-12-10', 'วันรัฐธรรมนูญ', 'วันหยุด', BOT_2569],
  ['2026-12-31', 'วันสิ้นปี', 'วันหยุด', BOT_2569],
  ['2027-01-01', 'วันขึ้นปีใหม่', 'วันหยุด', BOT_2570],
  ['2027-02-21', 'วันมาฆบูชา', 'วันหยุด', BOT_2570 + BOT_WEEKEND],
  ['2027-02-22', 'ชดเชยวันมาฆบูชา', 'ชดเชย', BOT_2570],
  ['2027-04-06', 'วันจักรี', 'วันหยุด', BOT_2570],
  ['2027-04-13', 'วันสงกรานต์', 'วันหยุด', BOT_2570],
  ['2027-04-14', 'วันสงกรานต์', 'วันหยุด', BOT_2570],
  ['2027-04-15', 'วันสงกรานต์', 'วันหยุด', BOT_2570],
  ['2027-05-01', 'วันแรงงานแห่งชาติ', 'วันหยุด', BOT_2570 + BOT_WEEKEND],
  ['2027-05-03', 'ชดเชยวันแรงงานแห่งชาติ', 'ชดเชย', BOT_2570],
  ['2027-05-04', 'วันฉัตรมงคล', 'วันหยุด', BOT_2570],
  ['2027-05-20', 'วันวิสาขบูชา', 'วันหยุด', BOT_2570],
  ['2027-06-03', 'วันเฉลิมพระชนมพรรษา พระบรมราชินี', 'วันหยุด', BOT_2570],
  ['2027-07-18', 'วันอาสาฬหบูชา', 'วันหยุด', BOT_2570 + BOT_WEEKEND],
  ['2027-07-19', 'ชดเชยวันอาสาฬหบูชา', 'ชดเชย', BOT_2570],
  ['2027-07-28', 'วันเฉลิมพระชนมพรรษา พระบาทสมเด็จพระเจ้าอยู่หัว', 'วันหยุด', BOT_2570],
  ['2027-08-12', 'วันแม่แห่งชาติ', 'วันหยุด', BOT_2570],
  ['2027-10-13', 'วันนวมินทรมหาราช', 'วันหยุด', BOT_2570],
  ['2027-10-23', 'วันปิยมหาราช', 'วันหยุด', BOT_2570 + BOT_WEEKEND],
  ['2027-10-25', 'ชดเชยวันปิยมหาราช', 'ชดเชย', BOT_2570],
  ['2027-12-05', 'วันพ่อแห่งชาติ', 'วันหยุด', BOT_2570 + BOT_WEEKEND],
  ['2027-12-06', 'ชดเชยวันพ่อแห่งชาติ', 'ชดเชย', BOT_2570],
  ['2027-12-10', 'วันรัฐธรรมนูญ', 'วันหยุด', BOT_2570],
  ['2027-12-31', 'วันสิ้นปี', 'วันหยุด', BOT_2570],
];

// วันหยุดของบริษัท (แพลน บี มีเดีย และบริษัทในเครือ) — คำสั่งบริษัท ที่ 006/2568 ลงวันที่ 21 ต.ค. 2568
const COMPANY_2569 = 'คำสั่งบริษัท ที่ 006/2568 (วันหยุดประจำปี 2569)';
const HOLIDAY_SEED_COMPANY_2569 = [
  ['2026-01-01', 'วันขึ้นปีใหม่'],
  ['2026-03-03', 'วันมาฆบูชา'],
  ['2026-04-13', 'วันสงกรานต์'],
  ['2026-04-14', 'วันสงกรานต์'],
  ['2026-04-15', 'วันสงกรานต์'],
  ['2026-05-01', 'วันแรงงานแห่งชาติ'],
  ['2026-06-03', 'วันเฉลิมพระชนมพรรษา พระบรมราชินี'],
  ['2026-07-28', 'วันเฉลิมพระชนมพรรษา พระบาทสมเด็จพระเจ้าอยู่หัว'],
  ['2026-07-29', 'วันอาสาฬหบูชา'],
  ['2026-08-12', 'วันแม่แห่งชาติ'],
  ['2026-10-13', 'วันนวมินทรมหาราช'],
  ['2026-10-23', 'วันปิยมหาราช'],
  ['2026-12-07', 'ชดเชยวันพ่อแห่งชาติ'],
  ['2026-12-10', 'วันรัฐธรรมนูญ'],
  ['2026-12-30', 'วันสิ้นปี (เพิ่มเติม)'],
  ['2026-12-31', 'วันสิ้นปี'],
].map(r => [r[0], r[1], 'บริษัท', COMPANY_2569]);
// คำสั่งบริษัท ที่ 018/2569 ประกาศ ณ วันที่ 4 พ.ย. 2569 (ดร.พินิจสรณ์ ลือชัยจรพันธ์ กรรมการผู้จัดการ)
const COMPANY_2570 = 'คำสั่งบริษัท ที่ 018/2569 (วันหยุดประจำปี 2570)';
const HOLIDAY_SEED_COMPANY_2570 = [
  ['2027-01-01', 'วันขึ้นปีใหม่'],
  ['2027-02-22', 'ชดเชยวันมาฆบูชา'], // วันอาทิตย์ที่ 21 ก.พ. 2570
  ['2027-04-13', 'วันสงกรานต์'],
  ['2027-04-14', 'วันสงกรานต์'],
  ['2027-04-15', 'วันสงกรานต์'],
  ['2027-05-03', 'ชดเชยวันแรงงานแห่งชาติ'], // วันเสาร์ที่ 1 พ.ค. 2570
  ['2027-06-03', 'วันเฉลิมพระชนมพรรษา พระบรมราชินี'],
  ['2027-07-19', 'ชดเชยวันอาสาฬหบูชา'], // วันอาทิตย์ที่ 18 ก.ค. 2570
  ['2027-07-28', 'วันเฉลิมพระชนมพรรษา พระบาทสมเด็จพระเจ้าอยู่หัว'],
  ['2027-08-12', 'วันแม่แห่งชาติ'],
  ['2027-10-13', 'วันนวมินทรมหาราช'],
  ['2027-10-25', 'ชดเชยวันปิยมหาราช'], // วันเสาร์ที่ 23 ต.ค. 2570
  ['2027-12-06', 'ชดเชยวันพ่อแห่งชาติ'], // วันอาทิตย์ที่ 5 ธ.ค. 2570
  ['2027-12-10', 'วันรัฐธรรมนูญ'],
  ['2027-12-30', 'วันสิ้นปี (เพิ่มเติม)'],
  ['2027-12-31', 'วันสิ้นปี'],
].map(r => [r[0], r[1], 'บริษัท', COMPANY_2570]);
// ชุดข้อมูลที่เพิ่มภายหลัง — ใส่ลงแท็บที่มีอยู่แล้วครั้งเดียว (ถ้าผู้ดูแลระบบลบภายหลัง จะไม่ถูกเพิ่มกลับ)
const HOLIDAY_SEED_EXTRA = [
  { key: 'HOLIDAY_SEED_COMPANY_2569', rows: HOLIDAY_SEED_COMPANY_2569 },
  { key: 'HOLIDAY_SEED_COMPANY_2570', rows: HOLIDAY_SEED_COMPANY_2570 },
];

/** รันจากตัวแก้ไขได้: เติมวันหยุดชุดใหม่ลงแท็บวันหยุดทันที (ปกติเติมเองเมื่อมีคนเปิดตารางจอง) */
function setupHolidays() {
  const sh = holidaySheet_();
  console.log('แท็บ ' + HOLIDAY_SHEET + ' มี ' + Math.max(sh.getLastRow() - 1, 0) + ' แถว · วันหยุดบริษัทปี 2570: ' +
    holidaysBetween_('2027-01-01', '2027-12-31').filter(h => h.type === 'บริษัท').length + ' วัน');
}

/** แท็บวันหยุด — สร้างพร้อมข้อมูลปี 2569–2570 ครั้งแรก และเติมชุดข้อมูลใหม่ที่ยังไม่เคยใส่ */
function holidaySheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(HOLIDAY_SHEET);
  if (!sh) {
    sh = ss.insertSheet(HOLIDAY_SHEET);
    sh.getRange(1, 1, 1, HOLIDAY_HEADERS.length).setValues([HOLIDAY_HEADERS]).setFontWeight('bold');
    sh.getRange(2, 1, HOLIDAY_SEED.length, HOLIDAY_HEADERS.length).setNumberFormat('@').setValues(HOLIDAY_SEED);
    sh.setFrozenRows(1);
  }
  const props = PropertiesService.getScriptProperties();
  HOLIDAY_SEED_EXTRA.forEach(seed => {
    if (props.getProperty(seed.key)) return;
    const have = {};
    if (sh.getLastRow() >= 2) {
      sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().forEach(r => {
        const d = r[0] instanceof Date ? Utilities.formatDate(r[0], sheetTz_(), 'yyyy-MM-dd') : String(r[0]).trim();
        have[d + '|' + String(r[1]).trim() + '|' + String(r[2]).trim()] = 1;
      });
    }
    const rows = seed.rows.filter(r => !have[r[0] + '|' + r[1] + '|' + r[2]]);
    if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, HOLIDAY_HEADERS.length).setNumberFormat('@').setValues(rows);
    props.setProperty(seed.key, nowText_());
  });
  return sh;
}

function readHolidays_() {
  const sh = holidaySheet_();
  if (sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, HOLIDAY_HEADERS.length).getValues().map((r, i) => {
    const date = r[0] instanceof Date ? Utilities.formatDate(r[0], sheetTz_(), 'yyyy-MM-dd') : dateIsoOf_('', String(r[0]).trim()) || String(r[0]).trim();
    return { row: i + 2, date, name: String(r[1] || '').trim(), type: String(r[2] || '').trim() || 'วันหยุด', source: String(r[3] || '').trim() };
  }).filter(h => /^\d{4}-\d{2}-\d{2}$/.test(h.date) && h.name)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function holidaysBetween_(from, to) {
  return readHolidays_().filter(h => (!from || h.date >= from) && (!to || h.date <= to))
    .map(h => ({ date: h.date, name: h.name, type: h.type, source: h.source }));
}

/** ผู้ดูแลระบบเพิ่ม / แก้ไขวันหยุด (วันเดียวกันชื่อเดียวกัน = แก้ไข) */
function saveHoliday(token, form) {
  const user = requireUser_(token, true);
  form = form || {};
  const date = String(form.date || '').trim();
  parseDate_(date);
  const name = text_(form.name).slice(0, 120);
  if (!name) throw new Error('กรุณากรอกชื่อวันหยุด');
  const type = HOLIDAY_TYPES.indexOf(form.type) >= 0 ? form.type : 'พิเศษ';
  const source = text_(form.source || ('เพิ่มโดย ' + (user.fullName || user.username))).slice(0, 200);
  return withLock_(() => {
    const sh = holidaySheet_();
    const cur = readHolidays_().find(h => h.date === date && h.type === type && (h.name === name || form.original === h.name));
    const row = cur ? cur.row : Math.max(sh.getLastRow(), 1) + 1;
    sh.getRange(row, 1, 1, HOLIDAY_HEADERS.length).setNumberFormat('@').setValues([[date, name, type, source]]);
    audit_(user.username, cur ? 'update_holiday' : 'add_holiday', HOLIDAY_SHEET, row, { date, name, type });
    return holidaysBetween_(date.slice(0, 4) + '-01-01', date.slice(0, 4) + '-12-31');
  });
}

function deleteHoliday(token, date, name, type) {
  const user = requireUser_(token, true);
  date = String(date || '').trim();
  return withLock_(() => {
    const sh = holidaySheet_();
    const cur = readHolidays_().find(h => h.date === date && h.name === String(name || '').trim() && (!type || h.type === type));
    if (!cur) throw new Error('ไม่พบวันหยุดนี้');
    sh.deleteRow(cur.row);
    audit_(user.username, 'delete_holiday', HOLIDAY_SHEET, cur.row, { date, name: cur.name, type: cur.type });
    return holidaysBetween_(date.slice(0, 4) + '-01-01', date.slice(0, 4) + '-12-31');
  });
}

/** วันหยุดทั้งปี (สำหรับรายการจัดการ) */
function listHolidays(token, year) {
  requireUser_(token);
  const y = Number(year) || Number(Utilities.formatDate(new Date(), CONFIG.TIMEZONE, 'yyyy'));
  return holidaysBetween_(y + '-01-01', y + '-12-31');
}


/* ------------------------------------------------------------------ */
/* สถานที่ (DataBase Locations)                                          */
/* ------------------------------------------------------------------ */

const LOCATION_FIELDS = [
  ['pack', 'Pack', 0],
  ['code', 'ป้าย', 0],
  ['mediaSite', 'Media Site', 0],
  ['area', 'บริเวณ', 0],
  ['operator', 'เขตพื้นที่', 0],
  ['expressway', 'เขตพื้นที่', 1],
  ['size', 'Size.', 0],
  ['count', 'จำนวนป้าย', 0],
  ['road', 'ถนน', 0],
  ['district', 'เขตพื้นที่ กทม.', 0],
  ['meetingPoint', 'จุดนัดพบ', 0],
  ['police', 'อยู่ในพื้นที่ สน.', 0],
];

function addLocation(token, form) {
  const user = requireUser_(token, true);
  form = form || {};
  if (!String(form.code || '').trim()) throw new Error('กรุณากรอกรหัสป้าย');
  if (!String(form.area || '').trim()) throw new Error('กรุณากรอกบริเวณ');
  form = Object.assign({}, form, { expressway: expresswayOf_(form.expressway) });

  return withLock_(() => {
    const t = findTable_('locations');
    const sh = t.sheet;
    const existing = readLocations_();
    const key = locKey_({ code: form.code, area: form.area, mediaSite: form.mediaSite });
    if (existing.some(l => l.code === key)) throw new Error('มีรหัสป้ายนี้แล้ว (' + key + ')');

    const last = lastLocationRow_(t);
    let target = last + 1;
    const below = sh.getRange(target, 1, 1, t.width).getDisplayValues()[0];
    if (below.some(v => v !== '')) {
      // มีข้อมูลอื่น (เช่นคำอธิบาย) อยู่ใต้ตาราง — แทรกแถวใหม่แทนการเขียนทับ
      sh.insertRowAfter(last);
    }
    if (last > t.headerRow) sh.getRange(last, 1, 1, t.width).copyTo(sh.getRange(target, 1, 1, t.width), { formatOnly: true });

    LOCATION_FIELDS.forEach(([field, header, nth]) => {
      const i = colIndex_(t.headers, header, nth);
      if (i < 0 || form[field] === undefined || form[field] === '') return;
      const value = field === 'count' && isFinite(Number(form[field])) ? Number(form[field]) : text_(form[field]);
      sh.getRange(target, i + 1).setValue(value);
    });

    audit_(user.username, 'add_location', sh.getName(), target, { code: form.code, area: form.area });
    clearAppDataCache_();
    SpreadsheetApp.flush();
    return { row: target, locations: readLocations_() };
  });
}

/* ------------------------------------------------------------------ */
/* จัดการผู้ใช้ (admin)                                                  */
/* ------------------------------------------------------------------ */

// ลบสมาชิกได้เฉพาะเจ้าของระบบ (ธนากร ตลับศรี) — ผู้ดูแลระบบคนอื่นทำได้แค่ระงับ
const OWNER_USERNAME = 'pb00337';
function isOwner_(u) { return !!u && u.role === 'admin' && u.username === OWNER_USERNAME; }

function listUsers(token) {
  const admin = requireUser_(token, true);
  const owner = isOwner_(admin);
  return readUsers_(usersSheet_()).map(u => Object.assign(publicUser_(u), {
    deletable: owner && u.username !== admin.username,
    email: u.email,
    status: u.status,
    requestedRole: u.requestedRole === 'admin' ? 'admin' : 'user',
    reviewedBy: String(u.reviewedBy || ''),
    reviewedAt: formatDateTime_(u.reviewedAt),
    resetRequestedAt: PropertiesService.getScriptProperties().getProperty('RESET_REQ_' + u.username) || '',
    createdAt: formatDateTime_(u.createdAt),
    lastLogin: formatDateTime_(u.lastLogin),
  }));
}

function updateUser(token, username, changes) {
  const admin = requireUser_(token, true);
  changes = changes || {};
  username = cleanUsername_(username);
  if (username === admin.username) throw new Error('ไม่สามารถเปลี่ยนสิทธิ์หรือสถานะของตัวเองได้');

  const done = withLock_(() => {
    const sh = usersSheet_();
    const user = readUsers_(sh).find(u => u.username === username);
    if (!user) throw new Error('ไม่พบผู้ใช้');
    if (user.status === 'pending' || user.status === 'rejected') throw new Error('บัญชีนี้ยังไม่ได้รับการยืนยัน — ใช้ปุ่มอนุมัติ / ไม่อนุมัติ');
    if (changes.status !== undefined && changes.status !== 'active' && changes.status !== 'disabled') throw new Error('สถานะไม่ถูกต้อง');
    if (changes.role !== undefined) {
      if (ROLES.indexOf(changes.role) < 0) throw new Error('สิทธิ์ไม่ถูกต้อง');
      sh.getRange(user.row, USER_HEADERS.indexOf('role') + 1).setValue(changes.role);
    }
    if (changes.status !== undefined) {
      if (STATUSES.indexOf(changes.status) < 0) throw new Error('สถานะไม่ถูกต้อง');
      sh.getRange(user.row, USER_HEADERS.indexOf('status') + 1).setValue(changes.status);
    }
    audit_(admin.username, 'update_user', CONFIG.USERS_SHEET, user.row, { username, changes });
    return true;
  });
  if (changes.status === 'disabled') sessionRevokeAll_(username); // ระงับบัญชี = ออกจากระบบทุกเครื่องทันที
  return done;
}

/** ลบสมาชิกถาวร (ลบแถวในชีทผู้ใช้) — เฉพาะเจ้าของระบบ · เก็บข้อมูลบัญชีที่ลบไว้ใน AuditLog · ประวัติการจองยังอยู่ */
function deleteUser(token, username) {
  const admin = requireUser_(token, true);
  if (!isOwner_(admin)) throw new Error('ลบสมาชิกได้เฉพาะเจ้าของระบบ (ธนากร ตลับศรี) เท่านั้น');
  username = cleanUsername_(username);
  if (username === admin.username) throw new Error('ไม่สามารถลบบัญชีของตัวเองได้');
  const done = withLock_(() => {
    const sh = usersSheet_();
    const user = readUsers_(sh).find(u => u.username === username);
    if (!user) throw new Error('ไม่พบผู้ใช้');
    const snap = { username, fullName: String(user.fullName || ''), email: String(user.email || ''), role: user.role, status: user.status,
      createdAt: formatDateTime_(user.createdAt), lastLogin: formatDateTime_(user.lastLogin) };
    sh.deleteRow(user.row);
    PropertiesService.getScriptProperties().deleteProperty('RESET_REQ_' + username);
    CacheService.getScriptCache().remove('fail_' + username);
    audit_(admin.username, 'delete_user', CONFIG.USERS_SHEET, user.row, snap);
    return { username, deleted: true };
  });
  sessionRevokeAll_(username);
  return done;
}

/**
 * ผู้ดูแลระบบยืนยันผู้สมัคร: decision = approve (เลือกประเภท admin / user ได้) หรือ reject
 * ยืนยันได้เฉพาะบัญชีที่รออนุมัติหรือเคยไม่อนุมัติ — บันทึกผู้ยืนยัน เวลา และประเภทลง AuditLog
 */
function reviewUser(token, username, decision, role) {
  const admin = requireUser_(token, true);
  username = cleanUsername_(username);
  if (username === admin.username) throw new Error('ไม่สามารถยืนยันบัญชีของตัวเองได้');
  if (decision !== 'approve' && decision !== 'reject') throw new Error('ผลการพิจารณาไม่ถูกต้อง');
  const done = withLock_(() => {
    const sh = usersSheet_();
    const user = readUsers_(sh).find(u => u.username === username);
    if (!user) throw new Error('ไม่พบผู้ใช้');
    if (user.status !== 'pending' && user.status !== 'rejected') throw new Error('บัญชีนี้ได้รับการยืนยันไปแล้ว');
    const requested = user.requestedRole === 'admin' ? 'admin' : 'user';
    const finalRole = decision === 'approve' ? (ROLES.indexOf(role) >= 0 ? role : requested) : user.role || 'user';
    const col = h => USER_HEADERS.indexOf(h) + 1;
    if (sh.getLastColumn() < USER_HEADERS.length) sh.getRange(1, 1, 1, USER_HEADERS.length).setValues([USER_HEADERS]);
    sh.getRange(user.row, col('role')).setValue(finalRole);
    sh.getRange(user.row, col('status')).setValue(decision === 'approve' ? 'active' : 'rejected');
    sh.getRange(user.row, col('requestedRole')).setValue(requested);
    sh.getRange(user.row, col('reviewedBy')).setValue(text_(admin.fullName || admin.username));
    sh.getRange(user.row, col('reviewedAt')).setValue(new Date());
    audit_(admin.username, decision === 'approve' ? 'approve_user' : 'reject_user', CONFIG.USERS_SHEET, user.row,
      { username, requestedRole: requested, role: decision === 'approve' ? finalRole : '' });
    return { username, status: decision === 'approve' ? 'active' : 'rejected', role: finalRole };
  });
  if (decision === 'reject') sessionRevokeAll_(username);
  return done;
}

function resetPassword(token, username) {
  const admin = requireUser_(token, true);
  username = cleanUsername_(username);
  const temp = withLock_(() => {
    const user = readUsers_(usersSheet_()).find(u => u.username === username);
    if (!user) throw new Error('ไม่พบผู้ใช้');
    const pw = randomPassword_();
    setPassword_(user, pw);
    CacheService.getScriptCache().remove('fail_' + username);
    PropertiesService.getScriptProperties().deleteProperty('RESET_REQ_' + username);
    audit_(admin.username, 'reset_password', CONFIG.USERS_SHEET, user.row, { username });
    return pw;
  });
  sessionRevokeAll_(username);
  return temp;
}

/* ------------------------------------------------------------------ */
/* ลืมรหัสผ่าน — เสนอให้รีเซ็ตเมื่อใส่ผิดครบ 3 ครั้ง (ล็อก 15 นาทีเมื่อครบ 5 ครั้ง)          */
/* ------------------------------------------------------------------ */

const RESET_OFFER_AFTER = 3;
const RESET_TOKEN_SECONDS = 30 * 60;
const RESET_REQUEST_GAP_SECONDS = 5 * 60; // ส่งคำขอได้ 1 ครั้งต่อ 5 นาทีต่อชื่อผู้ใช้
const DEFAULT_APP_URL = 'https://protectionfee.vercel.app/';
const RESET_SENT_MESSAGE = 'ถ้ามีบัญชีนี้ ระบบส่งลิงก์รีเซ็ตรหัสผ่านไปที่อีเมลของบัญชีแล้ว (ใช้ได้ 30 นาที) — ถ้าบัญชีไม่มีอีเมล ระบบแจ้งผู้ดูแลระบบให้รีเซ็ตให้';

function sha256_(s) {
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8));
}

/** ลิงก์ในอีเมลใช้ที่อยู่เว็บที่ตั้งไว้เท่านั้น (Script Property APP_URL) — ไม่รับจากผู้ร้องขอ */
function appUrl_() {
  const u = String(PropertiesService.getScriptProperties().getProperty('APP_URL') || DEFAULT_APP_URL).trim();
  return u.replace(/[?#].*$/, '');
}

/** ขอรีเซ็ตรหัสผ่าน — ตอบข้อความเดียวกันเสมอ ไม่บอกว่ามีชื่อผู้ใช้นี้หรือไม่ */
function requestPasswordReset(username) {
  username = cleanUsername_(username);
  if (!username) throw new Error('กรุณากรอกชื่อผู้ใช้');
  const cache = CacheService.getScriptCache();
  const gapKey = 'rstgap_' + username;
  if (cache.get(gapKey)) return { message: RESET_SENT_MESSAGE };
  cache.put(gapKey, '1', RESET_REQUEST_GAP_SECONDS);

  const user = readUsers_(usersSheet_()).find(u => u.username === username);
  if (!user || user.status !== 'active') {
    audit_(username, 'reset_request', CONFIG.USERS_SHEET, user ? user.row : '', { result: user ? 'not_active' : 'no_user' });
    return { message: RESET_SENT_MESSAGE };
  }
  const email = String(user.email || '').trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
    cache.put('rst_' + sha256_(token), username, RESET_TOKEN_SECONDS); // เก็บเฉพาะค่าแฮชของโทเคน
    const link = appUrl_() + '?reset=' + token;
    const name = String(user.fullName || username);
    MailApp.sendEmail({
      to: email,
      subject: 'Protection Fee — ลิงก์ตั้งรหัสผ่านใหม่',
      body: 'เรียน ' + name + '\n\nมีคำขอตั้งรหัสผ่านใหม่สำหรับบัญชี ' + username + '\nกดลิงก์นี้ภายใน 30 นาที (ใช้ได้ครั้งเดียว):\n' + link +
        '\n\nถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร รหัสผ่านเดิมยังใช้ได้',
      htmlBody: '<div style="font-family:Tahoma,sans-serif;font-size:14px;line-height:1.8">เรียน ' + text_(name).replace(/</g, '&lt;') +
        '<br><br>มีคำขอตั้งรหัสผ่านใหม่สำหรับบัญชี <b>' + username + '</b><br>' +
        '<a href="' + link + '" style="display:inline-block;margin:12px 0;padding:10px 18px;background:#14532d;color:#fff;border-radius:8px;text-decoration:none">ตั้งรหัสผ่านใหม่</a><br>' +
        'ลิงก์ใช้ได้ 30 นาที และใช้ได้ครั้งเดียว — ถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร รหัสผ่านเดิมยังใช้ได้</div>',
    });
    audit_(username, 'reset_request', CONFIG.USERS_SHEET, user.row, { via: 'email' });
  } else {
    // ไม่มีอีเมล: แจ้งผู้ดูแลระบบ (แสดงในหน้า ผู้ใช้ + อีเมลถึงผู้ดูแลระบบที่มีอีเมล)
    PropertiesService.getScriptProperties().setProperty('RESET_REQ_' + username, nowText_());
    const admins = readUsers_(usersSheet_()).filter(u => u.role === 'admin' && u.status === 'active' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(u.email || '').trim()));
    if (admins.length) {
      try {
        MailApp.sendEmail({
          to: admins.map(a => String(a.email).trim()).join(','),
          subject: 'Protection Fee — ' + username + ' ขอรีเซ็ตรหัสผ่าน',
          body: 'ผู้ใช้ ' + username + ' (' + (user.fullName || '') + ') ใส่รหัสผ่านผิดหลายครั้งและขอรีเซ็ตรหัสผ่าน แต่บัญชีไม่มีอีเมล\n' +
            'เปิดหน้า "ผู้ใช้" ในระบบ แล้วกด "รีเซ็ตรหัสผ่าน" เพื่อสร้างรหัสผ่านชั่วคราวให้ผู้ใช้\n' + appUrl_(),
        });
      } catch (err) { console.error('notify admins failed', err); }
    }
    audit_(username, 'reset_request', CONFIG.USERS_SHEET, user.row, { via: 'admin', notified: admins.length });
  }
  return { message: RESET_SENT_MESSAGE };
}

/** ตั้งรหัสผ่านใหม่จากลิงก์ในอีเมล (ใช้ได้ครั้งเดียว) */
function resetPasswordWithToken(token, newPassword) {
  token = String(token || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(token)) throw new Error('ลิงก์ตั้งรหัสผ่านไม่ถูกต้อง');
  validatePassword_(String(newPassword || ''));
  const cache = CacheService.getScriptCache();
  const key = 'rst_' + sha256_(token);
  const done = withLock_(() => {
    const username = cache.get(key);
    if (!username) throw new Error('ลิงก์หมดอายุหรือถูกใช้ไปแล้ว — กรุณาขอลิงก์ใหม่');
    cache.remove(key);
    const user = readUsers_(usersSheet_()).find(u => u.username === username);
    if (!user || user.status !== 'active') throw new Error('บัญชีนี้ใช้งานไม่ได้ กรุณาติดต่อผู้ดูแลระบบ');
    setPassword_(user, String(newPassword));
    cache.remove('fail_' + username);
    PropertiesService.getScriptProperties().deleteProperty('RESET_REQ_' + username);
    audit_(username, 'reset_done', CONFIG.USERS_SHEET, user.row, { via: 'email' });
    return { message: 'ตั้งรหัสผ่านใหม่แล้ว — เข้าสู่ระบบด้วยรหัสผ่านใหม่ได้เลย', username };
  });
  sessionRevokeAll_(done.username); // ตั้งรหัสผ่านใหม่ = ออกจากระบบทุกเครื่องที่ค้างไว้
  return done;
}


/* ------------------------------------------------------------------ */
/* Helpers — ผู้ใช้ / session                                            */
/* ------------------------------------------------------------------ */

function requireUser_(token, adminOnly) {
  token = String(token || '');
  if (!SESSION_TOKEN_RE.test(token)) throw new Error('SESSION_EXPIRED: กรุณาเข้าสู่ระบบใหม่');
  const cache = CacheService.getScriptCache();
  const hash = sessionHash_(token);
  let s = sessionUnpack_(cache.get('sess_' + token));
  if (!s) {
    // ไม่อยู่ใน CacheService (เกิน 6 ชั่วโมง / ถูกล้าง) → ดูในแท็บ Sessions
    const found = sessionFind_(hash);
    if (!found || found.exp < Date.now()) {
      if (found) sessionEnd_(token);
      throw new Error('SESSION_EXPIRED: กรุณาเข้าสู่ระบบใหม่');
    }
    s = { u: found.u, t: found.t };
  }
  if (s.t < sessionRevokedAt_(s.u)) { // เปลี่ยน / รีเซ็ตรหัสผ่าน หรือผู้ดูแลระบบระงับบัญชีหลังเข้าสู่ระบบ
    sessionEnd_(token);
    throw new Error('SESSION_EXPIRED: กรุณาเข้าสู่ระบบใหม่');
  }
  const user = readUsers_(usersSheet_()).find(u => u.username === s.u);
  if (!user || user.status !== 'active') throw new Error('SESSION_EXPIRED: บัญชีนี้ใช้งานไม่ได้แล้ว');
  if (adminOnly && user.role !== 'admin') throw new Error('เฉพาะผู้ดูแลระบบเท่านั้น');
  if (s.legacy) { // session จากก่อนมีแท็บ Sessions (อยู่ใน CacheService อย่างเดียว) → ย้ายมาเก็บถาวร
    s = { u: s.u, t: Date.now() };
    sessionStore_(hash, s);
  }
  cache.put('sess_' + token, sessionPack_(s), CONFIG.SESSION_SECONDS);
  sessionTouch_(hash);
  return user;
}

/* ---------- session ถาวร: อยู่ได้ 30 วันนับจากใช้ล่าสุด (เข้าระบบครั้งเดียว ปิดแอปแล้วเปิดใหม่ไม่ต้องกรอกอีก) ----------
 * CacheService (สูงสุด 6 ชั่วโมง) ใช้ตรวจเร็ว · แท็บ Sessions (ซ่อน) เก็บถาวร — เก็บแค่ hash ของโทเคน ไม่เก็บโทเคนจริง
 * เลิกใช้ทุก session ของผู้ใช้: เปลี่ยน / รีเซ็ตรหัสผ่าน · ผู้ดูแลระบบระงับ / ไม่อนุมัติ / ลบบัญชี · ออกจากระบบ = เลิกเฉพาะเครื่องนั้น */
const SESSION_SHEET = 'Sessions';
const SESSION_HEADERS = ['tokenHash', 'username', 'createdMs', 'lastSeen', 'expiresMs'];
const SESSION_DAYS = 30;
const SESSION_TOUCH_SECONDS = 6 * 60 * 60; // ต่ออายุในแท็บ Sessions ไม่เกิน 1 ครั้งต่อ 6 ชั่วโมงต่อ session
const SESSION_TOKEN_RE = /^[0-9a-f]{64}$/i;
const SESSION_REVOKED_PROP = 'SESS_REVOKED'; // { username: เวลาที่เลิกใช้ session ทั้งหมด (ms) }

function sessionHash_(token) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'sess:' + token, Utilities.Charset.UTF_8)
    .map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function sessionPack_(s) { return JSON.stringify({ u: s.u, t: s.t }); }

/** ค่าใน CacheService: {"u","t"} หรือชื่อผู้ใช้อย่างเดียว (session รุ่นก่อน) */
function sessionUnpack_(v) {
  if (!v) return null;
  if (v.charAt(0) === '{') {
    try { const o = JSON.parse(v); return o && o.u ? { u: String(o.u), t: Number(o.t) || 0 } : null; } catch (err) { return null; }
  }
  return { u: String(v), t: 0, legacy: true };
}

function sessionsSheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(SESSION_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SESSION_SHEET);
    sh.getRange(1, 1, 1, SESSION_HEADERS.length).setValues([SESSION_HEADERS]);
    sh.getRange('A:E').setNumberFormat('@');
    sh.setFrozenRows(1);
    try { sh.hideSheet(); } catch (err) { /* ซ่อนไม่ได้ไม่เป็นไร */ }
  }
  return sh;
}

function sessionRows_(sh) {
  const last = sh.getLastRow();
  return last < 2 ? [] : sh.getRange(2, 1, last - 1, SESSION_HEADERS.length).getDisplayValues();
}

function sessionFind_(hash) {
  const rows = sessionRows_(sessionsSheet_());
  const i = rows.findIndex(r => r[0] === hash);
  return i < 0 ? null : { row: i + 2, u: rows[i][1], t: Number(rows[i][2]) || 0, exp: Number(rows[i][4]) || 0 };
}

function sessionStore_(hash, s) {
  sessionsSheet_().appendRow([hash, s.u, String(s.t), nowText_(), String(Date.now() + SESSION_DAYS * 86400000)]);
  CacheService.getScriptCache().put('sesst_' + hash, '1', SESSION_TOUCH_SECONDS);
}

/** ใช้งานอยู่ → เลื่อนวันหมดอายุออกไปอีก SESSION_DAYS วัน */
function sessionTouch_(hash) {
  const cache = CacheService.getScriptCache();
  if (cache.get('sesst_' + hash)) return;
  try {
    const f = sessionFind_(hash);
    if (f) sessionsSheet_().getRange(f.row, 4, 1, 2).setValues([[nowText_(), String(Date.now() + SESSION_DAYS * 86400000)]]);
    cache.put('sesst_' + hash, '1', SESSION_TOUCH_SECONDS);
  } catch (err) {
    console.error('session touch failed', err);
  }
}

/** เข้าสู่ระบบสำเร็จ → โทเคนใหม่ (บันทึกลงแท็บ Sessions + CacheService) และล้าง session ที่หมดอายุแล้ว */
function sessionCreate_(username) {
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  const s = { u: username, t: Math.max(Date.now(), sessionRevokedAt_(username)) };
  withLock_(() => {
    sessionPrune_();
    sessionStore_(sessionHash_(token), s);
  });
  CacheService.getScriptCache().put('sess_' + token, sessionPack_(s), CONFIG.SESSION_SECONDS);
  return token;
}

function sessionPrune_() {
  const sh = sessionsSheet_();
  const now = Date.now();
  const rows = sessionRows_(sh);
  for (let i = rows.length - 1; i >= 0; i--) if ((Number(rows[i][4]) || 0) < now) sh.deleteRow(i + 2);
}

/** ออกจากระบบ / session ใช้ไม่ได้ → ลบเฉพาะโทเคนนี้ */
function sessionEnd_(token) {
  const hash = sessionHash_(token);
  const cache = CacheService.getScriptCache();
  cache.remove('sess_' + token);
  cache.remove('sesst_' + hash);
  try {
    withLock_(() => {
      const f = sessionFind_(hash);
      if (f) sessionsSheet_().deleteRow(f.row);
    });
  } catch (err) {
    console.error('session end failed', err);
  }
}

function sessionRevokedMap_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get(SESSION_REVOKED_PROP);
  if (hit) { try { return JSON.parse(hit); } catch (err) { /* อ่านจาก Properties แทน */ } }
  let map = {};
  try { map = JSON.parse(PropertiesService.getScriptProperties().getProperty(SESSION_REVOKED_PROP) || '{}') || {}; } catch (err) { map = {}; }
  cache.put(SESSION_REVOKED_PROP, JSON.stringify(map), 600);
  return map;
}

function sessionRevokedAt_(username) {
  return Number(sessionRevokedMap_()[username]) || 0;
}

/** เลิกใช้ทุก session ของผู้ใช้ (ทุกเครื่อง) — เรียกนอก withLock_ */
function sessionRevokeAll_(username) {
  const props = PropertiesService.getScriptProperties();
  let map = {};
  try { map = JSON.parse(props.getProperty(SESSION_REVOKED_PROP) || '{}') || {}; } catch (err) { map = {}; }
  map[username] = Date.now() + 1; // +1: session ที่สร้างในมิลลิวินาทีเดียวกันก็ถูกเลิกด้วย (session ใหม่เริ่มนับจากเวลานี้ — sessionCreate_)
  props.setProperty(SESSION_REVOKED_PROP, JSON.stringify(map));
  CacheService.getScriptCache().put(SESSION_REVOKED_PROP, JSON.stringify(map), 600);
  try {
    withLock_(() => {
      const sh = sessionsSheet_();
      const rows = sessionRows_(sh);
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i][1] === username) sh.deleteRow(i + 2);
    });
  } catch (err) {
    console.error('session revoke failed', err);
  }
}

function usersSheet_() {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(CONFIG.USERS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.USERS_SHEET);
    sh.getRange(1, 1, 1, USER_HEADERS.length).setValues([USER_HEADERS]);
    sh.getRange('A:E').setNumberFormat('@');
    sh.setFrozenRows(1);
  } else if (sh.getLastColumn() < USER_HEADERS.length) {
    sh.getRange(1, 1, 1, USER_HEADERS.length).setValues([USER_HEADERS]); // เพิ่มคอลัมน์ใหม่ต่อท้าย
  }
  return sh;
}

function readUsers_(sh) {
  const values = sh.getDataRange().getValues();
  const users = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    if (!r[0]) continue;
    const u = { row: i + 1 };
    USER_HEADERS.forEach((h, j) => { u[h] = r[j]; });
    u.username = String(u.username).trim().toLowerCase();
    users.push(u);
  }
  return users;
}

function publicUser_(u) {
  return { username: u.username, fullName: String(u.fullName || ''), role: u.role };
}

function setPassword_(user, password) {
  const sh = usersSheet_();
  const salt = Utilities.getUuid();
  sh.getRange(user.row, USER_HEADERS.indexOf('passwordHash') + 1, 1, 2).setValues([[hash_(password, salt), salt]]);
}

function hash_(password, salt, rounds) {
  rounds = rounds || CONFIG.HASH_ROUNDS;
  let digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + password, Utilities.Charset.UTF_8);
  for (let i = 1; i < rounds; i++) {
    digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, digest);
  }
  return rounds + '$' + Utilities.base64Encode(digest);
}

function verify_(password, user) {
  const stored = String(user.passwordHash || '');
  const rounds = Number(stored.split('$')[0]);
  if (!rounds) return false;
  return hash_(password, String(user.salt), rounds) === stored;
}

function validatePassword_(password) {
  if (password.length < 8) throw new Error('รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร');
}

function randomPassword_() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid());
  let out = '';
  for (let i = 0; i < 10; i++) out += chars[(bytes[i] + 128) % chars.length];
  return out;
}

function cleanUsername_(v) {
  return String(v || '').trim().toLowerCase();
}

// สมัครสมาชิก: ชื่อผู้ใช้ = รหัสพนักงาน (ตัวอักษรนำหน้า + ตัวเลข เช่น PB00337 — เก็บเป็นตัวพิมพ์เล็กเหมือนชื่อผู้ใช้เดิม)
// บัญชีเดิมที่ไม่ใช่รูปแบบนี้ยังเข้าสู่ระบบได้ตามปกติ
const EMPLOYEE_ID_RE = /^[a-z]{1,4}[0-9]{3,8}$/;
const COMPANY_EMAIL_RE = /^[a-z0-9._%+-]+@planbmedia\.co\.th$/;

/** ชื่อและนามสกุลจริง: อย่างน้อย 2 คำ แต่ละคำเป็นตัวอักษรไทย / อังกฤษ 2 ตัวขึ้นไป ไม่มีตัวเลข */
function isRealName_(name) {
  const parts = String(name || '').split(' ').filter(Boolean);
  return parts.length >= 2 && parts.every(p => /^[A-Za-zก-๏.'-]{2,}$/.test(p) && /[A-Za-zก-ฮ]/.test(p));
}

/* ------------------------------------------------------------------ */
/* Helpers — ตารางใน Google Sheet                                        */
/* ------------------------------------------------------------------ */

let spreadsheetCache_ = null;
const tableCache_ = {};

function spreadsheet_() {
  if (spreadsheetCache_) return spreadsheetCache_;
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID') || CONFIG.SPREADSHEET_ID;
  const ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('ยังไม่ได้ตั้งค่า SPREADSHEET_ID');
  spreadsheetCache_ = ss;
  return ss;
}

/** หาแท็บและแถวหัวตาราง จากชื่อแท็บใน CONFIG หรือจากหัวคอลัมน์ที่ต้องมี */
function findTable_(key) {
  if (tableCache_[key]) return tableCache_[key];
  const ss = spreadsheet_();
  const def = TABLES[key];
  const name = CONFIG.SHEETS[key];
  const sheets = name ? [ss.getSheetByName(name)] : ss.getSheets();
  const required = def.required.map(norm_);

  for (const sh of sheets) {
    if (!sh) continue;
    const lastRow = sh.getLastRow();
    const lastCol = sh.getLastColumn();
    if (!lastRow || !lastCol) continue;
    const rows = sh.getRange(1, 1, Math.min(CONFIG.HEADER_SCAN_ROWS, lastRow), lastCol).getDisplayValues();
    for (let r = 0; r < rows.length; r++) {
      const normalized = rows[r].map(norm_);
      if (required.every(h => normalized.indexOf(h) >= 0)) {
        let width = rows[r].length;
        while (width > 0 && !String(rows[r][width - 1]).trim()) width--;
        const raw = rows[r].slice(0, width).map(h => String(h).trim());
        tableCache_[key] = { sheet: sh, headerRow: r + 1, headers: raw.map(norm_), rawHeaders: raw, width };
        return tableCache_[key];
      }
    }
  }
  throw new Error('ไม่พบตาราง "' + def.label + '" ในชีท — ตรวจหัวคอลัมน์ หรือกำหนดชื่อแท็บใน CONFIG.SHEETS');
}

function colIndex_(headers, name, nth) {
  const target = norm_(name);
  let seen = 0;
  for (let i = 0; i < headers.length; i++) {
    if (headers[i] === target) {
      if (seen === (nth || 0)) return i;
      seen++;
    }
  }
  return -1;
}

/** สายทางมาตรฐาน (ไม่สนช่องว่าง) — ว่างคืน '' · ชื่ออื่นโยนข้อผิดพลาด */
function expresswayOf_(v) {
  const s = norm_(v);
  if (!s) return '';
  const hit = EXPRESSWAYS.find(e => norm_(e) === s);
  if (!hit) throw new Error('สายทางต้องเป็น ' + EXPRESSWAYS.join(' / ') + ' เท่านั้น (ได้รับ “' + String(v).trim() + '”)');
  return hit;
}
function validExpressway_(v) {
  try { return expresswayOf_(v); } catch (err) { return ''; }
}
/** แจ้งใช้รถ BEM: สายทางมีแค่ ศรีรัช — ว่างเติมให้ · สายอื่นไม่รับ */
function bemExpressway_(v) {
  const w = expresswayOf_(v);
  if (w && w !== BEM_EXPRESSWAY) throw new Error('แจ้งใช้รถ BEM เลือกสายทางได้เฉพาะ ' + BEM_EXPRESSWAY + ' (ได้รับ “' + w + '”)');
  return BEM_EXPRESSWAY;
}

function norm_(s) {
  return String(s === null || s === undefined ? '' : s).replace(/\s+/g, '').toLowerCase();
}

/** แถวสุดท้ายที่มีวันที่ (แถวที่มีแค่เลขลำดับเตรียมไว้ไม่นับ) */
function lastLogRow_(t) {
  const lastRow = t.sheet.getLastRow();
  const start = t.headerRow + 1;
  if (lastRow < start) return t.headerRow;
  const col = colIndex_(t.headers, 'วันที่') + 1;
  const values = t.sheet.getRange(start, col, lastRow - start + 1, 1).getValues();
  for (let i = values.length - 1; i >= 0; i--) {
    if (values[i][0] !== '' && values[i][0] !== null) return start + i;
  }
  return t.headerRow;
}

function readLog_(key) {
  const t = findTable_(key);
  const out = {
    places: [], jobTypes: [], workers: [], fees: [], payments: [],
    recent: { headers: t.rawHeaders, rows: [], summary: { month: '', count: 0, amount: 0, unpaid: 0 } },
  };
  const last = lastLogRow_(t);
  if (last <= t.headerRow) return out;
  const values = t.sheet.getRange(t.headerRow + 1, 1, last - t.headerRow, t.width).getDisplayValues();
  const tail = values.slice(-300);
  const pick = name => {
    const i = colIndex_(t.headers, name);
    return i < 0 ? [] : tail.map(r => r[i]);
  };
  out.places = pick('สถานที่');
  out.jobTypes = pick('ประเภทงาน');
  out.workers = pick('ผู้เข้างาน');
  out.fees = pick('ค่ารถคุ้มครอง');
  out.payments = pick('การชำระเงิน');
  out.recent.rows = values.slice(-CONFIG.RECENT_ROWS).reverse();

  // สรุปเดือนล่าสุด: จำนวนครั้ง, ยอดเงิน (EXAT), รายการที่ยังไม่ชำระ (BEM)
  const mi = colIndex_(t.headers, 'เดือน');
  const fi = colIndex_(t.headers, 'ค่าอาหาร/รถคุ้มครอง');
  const pi = colIndex_(t.headers, 'การชำระเงิน');
  if (mi >= 0) {
    const month = values[values.length - 1][mi];
    const rows = values.filter(r => r[mi] === month);
    out.recent.summary = {
      month,
      count: rows.length,
      amount: fi < 0 ? 0 : rows.reduce((s, r) => s + (Number(String(r[fi]).replace(/[^\d.-]/g, '')) || 0), 0),
      unpaid: pi < 0 ? 0 : rows.filter(r => /^\s*รอ/.test(String(r[pi]))).length, // เช่น รอออก PR
    };
  }
  return out;
}

function isLocationRow_(r, ci) {
  const area = String(r[ci.area] || '').trim();
  const code = ci.code >= 0 ? String(r[ci.code] || '').trim() : '';
  const size = ci.size >= 0 ? String(r[ci.size] || '').trim() : '';
  return !!area && !!(code || size);
}

function locationColumns_(t) {
  const ci = {};
  LOCATION_FIELDS.forEach(([field, header, nth]) => { ci[field] = colIndex_(t.headers, header, nth); });
  return ci;
}

function lastLocationRow_(t) {
  const lastRow = t.sheet.getLastRow();
  if (lastRow <= t.headerRow) return t.headerRow;
  const ci = locationColumns_(t);
  const values = t.sheet.getRange(t.headerRow + 1, 1, lastRow - t.headerRow, t.width).getDisplayValues();
  for (let i = values.length - 1; i >= 0; i--) {
    if (isLocationRow_(values[i], ci)) return t.headerRow + 1 + i;
  }
  return t.headerRow;
}

/**
 * รหัสป้ายที่ไม่ซ้ำกัน — ในชีต Mainline (1–8) และด่าน (1–26) ใช้เลขชุดเดียวกัน ทำให้พิมพ์ "3" แล้วได้ Mainline ท่าเรือเสมอ
 * แอปจึงใช้ ML-3 / ด่าน-3 แทน (ชีตไม่เปลี่ยน · ค่าเดิมเก็บใน sheetCode) · Flyover (1.1, 6.2 …) ใช้เลขเดิม
 */
function locKey_(loc) {
  const c = String((loc && loc.code) || '').trim();
  if (!/^\d+$/.test(c)) return c;
  if (/^\s*Mainline/i.test(loc.area || '')) return 'ML-' + c;
  if (/Gateway/i.test(loc.mediaSite || '') || /^\s*ด่าน/.test(loc.area || '')) return 'ด่าน-' + c;
  return c;
}

function readLocations_() {
  const t = findTable_('locations');
  const lastRow = t.sheet.getLastRow();
  if (lastRow <= t.headerRow) return [];
  const ci = locationColumns_(t);
  const values = t.sheet.getRange(t.headerRow + 1, 1, lastRow - t.headerRow, t.width).getDisplayValues();
  const list = [];
  let pack = '';
  values.forEach(r => {
    if (!isLocationRow_(r, ci)) return;
    const loc = {};
    LOCATION_FIELDS.forEach(([field]) => { loc[field] = ci[field] >= 0 ? String(r[ci[field]]).trim() : ''; });
    // Pack มักเป็น merged cell — ใช้ค่าล่าสุดที่เจอ
    if (loc.pack) pack = loc.pack; else loc.pack = pack;
    loc.sheetCode = loc.code;
    loc.code = locKey_(loc);
    list.push(loc);
  });
  return list;
}

/* ------------------------------------------------------------------ */
/* Helpers — ทั่วไป                                                      */
/* ------------------------------------------------------------------ */

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function audit_(username, action, sheetName, row, detail) {
  const ss = spreadsheet_();
  let sh = ss.getSheetByName(CONFIG.AUDIT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(CONFIG.AUDIT_SHEET);
    sh.getRange(1, 1, 1, AUDIT_HEADERS.length).setValues([AUDIT_HEADERS]);
    sh.setFrozenRows(1);
  }
  sh.appendRow([new Date(), username, action, sheetName, row, JSON.stringify(detail || {})]);
}

/** ข้อความจากผู้ใช้ — ตัดช่องว่าง จำกัดความยาว และกันไม่ให้กลายเป็นสูตร */
function text_(v) {
  let s = String(v === null || v === undefined ? '' : v).trim().slice(0, 500);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

function uniq_(arr) {
  const seen = {};
  const out = [];
  arr.forEach(v => {
    const s = String(v || '').trim();
    if (s && !seen[s]) { seen[s] = true; out.push(s); }
  });
  return out;
}

function parseDate_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) throw new Error('กรุณาเลือกวันที่');
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getMonth() !== Number(m[2]) - 1) throw new Error('วันที่ไม่ถูกต้อง');
  return d;
}

/** เดือน — ถ้าแถวก่อนหน้าเป็นข้อความ (เช่น "พ.ค.-22", "Sep-26") เขียนเป็นข้อความแบบเดียวกัน ไม่งั้นเขียนเป็นวันที่ */
function monthValue_(date, prev) {
  if (typeof prev === 'string' && prev !== '') {
    const sep = /\s/.test(prev.trim()) && prev.indexOf('-') < 0 ? ' ' : '-';
    return monthNameLike_(prev, date) + sep + yearLike_(prev, date);
  }
  return sheetDate_(date.getFullYear(), date.getMonth() + 1, 1);
}

/** เที่ยงคืนตามเขตเวลาของชีท (ไม่ใช่ของสคริปต์) — กันวันที่/เดือนเลื่อนเมื่อชีทตั้งเขตเวลาอื่น */
function sheetDate_(y, m, d) {
  return Utilities.parseDate(y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0'), sheetTz_(), 'yyyy-MM-dd');
}

let sheetTzCache_ = '';
function sheetTz_() {
  if (!sheetTzCache_) sheetTzCache_ = spreadsheet_().getSpreadsheetTimeZone() || CONFIG.TIMEZONE;
  return sheetTzCache_;
}

/** วันที่ — ถ้าแถวก่อนหน้าเป็นข้อความ (เช่น "5 พ.ค. 22") เขียนเป็นข้อความแบบเดียวกัน ไม่งั้นเขียนเป็นวันที่ */
function dateValue_(date, prev) {
  if (typeof prev === 'string' && prev !== '') {
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(prev.trim())) return date.getDate() + '/' + (date.getMonth() + 1) + '/' + yearLike_(prev, date);
    return date.getDate() + ' ' + monthNameLike_(prev, date) + ' ' + yearLike_(prev, date);
  }
  return sheetDate_(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

/** ปีแบบเดียวกับข้อความเดิม — "22" ค.ศ. 2 หลัก, "69" พ.ศ. 2 หลัก, "2569" พ.ศ. 4 หลัก */
function yearLike_(prev, date) {
  const m = /(\d{2,4})\s*$/.exec(prev);
  const digits = m ? m[1] : '';
  const be = digits.length === 4 ? Number(digits) > 2400 : digits.length === 2 && Number(digits) >= 40;
  const year = date.getFullYear() + (be ? 543 : 0);
  return digits.length === 4 ? String(year) : String(year % 100).padStart(2, '0');
}

function monthNameLike_(prev, date) {
  return /[ก-๙]/.test(prev) ? THAI_MONTHS[date.getMonth()] : EN_MONTHS[date.getMonth()];
}

function formatDateTime_(v) {
  if (!(v instanceof Date)) return String(v || '');
  return Utilities.formatDate(v, CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm');
}

/** รันครั้งเดียวจากตัวแก้ไข Apps Script เพื่อให้สิทธิ์ Google Drive (เก็บไฟล์แนบการยกเลิก) */
function authorizeDrive() {
  const folder = cancelFolder_();
  console.log('โฟลเดอร์ไฟล์แนบการยกเลิก: ' + folder.getName() + ' — ' + folder.getUrl());
}

/* ------------------------------------------------------------------ */
/* อัปเดตโค้ดจาก GitHub อัตโนมัติ (ฟรี) — Apps Script ดึงโค้ดล่าสุดจาก main เอง ทุก 5 นาที                   */
/* มีการเปลี่ยนแปลง → อัปเดตไฟล์ในโปรเจ็กต์ + สร้างเวอร์ชันใหม่ + ชี้การทำให้ใช้งานได้เดิมไปที่เวอร์ชันนั้น      */
/* (URL เว็บแอปเดิม — Vercel / Netlify ไม่ต้องตั้งค่าใหม่)                                                */
/* ต้องเปิด "Google Apps Script API" ที่ script.google.com/home/usersettings และกด Run setupGitHubSync ครั้งเดียว */
/* ------------------------------------------------------------------ */

const GITHUB_RAW = 'https://raw.githubusercontent.com/thanakorn-ta/protection-fee/main/apps-script/';
const GITHUB_SYNC_JOB = 'githubSyncJob';

/** กด Run ครั้งเดียว: ให้สิทธิ์ + ตั้งตัวตั้งเวลาทุก 5 นาที + ซิงก์ทันที */
// สิทธิ์ที่การอัปเดตตัวเองต้องใช้ (Apps Script API) — Google อาจให้ผู้ใช้ติ๊กเลือกบางสิทธิ์ตอนอนุญาต
const GITHUB_SYNC_SCOPES = [
  'https://www.googleapis.com/auth/script.projects',
  'https://www.googleapis.com/auth/script.deployments',
  'https://www.googleapis.com/auth/script.external_request',
  'https://www.googleapis.com/auth/script.scriptapp',
];

/** สิทธิ์ที่ยังไม่ได้อนุญาต ([] = ครบ) */
function githubSyncMissingScopes_() {
  try {
    const info = ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL, GITHUB_SYNC_SCOPES);
    const have = info.getAuthorizedScopes ? info.getAuthorizedScopes() || [] : [];
    return GITHUB_SYNC_SCOPES.filter(s => have.indexOf(s) < 0);
  } catch (err) {
    return [];
  }
}

function setupGitHubSync() {
  // ขึ้นหน้าขอสิทธิ์ของ Google สำหรับสิทธิ์ที่ยังขาด (กด Run จากตัวแก้ไข)
  if (ScriptApp.requireScopes) ScriptApp.requireScopes(ScriptApp.AuthMode.FULL, GITHUB_SYNC_SCOPES);
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === GITHUB_SYNC_JOB).forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger(GITHUB_SYNC_JOB).timeBased().everyMinutes(5).create();
  const r = syncFromGitHub(true);
  console.log(JSON.stringify(r));
  return r;
}

function githubSyncJob() {
  const missing = githubSyncMissingScopes_();
  if (missing.length) { // ยังไม่ได้อนุญาต — ไม่เรียก API ให้ผิดพลาดซ้ำทุก 5 นาที
    PropertiesService.getScriptProperties().setProperty('GITHUB_SYNC_ERROR', nowText_() + ' ยังไม่ได้อนุญาตสิทธิ์: ' + missing.join(', ') + ' — กด Run setupGitHubSync');
    return;
  }
  try { syncFromGitHub(false); } catch (err) { console.error('githubSyncJob failed', err); }
}

/** ซิงก์ตอนนี้ (กด Run ได้) */
function syncFromGitHubNow() {
  const r = syncFromGitHub(true);
  console.log(JSON.stringify(r));
  return r;
}

function githubFetchRaw_(name) {
  const r = UrlFetchApp.fetch(GITHUB_RAW + encodeURIComponent(name) + '?t=' + Date.now(), { muteHttpExceptions: true, headers: { 'Cache-Control': 'no-cache' } });
  if (r.getResponseCode() !== 200) throw new Error('ดึง ' + name + ' จาก GitHub ไม่ได้ (HTTP ' + r.getResponseCode() + ')');
  return r.getContentText('UTF-8');
}

/** เรียก Apps Script API ของโปรเจ็กต์นี้ด้วยสิทธิ์ของเจ้าของ */
function scriptApi_(method, path, body) {
  const r = UrlFetchApp.fetch('https://script.googleapis.com/v1/projects/' + ScriptApp.getScriptId() + path, {
    method: method, contentType: 'application/json', headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    payload: body ? JSON.stringify(body) : undefined, muteHttpExceptions: true,
  });
  let j = {};
  try { j = JSON.parse(r.getContentText() || '{}'); } catch (err) { j = {}; }
  if (r.getResponseCode() >= 300) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.getResponseCode());
    const hint = /has not been used|disabled|SERVICE_DISABLED|not enabled/i.test(msg) ? ' — เปิด Google Apps Script API ที่ script.google.com/home/usersettings' : '';
    throw new Error('Apps Script API: ' + msg + hint);
  }
  return j;
}

function syncFromGitHub(force) {
  // กันซิงก์ซ้อนด้วย cache (ไม่ใช้ script lock — การจอง / บันทึกไม่ต้องรอการซิงก์)
  const cache = CacheService.getScriptCache();
  if (cache.get('GITHUB_SYNC_RUNNING')) return { skipped: 'กำลังซิงก์อยู่' };
  cache.put('GITHUB_SYNC_RUNNING', '1', 240);
  const lock = { releaseLock: () => cache.remove('GITHUB_SYNC_RUNNING') };
  const props = PropertiesService.getScriptProperties();
  try {
    const code = githubFetchRaw_('Code.gs');
    const html = githubFetchRaw_('Index.html');
    const manifest = githubFetchRaw_('appsscript.json');
    // ตรวจก่อนใช้ — ไฟล์ไม่ครบ / ไวยากรณ์ผิด / manifest ไม่ถูกต้อง → ไม่อัปเดต (ระบบเดิมทำงานต่อ)
    if (code.length < 50000 || code.indexOf('function doPost') < 0 || code.indexOf('function syncFromGitHub') < 0) throw new Error('Code.gs จาก GitHub ไม่ครบ');
    if (html.indexOf('<!DOCTYPE html>') < 0 || html.indexOf('</html>') < 0) throw new Error('Index.html จาก GitHub ไม่ครบ');
    let man;
    try { man = JSON.parse(manifest); } catch (err) { throw new Error('appsscript.json จาก GitHub ไม่ใช่ JSON'); }
    if (!man.webapp || (man.oauthScopes || []).indexOf('https://www.googleapis.com/auth/script.projects') < 0) throw new Error('appsscript.json จาก GitHub ขาด webapp / สิทธิ์ script.projects');
    try { new Function(code); } catch (err) { if (err instanceof SyntaxError) throw new Error('Code.gs จาก GitHub มีไวยากรณ์ผิด: ' + err.message); }
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, code + '\u0000' + html + '\u0000' + manifest, Utilities.Charset.UTF_8);
    const hash = Utilities.base64Encode(digest).replace(/[^A-Za-z0-9]/g, '').slice(0, 12);
    if (!force && props.getProperty('GITHUB_SYNC_HASH') === hash) return { upToDate: true, hash };

    const cur = scriptApi_('get', '/content');
    const isIndex = f => f.type === 'HTML' && f.name === 'Index';
    const same = (cur.files || []).every(f => {
      if (f.type === 'SERVER_JS') return f.source === code;
      if (isIndex(f)) return f.source === html;
      if (f.type === 'JSON') { try { return JSON.stringify(JSON.parse(f.source)) === JSON.stringify(man); } catch (err) { return false; } }
      return true;
    });
    if (!same) {
      // ชื่อไฟล์คงเดิม (เช่น "รหัส") เปลี่ยนเฉพาะเนื้อหา
      const files = (cur.files || []).map(f => ({
        name: f.name, type: f.type,
        source: f.type === 'SERVER_JS' ? code : isIndex(f) ? html : f.type === 'JSON' ? manifest : f.source,
      }));
      scriptApi_('put', '/content', { files });
    }
    // เวอร์ชันใหม่ + ชี้การทำให้ใช้งานได้เดิม (เว็บแอป) ไปที่เวอร์ชันนั้น — URL เดิม
    const deps = (scriptApi_('get', '/deployments').deployments || []).filter(d =>
      d.deploymentConfig && d.deploymentConfig.versionNumber && (d.entryPoints || []).some(e => e.entryPointType === 'WEB_APP'));
    deps.sort((a, b) => String(b.updateTime).localeCompare(String(a.updateTime)));
    const dep = deps[0];
    let version = dep ? dep.deploymentConfig.versionNumber : null;
    const deployed = props.getProperty('GITHUB_SYNC_DEPLOYED') === hash;
    if (dep && (!same || !deployed)) {
      version = scriptApi_('post', '/versions', { description: 'GitHub main ' + hash + ' · ' + nowText_() }).versionNumber;
      scriptApi_('put', '/deployments/' + dep.deploymentId, { deploymentConfig: {
        scriptId: ScriptApp.getScriptId(), versionNumber: version, manifestFileName: 'appsscript', description: 'GitHub main ' + hash,
      } });
      props.setProperty('GITHUB_SYNC_DEPLOYED', hash);
    }
    props.setProperty('GITHUB_SYNC_HASH', hash);
    props.setProperty('GITHUB_SYNC_AT', nowText_());
    props.deleteProperty('GITHUB_SYNC_ERROR');
    const out = { updated: !same, version, hash, deployment: dep ? dep.deploymentId.slice(0, 12) + '…' : 'ไม่พบเว็บแอป' };
    if (!same || !deployed) audit_('system', 'github_sync', '', '', out);
    return out;
  } catch (err) {
    try { props.setProperty('GITHUB_SYNC_ERROR', nowText_() + ' ' + String(err.message || err).slice(0, 300)); } catch (e) { /* ไม่เป็นไร */ }
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------------ */
/* แจ้งสมาชิกทุกคนเมื่อระบบมีเวอร์ชันใหม่ (ฟรี)                                    */
/* ------------------------------------------------------------------ */
// หน้าเว็บบน Vercel บอกเวอร์ชันของตัวเองที่ /api/version (เปลี่ยนเมื่อ Index.html / Code.gs / release-notes.json เปลี่ยน)
// ตัวตั้งเวลานี้ตรวจทุก 15 นาที — เวอร์ชันเปลี่ยน → ส่งแจ้งเตือน (Web Push) ถึงมือถือและคอมพิวเตอร์ของสมาชิกที่ใช้งานอยู่ทุกคน
// กดแจ้งเตือนแล้วเปิดเวอร์ชันล่าสุดเลย · คนที่เปิดแอปค้างไว้จะเห็นแถบ "อัปเดตตอนนี้" ในแอป (ไม่ต้องส่งลิงก์ใหม่)

const UPDATE_WATCH_JOB = 'updateWatchJob';

/** สร้างตัวตั้งเวลาตรวจเวอร์ชัน (เรียกจากตัวตั้งเวลารายชั่วโมง — ไม่ต้องกด Run) */
function ensureUpdateWatch_() {
  if (ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === UPDATE_WATCH_JOB)) return;
  ScriptApp.newTrigger(UPDATE_WATCH_JOB).timeBased().everyMinutes(15).create();
}

function updateWatchJob() {
  try { checkAppUpdate_(); } catch (err) { console.error('checkAppUpdate_ failed', err); }
}

/** เวอร์ชันปัจจุบันของหน้าเว็บ { id, note, date } — อ่านไม่ได้คืน null */
function appVersion_() {
  const r = UrlFetchApp.fetch(appUrl_().replace(/\/+$/, '') + '/api/version?t=' + Date.now(), { muteHttpExceptions: true, headers: { 'Cache-Control': 'no-cache' } });
  if (r.getResponseCode() !== 200) return null;
  try {
    const v = JSON.parse(r.getContentText());
    return v && /^[a-f0-9]{6,40}$/.test(String(v.id || '')) ? v : null;
  } catch (err) {
    return null;
  }
}

/** เวอร์ชันเปลี่ยนจากที่เคยเห็น → แจ้งสมาชิกทุกคน (ครั้งเดียวต่อเวอร์ชัน) · ครั้งแรกจำเวอร์ชันไว้เฉย ๆ */
function checkAppUpdate_() {
  const v = appVersion_();
  if (!v) return { skipped: 'อ่านเวอร์ชันไม่ได้' };
  const props = PropertiesService.getScriptProperties();
  const seen = props.getProperty('APP_BUILD_SEEN');
  if (seen === v.id) return { upToDate: v.id };
  props.setProperty('APP_BUILD_SEEN', v.id);
  if (!seen) return { first: v.id };
  const users = readUsers_(usersSheet_()).filter(u => u.status === 'active').map(u => u.username);
  const note = String(v.note || '').trim().slice(0, 140);
  const res = pushToUsers_(users, (user, badge) => ({
    title: 'Protection Fee อัปเดตเป็นเวอร์ชันใหม่',
    body: [note, 'แตะเพื่อเปิดเวอร์ชันล่าสุด (ไม่ต้องใช้ลิงก์ใหม่)'].filter(Boolean).join('\n'),
    badge, url: '/?updated=' + v.id, tag: 'pf-update',
  }), 'app_update', 'system');
  audit_('system', 'app_update_notify', PUSH_SHEET, '', { id: v.id, from: seen, note, users: users.length, sent: res.sent, failed: res.failed });
  return Object.assign({ id: v.id }, res);
}

/** ส่งแจ้งเตือนข้อความเดียวกัน (สร้างต่อคนด้วย build(user, badge)) ถึงทุกเครื่องของผู้ใช้ตามรายชื่อ — ไม่โยนข้อผิดพลาด */
function pushToUsers_(usernames, build, kind, by) {
  const res = { sent: 0, failed: 0, removed: 0 };
  try {
    const want = {};
    usernames.forEach(u => { want[u] = true; });
    const sh = pushSheet_();
    const subs = readPushSubs_(sh).filter(s => want[s.username] && PUSH_ENDPOINT_RE.test(s.endpoint));
    if (!subs.length) return res;
    const users = {};
    readUsers_(usersSheet_()).forEach(u => { users[u.username] = u; });
    const counts = pendingBadges_();
    const keys = pushKeys_();
    const cache = CacheService.getScriptCache();
    const reqs = subs.map(s => {
      const msg = build(users[s.username], badgeFor_(users[s.username], counts));
      cache.put(pushMsgKey_(s.endpoint), JSON.stringify(msg), PUSH_MSG_SECONDS);
      return {
        url: s.endpoint, method: 'post', payload: '', muteHttpExceptions: true,
        headers: { Authorization: vapidAuth_(s.endpoint, keys), TTL: '86400', Urgency: 'normal', Topic: 'pfupdate' },
      };
    });
    const gone = [];
    UrlFetchApp.fetchAll(reqs).forEach((r, i) => {
      const code = r.getResponseCode();
      if (code >= 200 && code < 300) res.sent++;
      else { res.failed++; if (code === 404 || code === 410 || code === 403) gone.push(subs[i]); }
    });
    if (gone.length) {
      withLock_(() => {
        const ends = {};
        gone.forEach(s => { ends[s.endpoint] = true; });
        readPushSubs_(sh).filter(s => ends[s.endpoint]).reverse().forEach(s => sh.deleteRow(s.row));
      });
      res.removed = gone.length;
    }
  } catch (err) {
    res.error = String((err && err.message) || err).slice(0, 300);
  }
  try {
    if (res.sent || res.failed || res.error) audit_(by || 'system', 'push_' + kind, PUSH_SHEET, '', res);
  } catch (err) {
    console.error('push audit failed', err);
  }
  return res;
}

/** กด Run เพื่อทดสอบ: อ่านเวอร์ชันของหน้าเว็บตอนนี้ (ไม่ส่งแจ้งเตือน) */
function showAppVersionNow() {
  const v = appVersion_();
  console.log(JSON.stringify({ live: v, seen: PropertiesService.getScriptProperties().getProperty('APP_BUILD_SEEN') }));
  return v;
}

/* ------------------------------------------------------------------ */
/* File Accrue ฉบับเพิ่มเติม: ส่งให้เองทันทีหลังข้อมูลรถคุ้มครองเปลี่ยน                       */
/* ------------------------------------------------------------------ */
// บันทึก / อนุมัติ / แก้ไข / ย้ายวันที่ / ยกเลิกการใช้รถ → ตาราง EXAT / BEM เปลี่ยน (afterLogSaved_)
// → รอให้กรอกเสร็จ (ไม่มีการเปลี่ยนแปลงใหม่ราว 3 นาที) แล้วส่ง File Accrue ฉบับเพิ่มเติมของเดือนนั้นอัตโนมัติ
// ส่งเฉพาะเดือนที่ส่งฉบับแรกไปแล้ว และยอดเปลี่ยนจากฉบับล่าสุด · หัวเรื่องบอก "ส่งเพิ่มเติม ครั้งที่ N" ของรอบเดือนนั้น
// ไม่ต้องรอผู้ดูแลระบบกดส่ง · ปิดได้ด้วยการปิด "ส่งอัตโนมัติ" ในหน้า File Accrue

const ACCRUE_CHANGE_JOB = 'accrueChangeJob';
const ACCRUE_CHANGE_WAIT_MS = 3 * 60 * 1000;

/** จดเดือนที่ข้อมูลเปลี่ยน แล้วตั้งเวลาส่งฉบับเพิ่มเติม (ไม่ส่งระหว่างที่ผู้ใช้รอผลการบันทึก) */
function markAccrueChange_(dates) {
  const s = accrueSettings_();
  if (!s.autoSend) return;
  const props = PropertiesService.getScriptProperties();
  let list = [];
  try { list = JSON.parse(props.getProperty('ACCRUE_DIRTY') || '[]'); } catch (err) { list = []; }
  (dates || []).forEach(iso => {
    const mm = /^(\d{4})-(\d{2})/.exec(String(iso || ''));
    const k = mm ? mm[1] + '_' + Number(mm[2]) : '';
    if (k && list.indexOf(k) < 0) list.push(k);
  });
  if (!list.length) return;
  props.setProperty('ACCRUE_DIRTY', JSON.stringify(list));
  props.setProperty('ACCRUE_CHANGE_AT', String(Date.now()));
  scheduleAccrueChange_(ACCRUE_CHANGE_WAIT_MS);
}

function scheduleAccrueChange_(ms) {
  if (ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === ACCRUE_CHANGE_JOB)) return; // ตั้งไว้แล้ว — ตอนทำงานจะตรวจเวลาเอง
  ScriptApp.newTrigger(ACCRUE_CHANGE_JOB).timeBased().after(Math.max(60 * 1000, ms)).create();
}

function accrueChangeJob() {
  const props = PropertiesService.getScriptProperties();
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === ACCRUE_CHANGE_JOB).forEach(t => ScriptApp.deleteTrigger(t));
  const s = accrueSettings_();
  if (!s.autoSend) { props.deleteProperty('ACCRUE_DIRTY'); return; }
  const quiet = Date.now() - Number(props.getProperty('ACCRUE_CHANGE_AT') || 0);
  if (quiet < ACCRUE_CHANGE_WAIT_MS - 30 * 1000) { scheduleAccrueChange_(ACCRUE_CHANGE_WAIT_MS - quiet); return; } // ยังกรอกต่ออยู่
  let error = null;
  const ran = accrueLease_(() => {
    let list = [];
    try { list = JSON.parse(props.getProperty('ACCRUE_DIRTY') || '[]'); } catch (err) { list = []; }
    props.deleteProperty('ACCRUE_DIRTY');
    list.forEach(k => {
      const [y, m] = k.split('_').map(Number);
      if (!(y > 2000 && m >= 1 && m <= 12)) return;
      if (!props.getProperty('ACCRUE_SENT_' + y + '_' + m)) return; // ยังไม่เคยส่งฉบับแรก — รอรอบตามวันที่กำหนด
      try { accrueDailyCheck_(s, y, m, props, ''); } catch (err) { error = error || err; } // ยอดไม่เปลี่ยน = ไม่ส่ง
    });
  });
  if (!ran) scheduleAccrueChange_(5 * 60 * 1000); // มีรอบส่งอื่นทำงานอยู่ — ลองใหม่
  if (error) throw error;
}
