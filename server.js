const express = require('express');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Redis } = require('@upstash/redis');
let webpush = null;
try { webpush = require('web-push'); } catch { console.warn('!!! web-push package missing: push notifications disabled (run npm install) !!!'); }

// ====== ENV (set these on Render) ======
// UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
// JWT_SECRET, ADMIN_USER, ADMIN_PASS
// ZAPUPI_KEY (your zap_key), BASE_URL (e.g. https://yourapp.onrender.com, no trailing slash)
// ZAPUPI_WEBHOOK_TOKEN (random secret appended to the webhook URL as ?t=...)
// GOOGLE_CLIENT_ID (optional: enables Sign in with Google; can also be pasted in Admin > Customize)
// ZAPUPI_API (optional, default https://pay.zapupi.com/api), ALLOW_ZAPUPI_TEST=1 (only to accept test-mode payments in production)
const crypto = require('crypto');
// Android app notifications (Firebase). Set FIREBASE_SERVICE_ACCOUNT (the service-account JSON) on Render to enable.
let fcm = null;
try { if (process.env.FIREBASE_SERVICE_ACCOUNT) { const fb = require('firebase-admin'); fb.initializeApp({ credential: fb.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) }); fcm = fb.messaging(); console.log('FCM ready'); } } catch (e) { console.warn('FCM init failed:', e.message); }
const zlib = require('zlib');
const fsRaw = require('fs');
const IS_PROD = !!process.env.RENDER || process.env.NODE_ENV === 'production';
const {
  ADMIN_USER = 'admin', ADMIN_PASS = '', ZAPUPI_KEY, ZAPUPI_WEBHOOK_TOKEN = '', BASE_URL = '',
  ZAPUPI_API = 'https://pay.zapupi.com/api', ALLOW_ZAPUPI_TEST, PORT = 3000, ALLOW_MEMORY_DB, ALLOW_REDIS_IMAGES,
  CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET, GOOGLE_CLIENT_ID
} = process.env;
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === 'change-me') {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('!!! JWT_SECRET not set: using a random one (everyone is logged out on each restart). Set it in Render. !!!');
}
const ADMIN_ENABLED = ADMIN_PASS.length >= 8 && ADMIN_PASS !== 'admin123';
if (!ADMIN_ENABLED) console.warn('!!! ADMIN_PASS missing/weak (min 8 chars, not admin123): admin login is DISABLED !!!');

const SITE = BASE_URL.replace(/\/+$/, '');
if (!ZAPUPI_KEY) console.warn('!!! ZAPUPI_KEY missing: deposits are DISABLED !!!');
else if (!ZAPUPI_WEBHOOK_TOKEN) console.warn('!!! ZAPUPI_WEBHOOK_TOKEN not set: webhook URL has no secret. Payments are still verified server-to-server, but set a token anyway. !!!');

const redis = process.env.UPSTASH_REDIS_REST_URL
  ? new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN })
  : (() => {
    if (IS_PROD && ALLOW_MEMORY_DB !== '1') { console.error('UPSTASH_REDIS_REST_URL missing in production. Refusing to start with a volatile in-memory DB (set ALLOW_MEMORY_DB=1 to override).'); process.exit(1); }
    console.warn('!!! UPSTASH env missing: in-memory store (data lost on restart) !!!');
    const mem = new Map();
    return { get: async k => mem.get(k) ?? null, set: async (k, x) => { mem.set(k, x); }, rpush: async () => {} };
  })();

const DEFAULT = () => ({
  users: {}, games: [
    { id: 'g1', name: 'BR SURVIVAL', image: '' },
    { id: 'g2', name: 'PER KILL MATCHES', image: '' },
    { id: 'g3', name: 'LONE WOLF 2v2', image: '' }
  ],
  matches: [], joins: [], deposits: [], withdrawals: [], txns: [], notices: [], promos: [], tickets: [], logs: [], schedules: [], autoNotifs: [],
  adminPush: [], adminAlerts: [], bots: [], botWins: [],
  settings: {
    appName: 'WolfClash', logo: '', announcement: 'Welcome! Play fair.',
    signupBonus: 0, referrerBonus: 0, referralMinEntry: 0,
    minDeposit: 10, maxDeposit: 1000, minWithdraw: 50,
    depositBonus: [{ dep: 50, bonus: 10 }, { dep: 100, bonus: 20 }, { dep: 200, bonus: 40 }, { dep: 300, bonus: 50 }, { dep: 500, bonus: 100 }],
    maintenance: false, maintenanceMsg: 'Under maintenance. Please check back shortly.', banners: [], images: {}, dailyReward: 1, withdrawFee: 0, maxWithdrawPerDay: 1, rules: '1. Hacks and teaming are not allowed.\n2. The room ID is shared shortly before the match.\n3. The admin’s decision is final.', telegram: '', whatsapp: '', googleClientId: '', chatEnabled: true, chatAutoReply: '', chatCanned: ['Please share your username and the transaction / match ID.', 'Your payment is being checked. Please wait 10 minutes.', 'Issue resolved. Thank you for your patience! 🙏'], chatQuick: ['Deposit not credited', 'Withdrawal issue', 'Prize not received', 'Match or result issue'], chatHours: 'Support replies within a few minutes (10 AM - 11 PM)', menuLinks: [], faqList: [],
    features: { addCash: true, withdraw: true, daily: true, referral: true, promo: true, leaderboard: true, google: true, rules: true },
    theme: {}, about: 'About us', faq: 'FAQ', terms: 'Terms & Conditions', privacy: 'Privacy Policy', contact: 'support@example.com'
  }
});

let db = null;
let chain = Promise.resolve();
const lock = fn => (chain = chain.then(fn, fn));
async function load() {
  db = (await redis.get('arenadb')) || DEFAULT();
  if (typeof db === 'string') db = JSON.parse(db);
  const d = DEFAULT();
  Object.keys(d).forEach(k => { if (db[k] === undefined) db[k] = d[k]; });
  Object.keys(d.settings).forEach(k => { if (db.settings[k] === undefined) db.settings[k] = d.settings[k]; });
  migrate();
}
const archive = []; // ledger rows trimmed from the live list are appended to Redis list "ledger:archive" (never discarded)
async function save() {
  try {
    await redis.set('arenadb', JSON.stringify(db));
    if (archive.length) { const rows = archive.splice(0).map(r => JSON.stringify(r)); try { await redis.rpush('ledger:archive', ...rows); } catch (e) { archive.push(...rows.map(r => JSON.parse(r))); } }
  } catch (e) {
    console.error('Redis save failed:', e.message);
    try { await load(); } catch { /* keep going; error below tells the client */ }
    const err = new Error('Could not save to database. Nothing was changed, please retry.'); err.status = 503; throw err;
  }
}
const uid = () => crypto.randomBytes(6).toString('hex');
const wid = () => { let i; do i = Math.floor(1e5 + Math.random() * 9e5); while (db.withdrawals.some(w => w.id === i)); return i; }; // unique withdrawal number
const istDay = (t = Date.now()) => new Date(t + 19800000).toISOString().slice(0, 10); // calendar day in India (IST)
const num = (v, d = 0) => (isFinite(+v) ? +v : d);
const SZ = { Solo: 1, Duo: 2, Squad: 4 };
const sizeOf = m => SZ[m.type] || 1;
function migrateTickets() { // old ticket system removed: fold every old ticket into that user's live chat so no history is lost
  const old = db.tickets.filter(t => !t.chat); if (!old.length) return;
  old.forEach(t => {
    let c = db.tickets.find(x => x.uid === t.uid && x.chat);
    if (!c) { c = { id: uid(), uid: t.uid, username: t.username, subject: '💬 Live Chat', msgs: [], status: 'open', at: t.at, chat: true, userSeenAt: 0, adminSeenAt: 0 }; db.tickets.push(c); }
    (t.msgs || []).forEach((m, i) => c.msgs.push({ from: m.from, text: (i === 0 && t.subject ? '[' + t.subject + '] ' : '') + m.text, at: m.at }));
    c.msgs.sort((a, b) => a.at - b.at); c.msgs = c.msgs.slice(-300);
    c.at = Math.max(c.at || 0, ...c.msgs.map(m => m.at));
  });
  db.tickets = db.tickets.filter(t => t.chat);
}
function migrate() { // assign slots to old joins
  migrateTickets();
  db.matches.forEach(m => {
    const sz = sizeOf(m), js = db.joins.filter(j => j.matchId === m.id), used = new Set(js.filter(j => j.slot).map(j => j.slot + '-' + j.pos));
    js.filter(j => !j.slot).forEach(j => { for (let s = 1; s <= m.slots && !j.slot; s++) for (let p = 0; p < sz && !j.slot; p++) if (!used.has(s + '-' + p)) { j.slot = s; j.pos = p; used.add(s + '-' + p); } if (!j.slot) { j.slot = m.slots + 1; j.pos = 0; } });
  });
}
const isBotUid = id => String(id).startsWith('bot:');
const notify = (to, title, body, image) => { if (Array.isArray(to)) { to = to.filter(x => !isBotUid(x)); if (!to.length) return 0; } db.notices.unshift({ id: uid(), title, body, image: image || '', to, at: Date.now() }); db.notices = db.notices.slice(0, 500); return queuePush(to, title, body, image); };

// ====== WEB PUSH (phone / browser notifications) ======
// VAPID keys are generated once and kept in Redis ("vapid"), so no extra env setup is needed.
let pushReady = false, vapidPublic = '';
async function initPush() {
  if (!webpush) return;
  try {
    let v = await redis.get('vapid');
    if (typeof v === 'string') v = JSON.parse(v);
    if (!v || !v.publicKey || !v.privateKey) { v = webpush.generateVAPIDKeys(); await redis.set('vapid', JSON.stringify(v)); console.log('Generated new VAPID keys'); }
    const subject = process.env.VAPID_SUBJECT || (SITE.startsWith('https://') ? SITE : 'mailto:admin@example.com');
    webpush.setVapidDetails(subject, v.publicKey, v.privateKey);
    vapidPublic = v.publicKey; pushReady = true;
  } catch (e) { console.error('Push init failed:', e.message); }
}
function pushTargets(to) { // to = array of user ids, or null/undefined = everyone
  const ids = Array.isArray(to) ? to : Object.keys(db.users), out = [];
  for (const id of ids) { const u = db.users[id]; if (u && !u.banned && u.push) for (const s of u.push) out.push({ uid: u.id, sub: s }); }
  return out;
}
async function sendAll(targets, payload) {
  const dead = [];
  for (let i = 0; i < targets.length; i += 20) {
    await Promise.all(targets.slice(i, i + 20).map(async t => {
      try { await webpush.sendNotification(t.sub, payload, { TTL: 86400, urgency: 'high' }); }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) dead.push(t); else console.warn('push failed', e.statusCode || e.message, String(e.body || '').slice(0, 160)); }
    }));
  }
  if (dead.length) lock(async () => { // device uninstalled / permission revoked: forget it
    dead.forEach(t => {
      if (t.uid === '__admin') { db.adminPush = (db.adminPush || []).filter(p => p.endpoint !== t.sub.endpoint); return; }
      const u = db.users[t.uid]; if (u && u.push) u.push = u.push.filter(p => p.endpoint !== t.sub.endpoint);
    });
    await save().catch(() => {});
  });
}
function queuePush(to, title, body, image) { queueFcm(to, title, body, image); return queueWebPush(to, title, body, image); }
function queueFcm(to, title, body, image) {
  if (!fcm || !db || db.settings.pushEnabled === false) return 0;
  const ids = Array.isArray(to) ? to : Object.keys(db.users), targets = [];
  for (const id of ids) { const u = db.users[id]; if (u && !u.banned && u.fcm) for (const t of u.fcm) targets.push({ uid: u.id, token: t.token }); }
  if (!targets.length) return 0;
  const img = String(image || '');
  setImmediate(async () => {
    const dead = [];
    try {
      for (let i = 0; i < targets.length; i += 500) {
        const chunk = targets.slice(i, i + 500);
        const r = await fcm.sendEachForMulticast({ tokens: chunk.map(t => t.token), notification: { title: String(title || db.settings.appName).slice(0, 80), body: String(body || '').slice(0, 220), ...(/^https:\/\//.test(img) ? { imageUrl: img } : {}) }, android: { priority: 'high', notification: { channelId: 'wolfclash' } } });
        r.responses.forEach((x, k) => { if (!x.success && x.error && /not-registered|invalid-registration-token/.test(x.error.code || '')) dead.push(chunk[k]); else if (!x.success) console.warn('fcm failed', x.error && x.error.code); });
      }
    } catch (e) { console.error('fcm error', e.message); }
    if (dead.length) lock(async () => { dead.forEach(t => { const u = db.users[t.uid]; if (u && u.fcm) u.fcm = u.fcm.filter(x => x.token !== t.token); }); await save().catch(() => {}); });
  });
  return targets.length;
}
function queueWebPush(to, title, body, image) {
  if (!pushReady || !db || db.settings.pushEnabled === false) return 0;
  const targets = pushTargets(to); if (!targets.length) return 0;
  const logo = db.settings.logo || '', img = String(image || '');
  const payload = JSON.stringify({ title: String(title || db.settings.appName).slice(0, 80), body: String(body || '').slice(0, 220), url: '/', icon: /^https:\/\//.test(logo) ? logo : '', image: /^https:\/\//.test(img) ? img : '' });
  setImmediate(() => sendAll(targets, payload).catch(e => console.error('push error', e.message)));
  return targets.length;
}

const fT = t => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
// ====== TELEGRAM ALERTS (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID on Render) ======
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '', TG_CHATS = String(process.env.TELEGRAM_CHAT_ID || '').split(',').map(x => x.trim()).filter(Boolean), TG_CHAT = TG_CHATS.join(','); // several chats/groups: TELEGRAM_CHAT_ID=111,222,-100333
if (!TG_TOKEN || !TG_CHAT) console.warn('!!! TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set: Telegram alerts are DISABLED !!!');
async function tgSend(text) {
  if (!TG_TOKEN || !TG_CHATS.length) return { ok: false, error: 'Telegram is not configured (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)' };
  const errs = [];
  await Promise.all(TG_CHATS.map(async chat => {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ chat_id: chat, text: String(text).slice(0, 3500), disable_web_page_preview: true })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) { console.warn('Telegram failed for', chat, ':', j.description || r.status); errs.push(chat + ': ' + (j.description || 'HTTP ' + r.status)); }
    } catch (e) { console.warn('Telegram failed for', chat, ':', e.message); errs.push(chat + ': ' + e.message); }
  }));
  return errs.length ? { ok: false, error: errs.join(' | ') } : { ok: true };
}
const tg = text => { tgSend(text); }; // fire and forget, never blocks or breaks a request
// Admin alert: saved in the panel list (db.adminAlerts) and sent to Telegram
function adminNotify(title, body) {
  db.adminAlerts = db.adminAlerts || [];
  db.adminAlerts.unshift({ id: uid(), title, body, at: Date.now() });
  db.adminAlerts = db.adminAlerts.slice(0, 100);
  tg(title + '\n' + body);
  return 0;
}

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' });
  if (IS_PROD) res.set('Strict-Transport-Security', 'max-age=15552000');
  if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(cors(BASE_URL ? { origin: [BASE_URL, 'https://localhost', 'capacitor://localhost'] } : {})); // localhost = the Android app
const hits = new Map();
const rl = (max, ms) => (req, res, next) => {
  if (req.method !== 'POST') return next();
  const k = req.baseUrl + req.path + '|' + req.ip, now = Date.now(), h = (hits.get(k) || []).filter(t => now - t < ms);
  if (h.length >= max) return res.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
  h.push(now); hits.set(k, h); if (hits.size > 5000) hits.clear(); next();
};
app.use(express.json({ limit: '3mb' }));
app.use(express.urlencoded({ extended: true }));

app.use(['/api/login', '/api/signup', '/api/admin/login', '/api/google/exchange', '/api/google/complete'], rl(10, 15 * 60e3));
app.use(['/api/deposit', '/api/withdraw', '/api/promo', '/api/daily', '/api/join', '/api/change-slot', '/api/password', '/api/admin/upload', '/api/push/subscribe'], rl(30, 60e3));
app.use((req, res, next) => { // gzip big text/JSON responses: 3-5x smaller on mobile data
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const send = res.send;
  res.send = function (body) {
    try {
      const ct = String(res.getHeader('Content-Type') || '');
      if (!res.getHeader('Content-Encoding') && typeof body === 'string' && body.length > 1024 && /json|text|javascript/.test(ct)) {
        const buf = zlib.gzipSync(body, { level: 5 });
        res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Vary', 'Accept-Encoding');
        return send.call(this, buf);
      }
    } catch (e) { /* fall through to the plain response */ }
    return send.call(this, body);
  };
  next();
});
app.post('/api/chat', rl(30, 60e3));
app.use('/api', (req, res, next) => {
  if (db && db.settings.maintenance && !req.path.startsWith('/admin') && req.path !== '/settings' && req.path !== '/webhook') return res.status(503).json({ error: db.settings.maintenanceMsg });
  next();
});
const wrap = fn => (req, res) =>
  lock(async () => {
    try { await fn(req, res); }
    catch (e) { console.error(e); if (!res.headersSent) res.status(e.status || 500).json({ error: e.message || 'Server error' }); }
  });
const fail = (m, s = 400) => { const e = new Error(m); e.status = s; throw e; };

function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  try { return jwt.verify(t, JWT_SECRET); } catch { fail('Login required', 401); }
}
const user = req => { const p = auth(req); const u = db.users[p.id]; if (!u || p.admin || (p.pv || 0) !== (u.pv || 0)) fail('Login required', 401); if (u.banned) fail('Account banned', 403); return u; };
const admin = req => { const p = auth(req); if (!p.admin) fail('Admin only', 403); };
const total = u => u.dep + u.win + u.bonus;
const pub = u => ({ id: u.id, username: u.username, dep: u.dep, win: u.win, bonus: u.bonus, total: total(u), matches: u.matches, kills: u.kills, earning: u.earning, refCode: u.username, name: [u.firstName, u.lastName].filter(Boolean).join(' ') });
function tx(u, type, wallet, amt, note) {
  db.txns.unshift({ id: Math.floor(1e6 + Math.random() * 9e6), uid: u.id, type, wallet, amt, bal: u[wallet], note, at: Date.now() });
  archive.push(...db.txns.splice(5000));
}

// ====== AUTH ======
app.post('/api/signup', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const ref = String(req.body.ref || '').trim().toLowerCase();
  const firstName = String(req.body.firstName || '').trim().slice(0, 30), lastName = String(req.body.lastName || '').trim().slice(0, 30);
  const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!firstName) fail('Enter your first name');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) fail('Username 3-20 chars (a-z, 0-9, _)');
  if (!/^[6-9]\d{9}$/.test(phone)) fail('Enter a valid 10-digit mobile number');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) fail('Enter a valid email address');
  if (password.length < 6) fail('Password min 6 chars');
  if (Object.values(db.users).some(u => u.username === username) || db.bots.some(b => b.username.toLowerCase() === username)) fail('Username already taken');
  if (Object.values(db.users).some(u => u.phone === phone)) fail('This mobile number is already registered');
  if (Object.values(db.users).some(u => u.email === email)) fail('This email is already registered');
  const u = { id: uid(), username, firstName, lastName, phone, email, hash: bcrypt.hashSync(password, 10), dep: 0, win: 0, bonus: 0, matches: 0, kills: 0, earning: 0, createdAt: Date.now(), referredBy: null, refPaid: false };
  if (ref) { const r = Object.values(db.users).find(x => x.username === ref); if (r && r.id !== u.id) u.referredBy = r.id; }
  const sb = num(db.settings.signupBonus);
  if (sb > 0 && u.referredBy) { u.bonus += sb; tx(u, 'credit', 'bonus', sb, 'Register bonus'); }
  db.users[u.id] = u;
  await save();
  tg(`🆕 New user: ${u.username}` + (u.referredBy ? ' (referred)' : '') + `\nTotal users: ${Object.keys(db.users).length}`);
  res.json({ token: jwt.sign({ id: u.id, pv: u.pv || 0 }, JWT_SECRET, { expiresIn: '60d' }), user: pub(u) });
}));


// ====== SIGN IN WITH GOOGLE (free; uses Google's tokeninfo endpoint, no extra package) ======
const googleId = () => ((db && db.settings.googleClientId) || GOOGLE_CLIENT_ID || '').trim();
const googleOn = () => !!googleId() && !(db && db.settings.features && db.settings.features.google === false);
const gCodes = new Map(); // one-time codes (60 s) handed to the browser after Google redirects back
const gCookie = req => (/(?:^|;\s*)g_csrf_token=([^;]+)/.exec(req.headers.cookie || '') || [])[1];
async function verifyGoogle(idToken) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.aud !== googleId() || !/^(https:\/\/)?accounts\.google\.com$/.test(j.iss || '') || String(j.email_verified) !== 'true' || !j.email || +j.exp * 1000 < Date.now()) fail('Google sign-in failed. Please try again.', 401);
  return { sub: String(j.sub), email: String(j.email).toLowerCase(), name: String(j.name || ''), given: String(j.given_name || ''), family: String(j.family_name || '') };
}
const sessionFor = u => ({ token: jwt.sign({ id: u.id, pv: u.pv || 0 }, JWT_SECRET, { expiresIn: '60d' }), user: pub(u) });
// Google redirects the browser here (POST). We verify, then bounce back to the app with a one-time code.
app.post('/api/google/redirect', (req, res) => lock(async () => {
  try {
    if (!googleOn()) throw new Error('off');
    const b = req.body || {}; if (!b.g_csrf_token || b.g_csrf_token !== gCookie(req)) throw new Error('csrf');
    const g = await verifyGoogle(String(b.credential || ''));
    const code = crypto.randomBytes(16).toString('hex');
    gCodes.set(code, { g, at: Date.now() }); if (gCodes.size > 500) for (const [k, v] of gCodes) if (Date.now() - v.at > 60e3) gCodes.delete(k);
    res.redirect('/app#/gc/' + code);
  } catch (e) { console.error('google redirect:', e.message); res.redirect('/app#/gerr'); }
}));
app.post('/api/google/exchange', wrap(async (req, res) => {
  if (!googleOn()) fail('Google sign-in is not enabled', 403);
  const code = String(req.body.code || ''), e = gCodes.get(code); gCodes.delete(code);
  if (!e || Date.now() - e.at > 60e3) fail('Google sign-in expired. Please try again.', 401);
  const g = e.g, users = Object.values(db.users);
  const u = users.find(x => x.googleId === g.sub) || users.find(x => x.email === g.email);
  if (u) {
    if (u.banned) fail('Account banned', 403);
    if (!u.googleId) { u.googleId = g.sub; await save(); }
    return res.json(sessionFor(u));
  }
  // brand-new user: needs a username + mobile number once (wallet and withdraw need them)
  const base = (g.email.split('@')[0] || 'player').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 14) || 'player';
  let sug = base.length >= 3 ? base : base + 'play'; while (users.some(x => x.username === sug)) sug = base.slice(0, 14) + Math.floor(100 + Math.random() * 900);
  res.json({ needProfile: true, pending: jwt.sign({ gp: 1, ...g }, JWT_SECRET, { expiresIn: '15m' }), email: g.email, name: g.name, suggest: sug });
}));
app.post('/api/google/complete', wrap(async (req, res) => {
  if (!googleOn()) fail('Google sign-in is not enabled', 403);
  let g; try { g = jwt.verify(String(req.body.pending || ''), JWT_SECRET); if (!g.gp) throw 0; } catch { fail('Google sign-in expired. Please try again.', 401); }
  const username = String(req.body.username || '').trim().toLowerCase(), ref = String(req.body.ref || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) fail('Username 3-20 chars (a-z, 0-9, _)');
  if (!/^[6-9]\d{9}$/.test(phone)) fail('Enter a valid 10-digit mobile number');
  const users = Object.values(db.users);
  if (users.some(x => x.username === username) || db.bots.some(b => b.username.toLowerCase() === username)) fail('Username already taken');
  if (users.some(x => x.phone === phone)) fail('This mobile number is already registered');
  if (users.some(x => x.email === g.email || x.googleId === g.sub)) fail('This Google account is already registered. Go back and sign in again.');
  const u = { id: uid(), username, firstName: (g.given || g.name || username).slice(0, 30), lastName: (g.family || '').slice(0, 30), phone, email: g.email, googleId: g.sub, hash: bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10), dep: 0, win: 0, bonus: 0, matches: 0, kills: 0, earning: 0, createdAt: Date.now(), referredBy: null, refPaid: false };
  if (ref) { const r = users.find(x => x.username === ref); if (r) u.referredBy = r.id; }
  const sb = num(db.settings.signupBonus);
  if (sb > 0 && u.referredBy) { u.bonus += sb; tx(u, 'credit', 'bonus', sb, 'Register bonus'); }
  db.users[u.id] = u; await save();
  tg(`🆕 New user (Google): ${u.username}` + (u.referredBy ? ' (referred)' : '') + `\nTotal users: ${Object.keys(db.users).length}`);
  res.json(sessionFor(u));
}));

const loginFails = new Map();
app.post('/api/login', wrap(async (req, res) => {
  const idn = String(req.body.username || '').trim().toLowerCase();
  const fk = idn.slice(0, 60), nowT = Date.now(), fl = (loginFails.get(fk) || []).filter(t => nowT - t < 15 * 60e3);
  if (fl.length >= 8) fail('Too many wrong attempts for this account. Try again in 15 minutes.', 429);
  const digits = idn.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const u = Object.values(db.users).find(x => x.username === idn || (x.email && x.email === idn) || (x.phone && digits && x.phone === digits));
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.hash)) { fl.push(nowT); if (loginFails.size > 5000) loginFails.clear(); loginFails.set(fk, fl); fail('Wrong login details or password', 401); }
  loginFails.delete(fk);
  if (u.banned) fail('Account banned', 403);
  res.json({ token: jwt.sign({ id: u.id, pv: u.pv || 0 }, JWT_SECRET, { expiresIn: '60d' }), user: pub(u) });
}));

app.get('/api/me', wrap(async (req, res) => res.json(pub(user(req)))));

// ====== PUBLIC / HOME ======
app.get('/api/settings', wrap(async (req, res) => {
  const s = db.settings;
  res.json({ maintenance: s.maintenance, maintenanceMsg: s.maintenanceMsg, banners: s.banners, images: s.images || {}, dailyReward: s.dailyReward, withdrawFee: s.withdrawFee, rules: s.rules, telegram: s.telegram, whatsapp: s.whatsapp, appName: s.appName, pushEnabled: s.pushEnabled !== false, logo: s.logo, announcement: s.announcement, depositBonus: s.depositBonus, minDeposit: s.minDeposit, maxDeposit: s.maxDeposit, minWithdraw: s.minWithdraw, referrerBonus: s.referrerBonus, signupBonus: s.signupBonus, referralMinEntry: s.referralMinEntry, about: s.about, faq: s.faq, terms: s.terms, privacy: s.privacy, contact: s.contact, googleClientId: googleId(), features: s.features, theme: s.theme || {}, menuLinks: s.menuLinks || [], chatEnabled: s.chatEnabled !== false, chatQuick: s.chatQuick || [], chatHours: s.chatHours || '', faqList: s.faqList || [] });
}));

app.get('/api/games', wrap(async (req, res) => {
  res.json(db.games.map(g => ({ ...g, count: db.matches.filter(m => m.gameId === g.id && m.status === 'upcoming').length, paidCount: db.matches.filter(m => m.gameId === g.id && m.status === 'upcoming' && num(m.fee) > 0).length, freeCount: db.matches.filter(m => m.gameId === g.id && m.status === 'upcoming' && !(num(m.fee) > 0)).length })));
}));

const roomOpen = m => m.status === 'ongoing' || !m.roomShowMins || Date.now() >= m.time - m.roomShowMins * 6e4;
const matchView = (m, u) => {
  const joined = db.joins.filter(j => j.matchId === m.id), sz = sizeOf(m);
  const mySeats = u ? joined.filter(j => j.uid === u.id) : [], mine = mySeats[0];
  return { bot: !!m.isBot, renameMax: RENAME_MAX, renameClose: m.time - RENAME_CLOSE_MS, mySeats: mySeats.map(j => ({ slot: j.slot, pos: j.pos, ign: j.ign || '', left: Math.max(0, RENAME_MAX - (j.renames || 0)) })), id: m.id, gameId: m.gameId, title: m.title, image: m.image, time: m.time, prize: m.prize, perKill: m.perKill, fee: m.fee, type: m.type, map: m.map, slots: m.slots, size: sz, capacity: m.slots * sz, filled: joined.length, status: m.status, joined: !!mine, mine: mine ? { slot: mine.slot, pos: mine.pos } : null, seats: joined.map(j => ({ slot: j.slot, pos: j.pos, ign: j.ign, bot: !!j.bot, me: !!(u && j.uid === u.id) })), rankPrizes: m.rankPrizes || [], splitPrize: !!m.splitPrize, room: mine && m.status === 'upcoming' || mine && m.status === 'ongoing' ? (roomOpen(m) ? { id: m.roomId, pass: m.roomPass } : { hidden: true, showAt: m.time - m.roomShowMins * 6e4 }) : null, result: m.status === 'resulted' ? m.result : null };
};
app.get('/api/matches', wrap(async (req, res) => {
  const u = (() => { try { return user(req); } catch { return null; } })();
  const { game, status = 'upcoming' } = req.query;
  let list = db.matches.filter(m => (!game || m.gameId === game) && m.status === status);
  if (status === 'resulted') list = list.filter(m => db.joins.some(j => j.matchId === m.id)); // no players = not shown
  if (status === 'cancelled') list = list.filter(m => m.refunded === undefined || m.refunded > 0);
  list.sort((a, b) => status === 'resulted' ? b.time - a.time : a.time - b.time);
  res.json(list.slice(0, 100).map(m => matchView(m, u)));
}));

app.get('/api/match/:id', wrap(async (req, res) => {
  const u = (() => { try { return user(req); } catch { return null; } })();
  const m = db.matches.find(x => x.id === req.params.id);
  if (!m) fail('Match not found', 404);
  res.json(matchView(m, u));
}));

// Registered players of a match (team, position, in-game name and ID)
app.get('/api/match/:id/joinings', wrap(async (req, res) => {
  const u = user(req), m = db.matches.find(x => x.id === req.params.id); if (!m) fail('Match not found', 404);
  const rows = db.joins.filter(j => j.matchId === m.id).sort((a, b) => (a.slot || 0) - (b.slot || 0) || (a.pos || 0) - (b.pos || 0))
    .map(j => ({ team: j.slot || 0, pos: String.fromCharCode(65 + (j.pos || 0)), ign: j.ign || '', gid: j.gid || '', mine: j.uid === u.id, bot: !!j.bot }));
  res.json({ id: m.id, title: m.title, rows });
}));
app.post('/api/join', wrap(async (req, res) => {
  const u = user(req);
  const m = db.matches.find(x => x.id === req.body.matchId);
  if (!m || m.status !== 'upcoming') fail('Match not available');
  if (m.isBot) fail('This is a BOT match: only bots play in it');
  if (m.regDeadline && Date.now() > m.regDeadline) fail('Registration is closed');
  const sz = sizeOf(m);
  // seats: [{slot,pos,ign}] — in Duo/Squad one user can take 1..N seats of their team at once (the old single slot/pos/ign format still works)
  const seats = (Array.isArray(req.body.seats) && req.body.seats.length ? req.body.seats : [{ slot: req.body.slot, pos: req.body.pos, ign: req.body.ign }])
    .slice(0, 8).map(s => ({ slot: Math.floor(num(s && s.slot)), pos: Math.floor(num(s && s.pos)), ign: String((s && s.ign) || '').trim().slice(0, 30), gid: String((s && s.gid) || '').replace(/\D/g, '').slice(0, 15) }));
  const joined = db.joins.filter(j => j.matchId === m.id), mine = joined.filter(j => j.uid === u.id);
  if (mine.length && sz === 1) fail('Already joined');
  if (mine.length + seats.length > sz) fail(mine.length ? 'Your team’s seats are already booked' : `In ${m.type} you can take at most ${sz} seat(s)`);
  const team = mine.length ? mine[0].slot : seats[0].slot;
  const usedPos = new Set();
  for (const s of seats) {
    if (!s.ign) fail('In-game name required');
    if (s.slot < 1 || s.slot > m.slots || s.pos < 0 || s.pos >= sz) fail('Choose a slot first');
    if (s.slot !== team) fail('All seats must belong to the same team');
    if (usedPos.has(s.pos)) fail('The same seat was selected twice');
    usedPos.add(s.pos);
    if (joined.some(j => j.slot === s.slot && j.pos === s.pos)) fail('This slot was just taken, please choose another');
  }
  if (joined.length + seats.length > m.slots * sz) fail('Joining full');
  const unit = num(m.fee), fee = unit * seats.length;
  if (total(u) < fee) fail('Insufficient balance. Please add cash.');
  let rem = fee;
  for (const w of ['dep', 'bonus', 'win']) { const t = Math.min(u[w], rem); if (t > 0) { u[w] -= t; rem -= t; tx(u, 'debit', w, t, 'Joined ' + m.title + (seats.length > 1 ? ` (${seats.length} seats)` : '')); } }
  seats.forEach(s => db.joins.push({ id: uid(), matchId: m.id, uid: u.id, ign: s.ign, gid: s.gid, slot: s.slot, pos: s.pos, at: Date.now() }));
  if (!u.ign) u.ign = seats[0].ign;
  if (!mine.length) u.matches++;
  if (joined.length + seats.length >= m.slots * sz && !m.fullNotified) { // match full: alert the admin
    m.fullNotified = true;
    adminNotify('Match FULL ✅: ' + m.title, `${m.title} (${fT(m.time)}) is full (${m.slots * sz}/${m.slots * sz}). Get the room ID and password ready.`);
    log('Match full: ' + m.title);
  }
  // referral reward on first paid match
  if (unit > 0 && unit >= num(db.settings.referralMinEntry) && u.referredBy && !u.refPaid) {
    const r = db.users[u.referredBy]; const rb = num(db.settings.referrerBonus);
    u.refPaid = true;
    if (r && rb > 0) { r.bonus += rb; tx(r, 'credit', 'bonus', rb, 'Referral reward: ' + u.username); }
  }
  await save();
  res.json({ ok: true, user: pub(u) });
}));

app.post('/api/change-slot', wrap(async (req, res) => {
  const u = user(req); const m = db.matches.find(x => x.id === req.body.matchId);
  if (!m || m.status !== 'upcoming') fail('Match not available');
  if (m.isBot) fail('This is a BOT match: only bots play in it');
  const mine = db.joins.filter(j => j.matchId === m.id && j.uid === u.id); if (!mine.length) fail('Join the match first');
  const sz = sizeOf(m), slot = Math.floor(num(req.body.slot)), pos = Math.floor(num(req.body.pos));
  if (mine.length > 1) { // multi-seat: the whole team moves together to the new team (A, B, … stay the same)
    if (slot < 1 || slot > m.slots) fail('Choose a slot');
    if (mine.some(me => db.joins.some(j => j.matchId === m.id && j.slot === slot && j.pos === me.pos && !mine.includes(j)))) fail('Slot already booked');
    mine.forEach(me => { me.slot = slot; });
  } else {
    if (slot < 1 || slot > m.slots || pos < 0 || pos >= sz) fail('Choose a slot');
    if (db.joins.some(j => j.matchId === m.id && j.slot === slot && j.pos === pos)) fail('Slot already booked');
    mine[0].slot = slot; mine[0].pos = pos;
  }
  await save(); res.json({ ok: true });
}));
// Players may change their in-game name after joining: at most RENAME_MAX times per seat, until RENAME_CLOSE_MS before the match starts
const RENAME_MAX = 3, RENAME_CLOSE_MS = 3 * 60e3;
app.post('/api/rename', wrap(async (req, res) => {
  const u = user(req); const m = db.matches.find(x => x.id === req.body.matchId);
  if (!m || m.status !== 'upcoming') fail('Match not available');
  if (m.isBot) fail('This is a BOT match');
  if (Date.now() >= m.time - RENAME_CLOSE_MS) fail('Names are locked 3 minutes before the match starts');
  const mine = db.joins.filter(j => j.matchId === m.id && j.uid === u.id); if (!mine.length) fail('Join the match first');
  const j = mine.length === 1 ? mine[0] : mine.find(x => x.slot === Math.floor(num(req.body.slot)) && x.pos === Math.floor(num(req.body.pos)));
  if (!j) fail('Choose which seat to rename');
  const ign = String(req.body.ign || '').trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!ign) fail('In-game name required');
  if (ign === j.ign) fail('This is already your name');
  if ((j.renames || 0) >= RENAME_MAX) fail('You have used all ' + RENAME_MAX + ' name changes for this seat');
  j.ign = ign; j.renames = (j.renames || 0) + 1;
  await save(); res.json({ ok: true, ign, left: RENAME_MAX - j.renames });
}));
app.get('/api/my-matches', wrap(async (req, res) => {
  const u = user(req);
  const st = req.query.status || 'upcoming';
  const ids = db.joins.filter(j => j.uid === u.id).map(j => j.matchId);
  res.json(db.matches.filter(m => ids.includes(m.id) && m.status === st).map(m => matchView(m, u)));
}));

app.get('/api/leaderboard', wrap(async (req, res) => {
  const range = req.query.range || 'monthly';
  const since = range === 'weekly' ? Date.now() - 7 * 864e5 : range === 'monthly' ? Date.now() - 30 * 864e5 : 0;
  const agg = {};
  db.txns.filter(t => t.type === 'prize' && t.at >= since).forEach(t => { agg[t.uid] = (agg[t.uid] || 0) + t.amt; });
  const bw = {}; (db.botWins || []).filter(w => w.at >= since).forEach(w => { const o = bw[w.botId] = bw[w.botId] || { name: w.name, win: 0, bot: true }; o.win += w.amt; });
  const rows = [...Object.entries(agg).map(([id, w]) => ({ name: db.users[id]?.username || '?', win: w })), ...Object.values(bw)].sort((a, b) => b.win - a.win).slice(0, 50); // bots carry bot:true
  res.json(rows);
}));

app.get('/api/wallet', wrap(async (req, res) => {
  const u = user(req);
  res.json({ ...pub(u), history: db.txns.filter(t => t.uid === u.id).slice(0, 50), deposits: db.deposits.filter(d => d.uid === u.id).slice(-30).reverse(), withdrawals: db.withdrawals.filter(w => w.uid === u.id).slice(-30).reverse() });
}));

app.get('/api/transactions', wrap(async (req, res) => {
  const u = user(req), t = String(req.query.type || '');
  res.json(db.txns.filter(x => x.uid === u.id && (t === 'debit' ? x.type === 'debit' : t === 'credit' ? x.type !== 'debit' : true)).slice(0, 200));
}));
app.get('/api/notifications', wrap(async (req, res) => { const u = user(req); res.json(db.notices.filter(n => !n.to || n.to.includes(u.id)).slice(0, 50)); }));

// ====== PUSH SUBSCRIPTIONS ======
app.get('/api/push/key', (req, res) => res.json({ key: pushReady ? vapidPublic : null }));
app.post('/api/push/subscribe', wrap(async (req, res) => {
  const u = user(req), s = req.body && req.body.sub;
  if (!pushReady) fail('Push not available', 400);
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 600 || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') fail('Invalid subscription');
  const had = (u.push || []).some(p => p.endpoint === s.endpoint);
  Object.values(db.users).forEach(x => { if (x.push) x.push = x.push.filter(p => p.endpoint !== s.endpoint); }); // a device belongs to ONE account
  u.push = (u.push || []).concat({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh.slice(0, 200), auth: s.keys.auth.slice(0, 100) }, at: Date.now() }).slice(-5);
  await save();
  res.json({ ok: true });
}));
app.post('/api/push/test', wrap(async (req, res) => {
  const u = user(req);
  if (!pushReady) fail('Push is not available on the server', 400);
  const subs = u.push || []; if (!subs.length) fail('No device registered. Turn Push notifications off and on again.', 400);
  const payload = JSON.stringify({ title: 'Notifications are on ✅', body: 'You will now get match, wallet and result alerts.', url: '/', icon: '' });
  let sent = 0, last = '';
  await Promise.all(subs.map(async s => { try { await webpush.sendNotification(s, payload, { TTL: 300, urgency: 'high' }); sent++; } catch (e) { last = String(e.statusCode || e.message); console.warn('push test failed', last); if (e.statusCode === 404 || e.statusCode === 410) u.push = (u.push || []).filter(p => p.endpoint !== s.endpoint); } }));
  await save();
  if (!sent) fail('Could not reach your device (' + last + '). Turn notifications off and on again.', 400);
  res.json({ ok: true, sent });
}));
app.post('/api/push/unsubscribe', wrap(async (req, res) => {
  const u = user(req), ep = String((req.body && req.body.endpoint) || '');
  if (u.push) { u.push = u.push.filter(p => p.endpoint !== ep); await save(); }
  res.json({ ok: true });
}));
app.post('/api/fcm/register', wrap(async (req, res) => {
  const u = user(req), t = String((req.body && req.body.token) || '');
  if (t.length < 50 || t.length > 600) fail('Invalid token');
  Object.values(db.users).forEach(x => { if (x.fcm) x.fcm = x.fcm.filter(p => p.token !== t); }); // a device belongs to ONE account
  u.fcm = (u.fcm || []).concat({ token: t, at: Date.now() }).slice(-5);
  await save();
  res.json({ ok: true });
}));
app.get('/manifest.json', (q, r) => { r.type('application/manifest+json'); r.set('Cache-Control', 'no-cache'); r.sendFile(path.join(__dirname, 'manifest.json')); });
app.get(['/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png'], (q, r) => r.set('Cache-Control', 'public,max-age=86400').sendFile(path.join(__dirname, q.path.slice(1))));
app.get('/.well-known/assetlinks.json', (q, r) => { r.type('application/json'); r.set('Cache-Control', 'no-cache'); r.sendFile(path.join(__dirname, 'assetlinks.json')); });
app.get('/sw.js', (q, r) => { r.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); r.type('application/javascript'); r.sendFile(path.join(__dirname, 'sw.js')); });

// ====== DEPOSIT (ZAPUPI) ======
function bonusFor(amount) {
  const t = db.settings.depositBonus.filter(x => amount >= x.dep).sort((a, b) => b.dep - a.dep)[0];
  return t ? num(t.bonus) : 0;
}
// ZapUPI call (JSON body, zap_key always added server-side, never sent to the browser)
async function zapPost(endpoint, body) {
  let r;
  try {
    r = await fetch(`${ZAPUPI_API}/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ zap_key: ZAPUPI_KEY, ...body }), signal: AbortSignal.timeout(8000) });
  } catch (e) { fail('Payment gateway unreachable, try again', 502); }
  const j = await r.json().catch(() => null);
  if (!j || typeof j !== 'object') fail('Payment gateway returned an invalid reply', 502);
  return j;
}
app.post('/api/deposit', wrap(async (req, res) => {
  const u = user(req);
  const amount = Math.floor(num(req.body.amount));
  if (amount < db.settings.minDeposit || amount > db.settings.maxDeposit) fail(`Amount ${db.settings.minDeposit}-${db.settings.maxDeposit}`);
  if (!ZAPUPI_KEY) fail('Payment gateway not configured', 503);
  if (db.deposits.filter(x => x.uid === u.id && x.status === 'pending' && Date.now() - x.at < 30 * 60e3).length >= 5) fail('Too many unfinished payments. Please finish one or wait a few minutes.', 429);
  // Same amount, still unpaid, made in the last 10 minutes: give back the SAME payment link (no duplicate orders)
  const same = db.deposits.find(x => x.uid === u.id && x.status === 'pending' && x.amount === amount && x.url && Date.now() - x.at < 10 * 60e3);
  if (same) return res.json({ orderId: same.id, url: same.url, reused: true });
  const orderId = 'ORD' + Date.now() + crypto.randomBytes(3).toString('hex'); // unique per payment
  // Save the pending order FIRST, so a webhook can never arrive for an order we don't know about
  const d = { id: orderId, uid: u.id, amount, status: 'pending', at: Date.now() };
  db.deposits.push(d);
  await save();
  const payload = { order_id: orderId, amount: String(amount), remark: u.id };
  if (SITE) {
    payload.success_url = payload.failed_url = payload.timeout_url = SITE + '/app'; // back into the app after paying
    if (ZAPUPI_WEBHOOK_TOKEN) payload.webhook_url = `${SITE}/api/webhook?t=${encodeURIComponent(ZAPUPI_WEBHOOK_TOKEN)}`;
  }
  let j;
  try { j = await zapPost('create-order', payload); }
  catch (e) { d.status = 'failed'; await save().catch(() => {}); throw e; }
  const url = String(j.payment_url || (j.data && j.data.payment_url) || '');
  if (String(j.status).toLowerCase() !== 'success' || !/^https:\/\//i.test(url)) {
    console.error('ZapUPI create-order rejected:', JSON.stringify(j).slice(0, 300));
    d.status = 'failed'; await save();
    fail('Gateway error: ' + String(j.message || 'try again').slice(0, 100), 502);
  }
  d.url = url; await save();
  res.json({ orderId, url });
}));

// Confirms the payment with ZapUPI (never trusts the webhook body), then credits the wallet exactly once.
// Runs inside the global lock (wrap / lock), so two concurrent calls can't double-credit.
async function settleDeposit(d) {
  if (!ZAPUPI_KEY || !['pending', 'failed'].includes(d.status)) return d; // approved / under review = final
  const j = await zapPost('order-status', { order_id: d.id });
  const o = j.data;
  if (!o || typeof o !== 'object') return d; // unknown order / gateway error: leave as is
  if (o.order_id !== undefined && String(o.order_id) !== d.id) return d;
  const st = String(o.status || '').toLowerCase();
  if (st === 'success') {
    const txn = String(o.txn_id || '').slice(0, 100), env = String(o.environment || '').toLowerCase();
    if ((env === 'test' || /^DUMMY/i.test(txn)) && IS_PROD && ALLOW_ZAPUPI_TEST !== '1') { console.warn('Ignoring TEST-mode payment for', d.id); return d; }
    const gAmt = Number(o.amount), gPaid = o.pay_amount === undefined ? gAmt : Number(o.pay_amount);
    const u = db.users[d.uid];
    const dupTxn = txn && db.deposits.some(x => x !== d && x.status === 'approved' && x.txnId === txn);
    if (!u || !isFinite(gAmt) || !isFinite(gPaid) || Math.abs(gAmt - d.amount) > 0.001 || gPaid + 0.001 < d.amount || dupTxn) {
      d.status = 'review'; d.note = `Gateway said ${o.amount}/${o.pay_amount}, expected ${d.amount}${dupTxn ? ' (duplicate txn)' : ''}`;
      console.error('Deposit needs manual review:', d.id, d.note); log('Deposit flagged for review ' + d.id);
      tg(`⚠️ Deposit needs manual review\nOrder: ${d.id}\nUser: ${u ? u.username : d.uid}\nAmount: ₹${d.amount}\n${d.note}`);
      await save(); return d;
    }
    u.dep += d.amount; tx(u, 'credit', 'dep', d.amount, 'Deposit of orderId: ' + d.id);
    const b = bonusFor(d.amount);
    if (b > 0) { u.bonus += b; tx(u, 'credit', 'bonus', b, 'Deposit bonus'); }
    d.status = 'approved'; d.txnId = txn; d.utr = String(o.utr || '').slice(0, 40); d.paidAt = Date.now();
    notify([u.id], 'Deposit successful ✅', `₹${d.amount} added to your wallet` + (b > 0 ? ` + ₹${b} bonus` : ''));
    tg(`💰 Deposit successful\nUser: ${u.username}\nAmount: ₹${d.amount}` + (b > 0 ? ` (+₹${b} bonus)` : '') + `\nOrder: ${d.id}`);
    await save();
  } else if (st === 'failed' && d.status === 'pending') { d.status = 'failed'; await save(); }
  return d;
}
app.get('/api/deposit/check/:id', wrap(async (req, res) => {
  const u = user(req);
  const d = db.deposits.find(x => x.id === req.params.id && x.uid === u.id);
  if (!d) fail('Not found', 404);
  await settleDeposit(d);
  res.json({ status: d.status, user: pub(u) });
}));

// Settles every recent unpaid order of this user (used when the app is reopened after paying in a UPI app)
app.post('/api/deposit/sync', wrap(async (req, res) => {
  const u = user(req);
  const mine = db.deposits.filter(x => x.uid === u.id && x.url && ['pending', 'failed'].includes(x.status) && Date.now() - x.at < 24 * 3600e3).slice(-5);
  let approved = 0;
  for (const d of mine) { const was = d.status; try { await settleDeposit(d); } catch (e) { console.warn('sync failed', d.id, e.message); } if (was !== 'approved' && d.status === 'approved') approved++; }
  res.json({ approved, pending: mine.some(d => d.status === 'pending' && Date.now() - d.at < 35 * 60e3), user: pub(u) });
}));
// Safety net: even if the webhook never arrives and the user never comes back, credit paid orders within a minute
async function sweepDeposits() {
  const list = db.deposits.filter(d => d.url && d.status === 'pending' && Date.now() - d.at > 30e3 && Date.now() - d.at < 3 * 3600e3).slice(-5);
  for (const d of list) { try { await settleDeposit(d); } catch (e) { console.warn('sweep failed', d.id, e.message); } }
}

// ZapUPI webhook. The body is only used to learn WHICH order changed; the real status/amount come from the
// server-to-server order-status call above. ?t=<ZAPUPI_WEBHOOK_TOKEN> keeps random callers out.
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
app.post('/api/webhook', (req, res) => {
  if (ZAPUPI_WEBHOOK_TOKEN && !safeEq(req.query.t || '', ZAPUPI_WEBHOOK_TOKEN)) return res.status(401).json({ error: 'unauthorized' });
  const id = String((req.body && req.body.order_id) || '').trim().slice(0, 60);
  if (!id) return res.json({ status: 'ok' });
  lock(async () => {
    try {
      const d = db.deposits.find(x => x.id === id);
      if (d) await settleDeposit(d);
      res.json({ status: 'ok' }); // unknown orders also get 200 so ZapUPI stops retrying
    } catch (e) {
      console.error('Webhook failed for', id, e.message);
      if (!res.headersSent) res.status(503).json({ status: 'retry' }); // transient (gateway/DB down): ask ZapUPI to retry
    }
  });
});

// ====== WITHDRAW ======
app.post('/api/withdraw', wrap(async (req, res) => {
  const u = user(req);
  const amount = Math.floor(num(req.body.amount));
  const method = String(req.body.method || 'UPI').slice(0, 20);
  const upi = String(req.body.upi || '').trim().slice(0, 60);
  if (!/^[\w.\-]{2,}@[\w]{2,}$/.test(upi)) fail('Enter a valid UPI ID');
  if (amount < db.settings.minWithdraw) fail('Minimum withdraw ₹' + db.settings.minWithdraw);
  if (amount > u.win) fail('Win balance is too low');
  if (db.withdrawals.some(w => w.uid === u.id && w.status === 'pending')) fail('You already have a pending request');
  const today = istDay();
  if (db.withdrawals.filter(w => w.uid === u.id && istDay(w.at) === today && w.status !== 'rejected').length >= num(db.settings.maxWithdrawPerDay, 1)) fail('Daily withdraw limit reached');
  const fee = Math.round(amount * num(db.settings.withdrawFee)) / 100;
  u.win -= amount; tx(u, 'debit', 'win', amount, 'Withdraw request');
  db.withdrawals.push({ id: wid(), uid: u.id, username: u.username, method, upi, amount, fee, payout: amount - fee, status: 'pending', at: Date.now() });
  await save();
  tg(`💸 New withdrawal request\nUser: ${u.username}\nAmount: ₹${amount} (fee ₹${fee}, pay ₹${amount - fee})\nUPI: ${upi}`);
  res.json({ ok: true, user: pub(u) });
}));

// ====== ADMIN ======
app.post('/api/admin/login', wrap(async (req, res) => {
  if (!ADMIN_ENABLED) fail('Admin login disabled: set a strong ADMIN_PASS in Render', 503);
  const eq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
  if (!(eq(req.body.username, ADMIN_USER) & eq(req.body.password, ADMIN_PASS))) fail('Wrong admin login', 401);
  res.json({ token: jwt.sign({ admin: true }, JWT_SECRET, { expiresIn: '12h' }) });
}));
app.get('/api/admin/stats', wrap(async (req, res) => {
  admin(req);
  res.json({ dbKB: Math.round(JSON.stringify(db).length / 1024), banned: Object.values(db.users).filter(u => u.banned).length, liabilities: Object.values(db.users).reduce((a, u) => a + u.win + u.dep + u.bonus, 0), pendingDeposits: db.deposits.filter(d => d.status === 'pending').length, pushUsers: Object.values(db.users).filter(u => u.push && u.push.length).length, openTickets: db.tickets.filter(t => t.chat && t.msgs.some(m => m.from === 'user' && m.at > (t.adminSeenAt || 0))).length, users: Object.keys(db.users).length, matches: db.matches.length, pendingWithdraw: db.withdrawals.filter(w => w.status === 'pending').length, depositTotal: db.deposits.filter(d => d.status === 'approved').reduce((a, d) => a + d.amount, 0), withdrawTotal: db.withdrawals.filter(w => w.status === 'approved').reduce((a, d) => a + d.amount, 0) });
}));
app.get('/api/admin/users', wrap(async (req, res) => { admin(req); res.json(Object.values(db.users).map(u => ({ ...pub(u), banned: !!u.banned, createdAt: u.createdAt, push: (u.push || []).length }))); }));
app.post('/api/admin/user/:id', wrap(async (req, res) => {
  admin(req);
  const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  const { action, wallet = 'dep', amount = 0 } = req.body;
  log('User ' + action + ' ' + u.username);
  if (action === 'ban') u.banned = true;
  else if (action === 'unban') u.banned = false;
  else if ((action === 'add' || action === 'deduct') && ['dep', 'win', 'bonus'].includes(wallet)) {
    const a = num(amount), reason = String(req.body.reason || '').trim().slice(0, 120);
    if (a <= 0) fail('Amount must be positive'); if (reason.length < 3) fail('Reason is required for balance adjustments');
    const d = action === 'add' ? a : Math.min(a, u[wallet]);
    u[wallet] += action === 'add' ? d : -d;
    tx(u, action === 'add' ? 'credit' : 'debit', wallet, d, 'Admin adjustment by ' + ADMIN_USER + ': ' + reason);
    log('Adjust ' + action + ' ' + d + ' ' + wallet + ' ' + u.username + ' (' + reason + ')');
  } else fail('Unknown action');
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/games', wrap(async (req, res) => { admin(req); res.json(db.games); }));
app.post('/api/admin/game', wrap(async (req, res) => {
  admin(req);
  const { id, name, image } = req.body;
  if (id) { const g = db.games.find(x => x.id === id); if (g) { g.name = name; g.image = image || ''; } }
  else db.games.push({ id: uid(), name, image: image || '' });
  await save(); res.json({ ok: true });
}));
app.delete('/api/admin/game/:id', wrap(async (req, res) => { admin(req); db.games = db.games.filter(g => g.id !== req.params.id); await save(); res.json({ ok: true }); }));
app.get('/api/admin/matches', wrap(async (req, res) => {
  admin(req);
  res.json(db.matches.slice().reverse().map(m => ({ ...m, size: sizeOf(m), players: db.joins.filter(j => j.matchId === m.id).map(j => ({ uid: j.uid, ign: j.ign, slot: j.slot, pos: j.pos, username: db.users[j.uid]?.username || (j.bot ? ((db.bots.find(x => 'bot:' + x.id === j.uid) || {}).username || 'bot') : undefined), bot: !!j.bot })) })));
}));
app.post('/api/admin/match', wrap(async (req, res) => {
  admin(req);
  const b = req.body;
  const data = { gameId: b.gameId, title: String(b.title || ''), image: b.image || '', time: new Date(b.time).getTime() || Date.now(), prize: num(b.prize), perKill: num(b.perKill), fee: num(b.fee), type: b.type || 'Solo', map: b.map || '', slots: Math.max(1, Math.floor(num(b.slots, 20))),
    ...(b.regDeadline !== undefined ? { regDeadline: b.regDeadline ? new Date(b.regDeadline).getTime() || 0 : 0 } : {}),
    ...(b.roomShowMins !== undefined ? { roomShowMins: Math.max(0, Math.floor(num(b.roomShowMins))) } : {}), roomId: b.roomId || '', roomPass: b.roomPass || '', rankPrizes: (Array.isArray(b.rankPrizes) ? b.rankPrizes : []).map(x => num(x)).filter(x => x > 0).slice(0, 50), splitPrize: !!b.splitPrize };
  const botFlag = b.isBot === undefined ? undefined : !!b.isBot;
  const botIds = Array.isArray(b.botIds) ? [...new Set(b.botIds.map(String))].filter(id => db.bots.some(x => x.id === id)) : undefined;
  let saved;
  if (b.id) { const m = db.matches.find(x => x.id === b.id); if (!m) fail('No match', 404);
    const willBot = botFlag === undefined ? !!m.isBot : botFlag, nsz = SZ[data.type] || 1;
    if (willBot && db.joins.some(j => j.matchId === m.id && !isBotUid(j.uid))) fail('Real players already joined this match, so it cannot be a BOT match');
    const capChanged = data.slots !== m.slots || nsz !== sizeOf(m);
    if (m.isBot && (!willBot || (capChanged && m.status === 'upcoming'))) db.joins = db.joins.filter(j => !(j.matchId === m.id && isBotUid(j.uid))); // bots are seated again
    else if (!willBot && db.joins.some(j => j.matchId === m.id && (j.slot > data.slots || j.pos >= nsz))) fail('Some players’ slots are outside the new setting — move or kick them first');
    Object.assign(m, data); m.fullNotified = false; m.isBot = willBot;
    if (botIds !== undefined) m.botIds = botIds;
    if (!willBot) { delete m.botIds; delete m.botShort; delete m.isBot; }
    saved = m; }
  else { saved = { id: uid(), status: 'upcoming', ...data, ...(botFlag ? { isBot: true, botIds: botIds || [] } : {}) }; db.matches.push(saved); }
  if (saved.isBot) fillBots(saved);
  await save(); res.json({ ok: true, botShort: !!saved.botShort });
}));
app.post('/api/admin/match/:id/status', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  if (!['upcoming', 'ongoing'].includes(m.status)) fail('Only upcoming or ongoing matches can be changed');
  if (['upcoming', 'ongoing'].includes(req.body.status)) m.status = req.body.status;
  if (m.isBot && m.status === 'ongoing' && !m.ongoingAt) m.ongoingAt = Date.now();
  await save(); res.json({ ok: true });
}));
// Cancel and refund the exact entry fee to every joined user (the caller runs save())
function cancelAndRefund(m, msg) {
  const fee = num(m.fee), js = db.joins.filter(j => j.matchId === m.id);
  const seen = new Set(); // a user can hold several seats: refund each seat’s fee, but reduce the matches count only once
  js.forEach(j => { const u = db.users[j.uid]; if (u) { if (fee > 0) { u.dep += fee; tx(u, 'credit', 'dep', fee, 'Refund: ' + m.title); } if (!seen.has(j.uid)) { seen.add(j.uid); u.matches = Math.max(0, u.matches - 1); } } });
  if (js.length) notify([...new Set(js.map(j => j.uid))], 'Match cancelled: ' + m.title, msg || 'Entry fee has been refunded.');
  db.joins = db.joins.filter(j => j.matchId !== m.id);
  m.status = 'cancelled'; m.cancelledAt = Date.now(); m.refunded = js.length;
  return js.length;
}
// delete a match for good; unfinished matches are cancelled and refunded first
function removeMatch(m) {
  if (m.status === 'upcoming' || m.status === 'ongoing') cancelAndRefund(m);
  db.joins = db.joins.filter(j => j.matchId !== m.id);
  db.matches = db.matches.filter(x => x.id !== m.id);
}
app.post('/api/admin/matches/delete', wrap(async (req, res) => {
  admin(req); const ids = new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String)); if (!ids.size) fail('Select matches');
  const list = db.matches.filter(m => ids.has(m.id)); list.forEach(removeMatch);
  log('Deleted ' + list.length + ' match(es)'); await save(); res.json({ ok: true, deleted: list.length });
}));
app.post('/api/admin/match/:id/cancel', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m || m.status === 'resulted' || m.status === 'cancelled') fail('Cannot cancel');
  cancelAndRefund(m); log('Match cancelled+refunded: ' + m.title);
  await save(); res.json({ ok: true });
}));

// Auto: match is not full at start time -> cancel + refund + create the same match on the next date at the same time
const DAY = 864e5;
function autoProcessMatches() {
  const now = Date.now(); let changed = 0;
  const before = db.matches.length; db.matches = db.matches.filter(m => !(m.status === 'cancelled' && m.autoCancelled)); changed += before - db.matches.length; // clear old auto-cancelled matches
  for (const m of db.matches.slice()) {
    if (m.isBot) { // BOT match: bots fill it, it goes Ongoing by itself at start time (no refunds, no real money)
      if (m.status === 'upcoming') { if (fillBots(m)) changed++; if (m.time && m.time <= now && !m.botShort) { m.status = 'ongoing'; m.ongoingAt = now; log('BOT match started: ' + m.title); changed++; } }
      continue;
    }
    if (m.status !== 'upcoming' || !m.time || m.time > now) continue;
    if (db.joins.filter(j => j.matchId === m.id).length >= m.slots * sizeOf(m)) continue; // full: the admin handles it
    const n = cancelAndRefund(m, 'The match did not fill up, so it was cancelled and your entry fee was refunded. A new match has been scheduled for the next date at the same time.');
    if (m.scheduleId) {
      if (n > 0) { log(`Auto-cancel (not full) + refund ${n} player(s): ${m.title} (the daily schedule will create the next match automatically)`); tg(`❌ Match auto-cancelled (not full): ${m.title}\nRefunded ${n} player(s).`); }
      db.matches = db.matches.filter(x => x.id !== m.id); changed++; continue; // removed from the matches list (no alert if nobody joined)
    }
    let t = m.time + DAY; while (t <= now) t += DAY; // next date, same time (always in the future)
    const { id, status, cancelledAt, result, fullNotified, rescheduledTo, autoCancelled, refunded, ...rest } = m;
    const nm = { ...rest, id: uid(), status: 'upcoming', time: t };
    if (m.regDeadline) nm.regDeadline = m.regDeadline + (t - m.time);
    db.matches.push(nm);
    db.matches = db.matches.filter(x => x.id !== m.id);
    if (n > 0) { log(`Auto-cancel (not full) + refund ${n} player(s): ${m.title} -> new match ${fT(t)}`); tg(`❌ Match auto-cancelled (not full): ${m.title}\nRefunded ${n} player(s). New match: ${fT(t)}`); }
    changed++;
  }
  return changed;
}

// ====== DAILY SCHEDULE: matches are created automatically every day (time in IST) ======
const IST_MS = 19800000;
const timeLabel = ms => new Date(ms + IST_MS).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).toUpperCase();
function slotMinutes(s) {
  const st = String(s.time || '').match(/^(\d{1,2}):(\d{2})$/); if (!st || +st[1] > 23 || +st[2] > 59) return [];
  const start = +st[1] * 60 + +st[2], en = String(s.endTime || '').match(/^(\d{1,2}):(\d{2})$/), gap = Math.floor(num(s.gapMins));
  if (!en || !(gap >= 5)) return [start];
  let end = +en[1] * 60 + +en[2]; if (end < start) end += 1440;
  const out = []; for (let t = start; t <= end && out.length < 96; t += gap) out.push(t);
  return out;
}
function runSchedules() {
  const now = Date.now(); let made = 0;
  for (const s of db.schedules || []) {
    if (!s.active) continue;
    const slots = slotMinutes(s); if (!slots.length) continue;
    const horizon = Math.min(72, Math.max(1, num(s.aheadHours, 24))) * 36e5;
    const ist = new Date(now + IST_MS), gm = (db.games || []).find(g => g.id === s.gameId);
    for (let off = 0; off <= 3; off++) for (const mins of slots) {
      const base = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + off, 0, mins) - IST_MS;
      if (base <= now || base > now + horizon) continue;
      if (Array.isArray(s.days) && s.days.length && !s.days.includes(new Date(base + IST_MS).getUTCDay())) continue;
      if (db.matches.some(m => m.scheduleId === s.id && m.time === base)) continue; // not re-created even if the match was cancelled or resulted
      s.seq = (s.seq || 0) + 1;
      let raw = String(s.title || '').trim() || (gm ? gm.name : 'Match');
      if (!/\{n\}|\{time\}/.test(raw) && slots.length > 1) raw += ' {time}';
      const title = raw.replace('{n}', String(s.seq + num(s.startNo))).replace('{time}', timeLabel(base));
      db.matches.push({ id: uid(), status: 'upcoming', scheduleId: s.id, gameId: s.gameId, title, image: s.image || '', time: base, prize: num(s.prize), perKill: num(s.perKill), fee: num(s.fee), type: s.type || 'Solo', map: s.map || '', slots: Math.max(1, Math.floor(num(s.slots, 20))),
        regDeadline: num(s.regMins) > 0 ? base - num(s.regMins) * 6e4 : 0, roomShowMins: Math.max(0, Math.floor(num(s.roomShowMins))), roomId: '', roomPass: '', rankPrizes: (s.rankPrizes || []).map(x => num(x)).filter(x => x > 0).slice(0, 50), splitPrize: !!s.splitPrize });
      made++;
    }
  }
  return made;
}

// ====== AUTO NOTIFICATIONS: admin picks time (IST), frequency and message ======
function broadcast(title, body, image) {
  db.notices.unshift({ id: uid(), title, body, image: image || '', at: Date.now() });
  db.notices = db.notices.slice(0, 500);
  return queuePush(null, title, body, image);
}
const istKey = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
function runAutoNotifs() {
  const now = Date.now(); let sent = 0;
  const ist = new Date(now + IST_MS), nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes(), today = istKey(now), dow = ist.getUTCDay();
  for (const a of db.autoNotifs || []) {
    if (!a.active) continue;
    const [hh, mm] = String(a.time || '').split(':').map(Number); if (!(hh >= 0 && hh < 24 && mm >= 0 && mm < 60)) continue;
    const t = hh * 60 + mm;
    if (nowMin < t || nowMin >= t + 60) continue; // fires within an hour after the chosen time (covers a sleeping server)
    if (a.lastKey === today) continue;
    if (a.freq === 'once' && a.date !== today) continue;
    if (a.freq === 'days' && !(a.days || []).includes(dow)) continue;
    a.lastKey = today; if (a.freq === 'once') a.active = false;
    broadcast(a.title, a.body, a.image); sent++;
  }
  return sent;
}
function runAutoMatches() {
  if (!db) return;
  lock(async () => {
    try { if (autoProcessMatches() + runSchedules() + runAutoNotifs()) await save(); }
    catch (e) { console.error('auto match job failed:', e.message); }
  });
}

// ====== Schedule admin routes ======
app.get('/api/admin/schedules', wrap(async (req, res) => { admin(req); res.json(db.schedules); }));
app.post('/api/admin/schedule', wrap(async (req, res) => {
  admin(req); const b = req.body;
  const tm = String(b.time || '').match(/^(\d{1,2}):(\d{2})$/); if (!tm || +tm[1] > 23 || +tm[2] > 59) fail('Enter the time in HH:MM format (IST)');
  if (!(SZ[b.type || 'Solo'])) fail('Invalid type');
  const data = { active: b.active !== false, gameId: b.gameId || '', title: String(b.title || '').trim().slice(0, 120), endTime: /^\d{1,2}:\d{2}$/.test(String(b.endTime || '')) ? String(b.endTime).padStart(5, '0') : '', gapMins: Math.max(0, Math.floor(num(b.gapMins))), image: b.image || '', time: tm[1].padStart(2, '0') + ':' + tm[2],
    days: (Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 0 && d <= 6), type: b.type || 'Solo', map: String(b.map || ''), slots: Math.max(1, Math.floor(num(b.slots, 20))),
    fee: num(b.fee), prize: num(b.prize), perKill: num(b.perKill), regMins: Math.max(0, Math.floor(num(b.regMins))), roomShowMins: Math.max(0, Math.floor(num(b.roomShowMins))),
    aheadHours: Math.min(72, Math.max(1, Math.floor(num(b.aheadHours, 24)))), startNo: Math.max(0, Math.floor(num(b.startNo))),
    rankPrizes: (Array.isArray(b.rankPrizes) ? b.rankPrizes : []).map(x => num(x)).filter(x => x > 0).slice(0, 50), splitPrize: !!b.splitPrize };
  if (b.id) { const s = db.schedules.find(x => x.id === b.id); if (!s) fail('No schedule', 404); Object.assign(s, data); }
  else db.schedules.push({ id: uid(), seq: 0, ...data });
  log('Daily schedule saved: ' + (data.title || 'auto title') + ' @ ' + data.time + (data.endTime ? ' to ' + data.endTime + ' every ' + data.gapMins + ' min' : ''));
  const created = runSchedules(); await save(); res.json({ ok: true, created });
}));
app.post('/api/admin/schedule/:id/toggle', wrap(async (req, res) => {
  admin(req); const s = db.schedules.find(x => x.id === req.params.id); if (!s) fail('No schedule', 404);
  s.active = !s.active; log('Daily schedule ' + (s.active ? 'ON' : 'OFF') + ': ' + s.title); const created = s.active ? runSchedules() : 0; await save(); res.json({ ok: true, active: s.active, created });
}));
app.delete('/api/admin/schedule/:id', wrap(async (req, res) => { admin(req); db.schedules = db.schedules.filter(x => x.id !== req.params.id); log('Daily schedule deleted'); await save(); res.json({ ok: true }); }));
app.get('/api/admin/autonotifs', wrap(async (req, res) => { admin(req); res.json(db.autoNotifs || []); }));
app.post('/api/admin/autonotif', wrap(async (req, res) => {
  admin(req); const b = req.body; db.autoNotifs = db.autoNotifs || [];
  const tm = String(b.time || '').match(/^(\d{1,2}):(\d{2})$/); if (!tm || +tm[1] > 23 || +tm[2] > 59) fail('Choose a time');
  const title = String(b.title || '').trim().slice(0, 100), body = String(b.body || '').trim().slice(0, 500);
  if (!title) fail('Title required'); if (!['daily', 'once', 'days'].includes(b.freq)) fail('Choose how often');
  const days = (Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 0 && d <= 6);
  if (b.freq === 'days' && !days.length) fail('Select at least one day');
  const time = tm[1].padStart(2, '0') + ':' + tm[2], ist = new Date(Date.now() + IST_MS);
  if (b.freq === 'once' && +tm[1] * 60 + +tm[2] < ist.getUTCHours() * 60 + ist.getUTCMinutes()) fail('That time has already passed today. Choose a later time or pick Daily.');
  const data = { title, body, time, freq: b.freq, days: b.freq === 'days' ? days : [], date: b.freq === 'once' ? istKey(Date.now()) : '', active: true, lastKey: '' };
  if (b.id) { const a = db.autoNotifs.find(x => x.id === b.id); if (!a) fail('Not found', 404); Object.assign(a, data); } else db.autoNotifs.push({ id: uid(), ...data });
  log('Auto notification saved: ' + title + ' @ ' + time); await save(); res.json({ ok: true });
}));
app.post('/api/admin/autonotif/:id/toggle', wrap(async (req, res) => { admin(req); const a = (db.autoNotifs || []).find(x => x.id === req.params.id); if (!a) fail('Not found', 404); a.active = !a.active; a.lastKey = ''; await save(); res.json({ ok: true, active: a.active }); }));
app.delete('/api/admin/autonotif/:id', wrap(async (req, res) => { admin(req); db.autoNotifs = (db.autoNotifs || []).filter(x => x.id !== req.params.id); await save(); res.json({ ok: true }); }));
app.post('/api/admin/schedules/run', wrap(async (req, res) => { admin(req); const created = runSchedules(); if (created) await save(); res.json({ ok: true, created }); }));

// ====== BOTS: demo players made in the admin panel. They are always labelled BOT, only play in matches the admin marks as "BOT match",
// never touch a wallet, and are never counted in the public landing stats. Real players and bots are never mixed in one match. ======
const BOT_WAIT_MS = 15 * 60e3; // the admin publishes the BOT result 15 minutes after the match goes live
const botSeed = a => { for (let i = a.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); [a[i], a[k]] = [a[k], a[i]]; } return a; };
function fillBots(m) { // seat bots in the free seats of an upcoming BOT match; returns how many were added
  if (!m.isBot || m.status !== 'upcoming') return 0;
  const sz = sizeOf(m), cap = m.slots * sz, joined = db.joins.filter(j => j.matchId === m.id);
  if (joined.some(j => !isBotUid(j.uid))) return 0; // safety: never mix
  const taken = new Set(joined.map(j => j.uid)), occ = new Set(joined.map(j => j.slot + ':' + j.pos));
  const pool = botSeed(db.bots.filter(b => b.active !== false && (!(m.botIds && m.botIds.length) || m.botIds.includes(b.id)) && !taken.has('bot:' + b.id)));
  let added = 0;
  for (let s = 1; s <= m.slots && pool.length; s++) for (let p = 0; p < sz && pool.length; p++) {
    if (occ.has(s + ':' + p)) continue;
    const b = pool.pop();
    db.joins.push({ id: uid(), matchId: m.id, uid: 'bot:' + b.id, bot: true, ign: b.ign || b.username, gid: '', slot: s, pos: p, at: Date.now() }); added++;
  }
  m.botShort = joined.length + added < cap;
  return added;
}
const BOT_NAME = /^[A-Za-z0-9_]{3,20}$/;
const botTaken = (name, exceptId) => { const n = name.toLowerCase(); return Object.values(db.users).some(u => u.username.toLowerCase() === n) || db.bots.some(b => b.id !== exceptId && b.username.toLowerCase() === n); };
const botBusy = b => db.joins.some(j => j.uid === 'bot:' + b.id && ['upcoming', 'ongoing'].includes((db.matches.find(m => m.id === j.matchId) || {}).status));
app.get('/api/admin/bots', wrap(async (req, res) => { admin(req); res.json(db.bots.map(b => ({ ...b, busy: botBusy(b) }))); }));
app.post('/api/admin/bot', wrap(async (req, res) => {
  admin(req); const username = String(req.body.username || '').trim(), ign = String(req.body.ign || '').trim().slice(0, 30) || username;
  if (!BOT_NAME.test(username)) fail('Bot username: 3-20 letters, numbers or _');
  if (req.body.id) { const b = db.bots.find(x => x.id === req.body.id); if (!b) fail('Bot not found', 404); if (botTaken(username, b.id)) fail('Username already used'); b.username = username; b.ign = ign; }
  else { if (botTaken(username)) fail('Username already used'); db.bots.push({ id: uid(), username, ign, active: true, earning: 0, kills: 0, wins: 0, matches: 0, at: Date.now() }); }
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/bots/bulk', wrap(async (req, res) => { // one bot per line: "username, joining name" (or "username | joining name"; joining name optional)
  admin(req); const added = [], skipped = [];
  String(req.body.text || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 300).forEach(l => {
    const [u, ...rest] = l.split(/[,|]/), username = (u || '').trim(), ign = rest.join(' ').trim().slice(0, 30) || username;
    if (!BOT_NAME.test(username) || botTaken(username)) { skipped.push(username || l.slice(0, 20)); return; }
    db.bots.push({ id: uid(), username, ign, active: true, earning: 0, kills: 0, wins: 0, matches: 0, at: Date.now() }); added.push(username);
  });
  log('Bots added: ' + added.length); await save(); res.json({ ok: true, added: added.length, skipped });
}));
app.post('/api/admin/bot/:id/toggle', wrap(async (req, res) => { admin(req); const b = db.bots.find(x => x.id === req.params.id); if (!b) fail('Bot not found', 404); b.active = !b.active; await save(); res.json({ ok: true, active: b.active }); }));
app.delete('/api/admin/bot/:id', wrap(async (req, res) => {
  admin(req); const b = db.bots.find(x => x.id === req.params.id); if (!b) fail('Bot not found', 404);
  if (botBusy(b)) fail('This bot is in an upcoming or ongoing match. Remove it from the match first (or wait for the result)');
  db.bots = db.bots.filter(x => x !== b); await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/bot-fill', wrap(async (req, res) => {
  admin(req); const m = db.matches.find(x => x.id === req.params.id); if (!m || !m.isBot) fail('Not a BOT match', 404);
  fillBots(m); const filled = db.joins.filter(j => j.matchId === m.id).length; await save(); res.json({ ok: true, filled, cap: m.slots * sizeOf(m), short: !!m.botShort });
}));
// BOT result: random order = random ranks (the first bot wins), kills are spread toward the top ranks, prizes follow the rank prizes / prize pool of the match
app.post('/api/admin/match/:id/bot-result', wrap(async (req, res) => {
  admin(req); const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  if (!m.isBot) fail('This is not a BOT match');
  if (m.status === 'resulted') fail('Already resulted');
  if (m.status !== 'ongoing') fail('The match is not ongoing yet');
  const wait = (m.ongoingAt || 0) + BOT_WAIT_MS - Date.now();
  if (wait > 0 && !req.body.force) fail('Result opens in ' + Math.ceil(wait / 6e4) + ' min (15 min after the match goes live)');
  const per = new Map(); db.joins.filter(j => j.matchId === m.id && isBotUid(j.uid)).forEach(j => { if (!per.has(j.uid)) per.set(j.uid, j); });
  const list = botSeed([...per.values()]); if (!list.length) fail('No bots in this match');
  const n = list.length, kills = list.map(() => 0);
  const total = n > 1 ? Math.max(1, Math.round((n - 1) * (0.55 + Math.random() * 0.4))) : 0;
  const wts = list.map((_, i) => Math.pow(n - i, 1.6)), sum = wts.reduce((a, b) => a + b, 0);
  for (let k = 0; k < total; k++) { let r = Math.random() * sum, i = 0; while (i < n - 1 && (r -= wts[i]) > 0) i++; kills[i]++; }
  if (n > 1 && kills[0] === 0) kills[0] = 1;
  const rp = i => (m.rankPrizes && m.rankPrizes.length) ? num(m.rankPrizes[i]) : (i === 0 ? num(m.prize) : 0);
  m.result = list.map((j, i) => {
    const b = db.bots.find(x => 'bot:' + x.id === j.uid), kp = kills[i] * num(m.perKill), amt = rp(i) + kp;
    if (b) { b.matches++; b.kills += kills[i]; if (i === 0) b.wins++; if (amt > 0) { b.earning += amt; db.botWins.push({ botId: b.id, name: b.username, amt, at: Date.now(), matchId: m.id }); } }
    return { uid: j.uid, username: b ? b.username : 'bot', ign: j.ign || '', slot: j.slot, pos: j.pos, rank: i + 1, kills: kills[i], prize: amt, rankPrize: rp(i), killPrize: kp, bot: true };
  });
  db.botWins = db.botWins.slice(-5000);
  m.status = 'resulted'; m.resultAt = Date.now(); log('BOT result published: ' + m.title + ' (winner ' + m.result[0].username + ')');
  await save(); res.json({ ok: true, winner: m.result[0].username });
}));

// results: [{uid, kills, prize}]
app.post('/api/admin/match/:id/result', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  if (m.isBot) fail('This is a BOT match: use the BOT result button');
  if (m.status === 'resulted') fail('Already resulted');
  if (m.status === 'cancelled') fail('This match was cancelled and refunded');
  const rows = Array.isArray(req.body.results) ? req.body.results : [];
  const seen = new Set(), maxRP = Math.max(num(m.prize), ...(m.rankPrizes || []), 0);
  rows.forEach(r => {
    const u = db.users[r.uid];
    if (!u || !db.joins.some(x => x.matchId === m.id && x.uid === u.id)) fail('Player not registered in this match: ' + r.uid);
    if (seen.has(u.id)) fail('Duplicate player in results: ' + u.username);
    seen.add(u.id);
    if (num(r.kills) < 0 || num(r.rank) < 0 || num(r.prize) < 0) fail('Negative values not allowed');
    if (num(r.prize) > maxRP * db.joins.filter(x => x.matchId === m.id && x.uid === u.id).length) fail('Rank prize for ' + u.username + ' exceeds the prizes configured on this match');
  });
  m.result = [];
  rows.forEach(r => {
    const u = db.users[r.uid]; if (!u) return;
    const js = db.joins.filter(x => x.matchId === m.id && x.uid === u.id), j = { ...(js[0] || {}), ign: js.map(x => x.ign).join(' + ') };
    const kills = Math.floor(num(r.kills)), rank = Math.floor(num(r.rank)), rp = num(r.prize), kp = kills * num(m.perKill), amt = rp + kp;
    u.kills += kills;
    if (amt > 0) { u.win += amt; u.earning += amt; tx(u, 'prize', 'win', amt, 'Winning: ' + m.title); }
    m.result.push({ uid: u.id, username: u.username, ign: j.ign || '', slot: j.slot, pos: j.pos, rank, kills, prize: amt, rankPrize: rp, killPrize: kp });
    notify([u.id], 'Result: ' + m.title, (rank ? 'Rank #' + rank + ' • ' : '') + kills + ' kills' + (amt > 0 ? ' • You won ₹' + amt + ' 🎉' : ''));
  });
  m.result.sort((a, b) => (a.rank || 999) - (b.rank || 999) || b.kills - a.kills);
  m.status = 'resulted'; log('Result published: ' + m.title);
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/withdrawals', wrap(async (req, res) => { admin(req); res.json(db.withdrawals.slice().reverse()); }));
app.post('/api/admin/withdrawal/:id', wrap(async (req, res) => {
  admin(req);
  const w = db.withdrawals.find(x => String(x.id) === req.params.id); if (!w || w.status !== 'pending') fail('Not pending');
  log('Withdraw ' + req.body.action + ' #' + w.id);
  if (req.body.action === 'approve') { w.status = 'approved'; notify([w.uid], 'Withdrawal approved ✅', `₹${w.payout} sent to ${w.upi}`); }
  else { w.status = 'rejected'; const u = db.users[w.uid]; if (u) { u.win += w.amount; tx(u, 'credit', 'win', w.amount, 'Withdraw refund'); } notify([w.uid], 'Withdrawal rejected', `₹${w.amount} refunded to your winning wallet`); }
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/deposits', wrap(async (req, res) => { admin(req); res.json(db.deposits.slice().reverse().slice(0, 200).map(d => ({ ...d, username: db.users[d.uid]?.username }))); }));
app.get('/api/admin/settings', wrap(async (req, res) => { admin(req); res.json(db.settings); }));
app.post('/api/admin/settings', wrap(async (req, res) => {
  admin(req);
  const s = req.body || {};
  ['appName', 'logo', 'announcement', 'maintenanceMsg', 'rules', 'telegram', 'whatsapp', 'about', 'faq', 'terms', 'privacy', 'contact'].forEach(k => { if (typeof s[k] === 'string') db.settings[k] = s[k]; });
  ['dailyReward', 'withdrawFee', 'maxWithdrawPerDay', 'signupBonus', 'referrerBonus', 'referralMinEntry', 'minDeposit', 'maxDeposit', 'minWithdraw'].forEach(k => { if (s[k] !== undefined) db.settings[k] = num(s[k]); });
  if (typeof s.googleClientId === 'string') db.settings.googleClientId = s.googleClientId.trim().slice(0, 200);
  ['chatAutoReply', 'chatHours'].forEach(k => { if (typeof s[k] === 'string') db.settings[k] = s[k].slice(0, 400); });
  if (typeof s.chatEnabled === 'boolean') db.settings.chatEnabled = s.chatEnabled;
  if (Array.isArray(s.chatCanned)) db.settings.chatCanned = s.chatCanned.map(x => String(x).trim().slice(0, 300)).filter(Boolean).slice(0, 15);
  if (Array.isArray(s.chatQuick)) db.settings.chatQuick = s.chatQuick.map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 12);
  if (Array.isArray(s.faqList)) db.settings.faqList = s.faqList.filter(x => x && x.q && x.a).map(x => ({ q: String(x.q).slice(0, 150), a: String(x.a).slice(0, 800) })).slice(0, 30);
  if (Array.isArray(s.menuLinks)) db.settings.menuLinks = s.menuLinks.filter(x => x && x.label && /^https?:\/\//i.test(String(x.url || ''))).map(x => ({ label: String(x.label).slice(0, 40), url: String(x.url).slice(0, 400) })).slice(0, 8);
  if (s.features && typeof s.features === 'object') { const f = {}; ['addCash', 'withdraw', 'daily', 'referral', 'promo', 'leaderboard', 'google', 'rules'].forEach(k => { f[k] = s.features[k] !== false; }); db.settings.features = f; }
  if (s.theme && typeof s.theme === 'object') { const th = {}; ['bg', 's1', 's2', 'line', 'acc', 'lime', 'gold', 'hd'].forEach(k => { if (/^#[0-9a-fA-F]{6}$/.test(String(s.theme[k] || ''))) th[k] = s.theme[k]; }); db.settings.theme = th; }
  if (typeof s.maintenance === 'boolean') db.settings.maintenance = s.maintenance;
  if (typeof s.pushEnabled === 'boolean') db.settings.pushEnabled = s.pushEnabled;
  if (s.images && typeof s.images === 'object') { const o = {}; ['loginBg','addCash','refer','promo','wallet','profile','paid','free'].forEach(k => { if (typeof s.images[k] === 'string' && s.images[k].length < 600) o[k] = s.images[k].trim(); }); db.settings.images = o; }
  if (Array.isArray(s.banners)) db.settings.banners = s.banners.filter(b => b && b.img).slice(0, 10);
  if (Array.isArray(s.depositBonus)) db.settings.depositBonus = s.depositBonus.map(x => ({ dep: num(x.dep), bonus: num(x.bonus) }));
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/notice', wrap(async (req, res) => {
  admin(req);
  const title = String(req.body.title || '').trim(), body = String(req.body.body || '').trim();
  if (!title) fail('Title required');
  db.notices.unshift({ id: uid(), title, body, image: String(req.body.image || ''), at: Date.now() });
  db.notices = db.notices.slice(0, 500);
  const devices = queuePush(null, title, body, req.body.image);
  await save(); res.json({ ok: true, devices });
}));

// ====== EXTRA USER FEATURES ======
app.post('/api/profile', wrap(async (req, res) => {
  const u = user(req);
  if (req.body.ign !== undefined) u.ign = String(req.body.ign).slice(0, 30);
  if (req.body.avatar !== undefined) u.avatar = String(req.body.avatar).slice(0, 4);
  await save(); res.json(pub(u));
}));
app.post('/api/password', wrap(async (req, res) => {
  const u = user(req);
  if (!bcrypt.compareSync(String(req.body.old || ''), u.hash)) fail('Old password wrong');
  if (String(req.body.new || '').length < 6) fail('New password min 6 chars');
  u.hash = bcrypt.hashSync(String(req.body.new), 10); u.pv = (u.pv || 0) + 1; await save();
  res.json({ ok: true, token: jwt.sign({ id: u.id, pv: u.pv }, JWT_SECRET, { expiresIn: '60d' }) });
}));
app.post('/api/daily', wrap(async (req, res) => {
  const u = user(req); const r = num(db.settings.dailyReward); const today = istDay();
  if (r <= 0) fail('Daily reward is turned off');
  if (u.lastDaily === today) fail('Today’s reward is already claimed. Come back tomorrow');
  u.lastDaily = today; u.bonus += r; tx(u, 'credit', 'bonus', r, 'Daily reward'); await save();
  res.json({ ok: true, reward: r, user: pub(u) });
}));
app.post('/api/promo', wrap(async (req, res) => {
  const u = user(req); const code = String(req.body.code || '').trim().toUpperCase();
  const p = db.promos.find(x => x.code === code && x.active !== false);
  if (!p) fail('Invalid code');
  if (p.expires && Date.now() > p.expires) fail('Code expired');
  if (p.used.includes(u.id)) fail('Already used');
  if (p.maxUses && p.used.length >= p.maxUses) fail('Code limit reached');
  p.used.push(u.id); u.bonus += num(p.bonus); tx(u, 'credit', 'bonus', num(p.bonus), 'Promo ' + code); await save();
  res.json({ ok: true, bonus: p.bonus, user: pub(u) });
}));
app.get('/api/stats', wrap(async (req, res) => {
  const u = user(req); const wins = db.txns.filter(t => t.uid === u.id && t.type === 'prize').length;
  res.json({ ...pub(u), wins, winRate: u.matches ? Math.round(wins / u.matches * 100) : 0, ign: u.ign || '', avatar: u.avatar || 'a1', dailyDone: u.lastDaily === istDay(), referrals: Object.values(db.users).filter(x => x.referredBy === u.id).length });
}));
// ====== TRUST (public, real data only) ======
const maskN = n => String(n || 'Player'); // full username shown (same as the leaderboard)
app.get('/api/trust', wrap(async (req, res) => {
  const pr = db.txns.filter(t => t.type === 'prize');
  res.json({ players: Object.keys(db.users).length, matches: db.matches.filter(m => m.status === 'resulted' && !m.isBot).length, paid: Math.round(pr.reduce((a, t) => a + t.amt, 0)),
    upcoming: db.matches.filter(m => m.status === 'upcoming').length, withdrawn: Math.round(db.withdrawals.filter(w => w.status === 'approved').reduce((a, w) => a + (+(w.payout ?? w.amount) || 0), 0)),
    recent: pr.slice().sort((a, b) => b.at - a.at).slice(0, 10).map(t => ({ name: maskN(db.users[t.uid] && db.users[t.uid].username), amt: t.amt, title: String(t.note || '').replace(/^Winning: /, ''), at: t.at })),
    withdrawals: db.withdrawals.filter(w => w.status === 'approved').sort((a, b) => b.at - a.at).slice(0, 10).map(w => ({ name: maskN(w.username || (db.users[w.uid] && db.users[w.uid].username)), amt: w.payout ?? w.amount, at: w.at })) });
}));
app.get('/api/results', wrap(async (req, res) => {
  const winners = rows => { const all = rows.slice().sort((x, y) => (x.rank || 99) - (y.rank || 99)), w = all.filter(r => num(r.prize) > 0); return (w.length ? w : all.slice(0, 3)).slice(0, 20); };
  res.json(db.matches.filter(m => m.status === 'resulted' && Array.isArray(m.result) && m.result.length && db.joins.some(j => j.matchId === m.id)).sort((a, b) => b.time - a.time).slice(0, 30)
    .map(m => ({ id: m.id, bot: !!m.isBot, title: m.title, type: m.type, map: m.map, time: m.time, prize: m.prize, rows: winners(m.result).map(r => ({ rank: r.rank, name: r.ign || maskN(r.username), kills: r.kills, prize: r.prize, bot: !!r.bot })) })));
}));
app.get('/api/top-players', wrap(async (req, res) => {
  user(req); res.json([...Object.values(db.users).map(u => ({ name: u.username, earning: u.earning, kills: u.kills, matches: u.matches, avatar: u.avatar || 'a1' })), ...db.bots.filter(b => b.earning > 0).map(b => ({ name: b.username, earning: b.earning, kills: b.kills, matches: b.matches, avatar: 'a1', bot: true }))].sort((a, b) => b.earning - a.earning).slice(0, 20));
}));
// ====== LIVE CHAT (WhatsApp-style support): one thread per user, stored in db.tickets (chat:true) ======
const chatOf = (u, create) => {
  let t = db.tickets.find(x => x.uid === u.id && x.chat);
  if (!t && create) { t = { id: uid(), uid: u.id, username: u.username, subject: '💬 Live Chat', msgs: [], status: 'open', at: Date.now(), chat: true, userSeenAt: 0, adminSeenAt: 0 }; db.tickets.push(t); }
  return t;
};
app.get('/api/chat', wrap(async (req, res) => {
  const u = user(req); const t = chatOf(u);
  if (t && t.msgs.length) { const last = t.msgs[t.msgs.length - 1].at; if ((t.userSeenAt || 0) < last) { t.userSeenAt = last; await save(); } }
  res.json(t ? { id: t.id, msgs: t.msgs, adminSeenAt: t.adminSeenAt || 0, status: t.status } : { id: null, msgs: [], adminSeenAt: 0, status: 'open' });
}));
app.get('/api/chat/unread', wrap(async (req, res) => { const u = user(req); const t = chatOf(u); res.json({ n: t ? t.msgs.filter(m => m.from === 'admin' && m.at > (t.userSeenAt || 0)).length : 0 }); }));
app.post('/api/chat', wrap(async (req, res) => {
  const u = user(req); if (db.settings.chatEnabled === false) fail('Live chat is turned off right now', 403); const text = String(req.body.text || '').trim().slice(0, 500); if (!text) fail('Enter a message');
  const t = chatOf(u, true), now = Date.now();
  if (t.msgs.filter(m => m.from === 'user' && now - m.at < 30e3).length >= 6) fail('Please slow down, you are sending messages too fast');
  t.msgs.push({ from: 'user', text, at: now }); t.status = 'open'; t.at = now; t.userSeenAt = now;
  const lastAdmin = [...t.msgs].reverse().find(m => m.from === 'admin');
  if (!lastAdmin || now - lastAdmin.at > 6 * 36e5) t.msgs.push({ from: 'admin', auto: true, text: (db.settings && db.settings.chatAutoReply) || 'Hello! 🙏 We received your message and our support team will reply soon. Please share your username and the match or deposit ID so we can help faster.', at: now + 1 });
  t.msgs = t.msgs.slice(-300);
  await save();
  if (!t.tgAt || now - t.tgAt > 5 * 60e3) { t.tgAt = now; tg(`💬 Live chat from ${u.username}\n${text.slice(0, 300)}`); } // at most one alert per chat every 5 minutes
  res.json({ ok: true });
}));

// ====== EXTRA ADMIN ======
const log = m => { db.logs.unshift({ m, at: Date.now() }); db.logs = db.logs.slice(0, 300); };
app.get('/api/admin/chart', wrap(async (req, res) => {
  admin(req); const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5); const k = d.toDateString();
    days.push({ day: d.toLocaleDateString('en-IN', { weekday: 'short' }),
      dep: db.deposits.filter(x => x.status === 'approved' && new Date(x.at).toDateString() === k).reduce((a, x) => a + x.amount, 0),
      wd: db.withdrawals.filter(x => x.status === 'approved' && new Date(x.at).toDateString() === k).reduce((a, x) => a + x.amount, 0),
      users: Object.values(db.users).filter(x => new Date(x.createdAt).toDateString() === k).length });
  }
  res.json({ days, logs: db.logs.slice(0, 15) });
}));
app.get('/api/admin/user/:id/detail', wrap(async (req, res) => {
  admin(req); const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  res.json({ ...pub(u), banned: !!u.banned, referredBy: db.users[u.referredBy]?.username || null, referrals: Object.values(db.users).filter(x => x.referredBy === u.id).map(x => x.username), push: (u.push || []).length, txns: db.txns.filter(t => t.uid === u.id).slice(0, 300), deposits: db.deposits.filter(d => d.uid === u.id), withdrawals: db.withdrawals.filter(w => w.uid === u.id) });
}));
app.post('/api/admin/user/:id/password', wrap(async (req, res) => {
  admin(req); const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  if (String(req.body.password || '').length < 6) fail('Min 6 chars');
  u.hash = bcrypt.hashSync(String(req.body.password), 10); u.pv = (u.pv || 0) + 1; log('Password reset: ' + u.username); await save(); res.json({ ok: true });
}));
app.post('/api/admin/deposit/:id/recheck', wrap(async (req, res) => {
  admin(req); const d = db.deposits.find(x => x.id === req.params.id); if (!d) fail('No deposit', 404);
  await settleDeposit(d); res.json({ status: d.status });
}));
app.post('/api/admin/deposit/:id/approve', wrap(async (req, res) => {
  admin(req); const d = db.deposits.find(x => x.id === req.params.id); if (!d || d.status === 'approved') fail('Cannot approve');
  const u = db.users[d.uid]; u.dep += d.amount; tx(u, 'credit', 'dep', d.amount, 'Manual deposit ' + d.id);
  const b = bonusFor(d.amount); if (b > 0) { u.bonus += b; tx(u, 'credit', 'bonus', b, 'Deposit bonus'); }
  d.status = 'approved'; notify([u.id], 'Deposit successful ✅', `₹${d.amount} added to your wallet`); log('Manual approve deposit ' + d.id); await save(); res.json({ ok: true });
}));
app.get('/api/admin/promos', wrap(async (req, res) => { admin(req); res.json(db.promos); }));
app.post('/api/admin/promo', wrap(async (req, res) => {
  admin(req); const code = String(req.body.code || '').trim().toUpperCase(); if (!code) fail('Code required');
  if (db.promos.some(p => p.code === code)) fail('Code exists');
  db.promos.push({ code, bonus: num(req.body.bonus), maxUses: Math.floor(num(req.body.maxUses)), expires: req.body.expires ? new Date(req.body.expires).getTime() : 0, used: [], active: true });
  log('Promo created ' + code); await save(); res.json({ ok: true });
}));
app.delete('/api/admin/promo/:code', wrap(async (req, res) => { admin(req); db.promos = db.promos.filter(p => p.code !== req.params.code); await save(); res.json({ ok: true }); }));
app.get('/api/admin/chats', wrap(async (req, res) => {
  admin(req);
  res.json(db.tickets.filter(t => t.chat && t.msgs.length).map(t => {
    const last = t.msgs[t.msgs.length - 1];
    return { id: t.id, uid: t.uid, username: t.username, status: t.status, at: last.at, last: { from: last.from, text: last.text.slice(0, 80) }, unread: t.msgs.filter(m => m.from === 'user' && m.at > (t.adminSeenAt || 0)).length };
  }).sort((a, b) => b.at - a.at));
}));
app.get('/api/admin/chat/:id', wrap(async (req, res) => {
  admin(req); const t = db.tickets.find(x => x.id === req.params.id && x.chat); if (!t) fail('No chat', 404);
  const lastUser = [...t.msgs].reverse().find(m => m.from === 'user');
  if (lastUser && (t.adminSeenAt || 0) < lastUser.at) { t.adminSeenAt = lastUser.at; await save(); }
  const u = db.users[t.uid];
  res.json({ id: t.id, uid: t.uid, username: t.username, status: t.status, userSeenAt: t.userSeenAt || 0, msgs: t.msgs, user: u ? { phone: u.phone, email: u.email, dep: u.dep, win: u.win, bonus: u.bonus, matches: u.matches } : null });
}));
app.post('/api/admin/chat/:id', wrap(async (req, res) => {
  admin(req); const t = db.tickets.find(x => x.id === req.params.id && x.chat); if (!t) fail('No chat', 404);
  const text = String(req.body.text || '').trim().slice(0, 500), now = Date.now();
  if (text) { t.msgs.push({ from: 'admin', text, at: now }); t.msgs = t.msgs.slice(-300); t.at = now; t.adminSeenAt = now; t.status = 'open'; notify([t.uid], 'Support replied 💬', text.slice(0, 120)); }
  if (req.body.status === 'open' || req.body.status === 'closed') t.status = req.body.status;
  await save(); res.json({ ok: true });
}));
app.delete('/api/admin/chat/:id', wrap(async (req, res) => {
  admin(req); const t = db.tickets.find(x => x.id === req.params.id && x.chat); if (!t) fail('No chat', 404);
  t.msgs = []; t.status = 'closed'; log('Chat cleared: ' + t.username); await save(); res.json({ ok: true });
}));
app.post('/api/admin/user/:id/notify', wrap(async (req, res) => {
  admin(req); const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  const title = String(req.body.title || '').trim().slice(0, 80), body = String(req.body.body || '').trim().slice(0, 500);
  if (!title) fail('Title required');
  const devices = notify([u.id], title, body); log('Notification to ' + u.username + ': ' + title);
  await save(); res.json({ ok: true, devices });
}));
// Admin device push subscription (match full alerts)
app.post('/api/admin/telegram-test', wrap(async (req, res) => { admin(req); const r = await tgSend('✅ Telegram alerts are working.'); if (!r.ok) fail(r.error); res.json({ ok: true }); }));
app.post('/api/admin/push/subscribe', wrap(async (req, res) => {
  admin(req); const s = req.body && req.body.sub;
  if (!pushReady) fail('Push not available', 400);
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 600 || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') fail('Invalid subscription');
  const entry = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh.slice(0, 200), auth: s.keys.auth.slice(0, 100) }, at: Date.now() };
  db.adminPush = (db.adminPush || []).filter(p => p.endpoint !== s.endpoint).concat(entry).slice(-5);
  await save();
  res.json({ ok: true });
}));
app.get('/api/admin/alerts', wrap(async (req, res) => { admin(req); res.json(db.adminAlerts || []); }));
app.get('/api/admin/notices', wrap(async (req, res) => { admin(req); res.json(db.notices); }));
app.delete('/api/admin/notice/:id', wrap(async (req, res) => { admin(req); db.notices = db.notices.filter(n => n.id !== req.params.id); await save(); res.json({ ok: true }); }));
app.delete('/api/admin/match/:id', wrap(async (req, res) => {
  admin(req); const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  removeMatch(m); log('Match deleted: ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/broadcast-bonus', wrap(async (req, res) => {
  admin(req); const a = num(req.body.amount); if (a <= 0) fail('Amount?');
  Object.values(db.users).forEach(u => { u.bonus += a; tx(u, 'credit', 'bonus', a, req.body.note || 'Bonus from admin'); });
  log('Broadcast bonus ' + a); await save(); res.json({ ok: true });
}));

// ====== MATCH MANAGE: room / message / kick / move ======
const joinsOf = m => db.joins.filter(j => j.matchId === m.id);
const MM = req => { const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404); return m; };
app.post('/api/admin/match/:id/room', wrap(async (req, res) => {
  admin(req); const m = MM(req);
  m.roomId = String(req.body.roomId || ''); m.roomPass = String(req.body.roomPass || '');
  if (req.body.notify) notify(joinsOf(m).map(j => j.uid), 'Room details: ' + m.title, 'Room ID: ' + m.roomId + '\nPassword: ' + m.roomPass);
  log('Room updated: ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/message', wrap(async (req, res) => {
  admin(req); const m = MM(req); const body = String(req.body.body || '').trim(); if (!body) fail('Enter a message');
  const to = req.body.uid ? [String(req.body.uid)] : joinsOf(m).map(j => j.uid);
  notify(to, String(req.body.title || m.title), body); await save(); res.json({ ok: true, sent: to.length });
}));
app.post('/api/admin/match/:id/kick', wrap(async (req, res) => {
  admin(req); const m = MM(req); const b = req.body; // multi-seat user: pick that exact seat by slot and pos
  const j = joinsOf(m).find(x => x.uid === b.uid && (b.slot === undefined || (x.slot === +b.slot && x.pos === +b.pos))); if (!j) fail('Player not found');
  const u = db.users[j.uid];
  if (u) { u.dep += num(m.fee); if (joinsOf(m).filter(x => x.uid === j.uid).length <= 1) u.matches = Math.max(0, u.matches - 1); tx(u, 'credit', 'dep', num(m.fee), 'Refund (removed): ' + m.title); notify([u.id], 'Removed from match', 'You were removed from ' + m.title + '. Your fee has been refunded.'); }
  db.joins = db.joins.filter(x => x !== j); m.fullNotified = false; log('Kick ' + (u && u.username) + ' from ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/move', wrap(async (req, res) => {
  admin(req); const m = MM(req); const b = req.body; // fromSlot/fromPos: which seat of a multi-seat user to move
  const j = joinsOf(m).find(x => x.uid === b.uid && (b.fromSlot === undefined || (x.slot === +b.fromSlot && x.pos === +b.fromPos))); if (!j) fail('Player not found');
  const sz = sizeOf(m), slot = Math.floor(num(req.body.slot)), pos = Math.floor(num(req.body.pos));
  if (slot < 1 || slot > m.slots || pos < 0 || pos >= sz) fail('Invalid slot');
  if (joinsOf(m).some(x => x !== j && x.slot === slot && x.pos === pos)) fail('Slot already booked');
  j.slot = slot; j.pos = pos; await save(); res.json({ ok: true });
}));

// ====== IMAGE UPLOAD (Redis me store, /img/:id se serve) ======
app.post('/api/admin/upload', wrap(async (req, res) => {
  admin(req); const d = String(req.body.data || '');
  const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(d);
  if (!m) fail('Only PNG, JPG, WEBP or GIF images are allowed');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 650 * 1024) fail('Image too large (max 650 KB)');
  const h = buf.subarray(0, 12), ascii = (a, b) => h.toString('ascii', a, b);
  if (!((h[0] === 0x89 && ascii(1, 4) === 'PNG') || (h[0] === 0xFF && h[1] === 0xD8) || ascii(0, 3) === 'GIF' || (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'))) fail('File content is not a valid image');
  if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    const ts = Math.floor(Date.now() / 1000), folder = 'arena';
    const signature = crypto.createHash('sha1').update(`folder=${folder}&timestamp=${ts}${CLOUDINARY_API_SECRET}`).digest('hex');
    const form = new FormData(); form.append('file', d); form.append('api_key', CLOUDINARY_API_KEY); form.append('timestamp', String(ts)); form.append('folder', folder); form.append('signature', signature);
    let j; try { const r = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`, { method: 'POST', body: form }); j = await r.json(); if (!r.ok || !j.secure_url) throw new Error((j.error && j.error.message) || 'upload rejected'); }
    catch (e) { fail('Image storage failed: ' + e.message, 502); }
    log('Image uploaded (cloudinary)'); await save();
    return res.json({ url: j.secure_url, storage: 'cloudinary', bytes: buf.length });
  }
  if (ALLOW_REDIS_IMAGES !== '1') fail('Image storage is not configured. Set CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET in Render (see README).', 503);
  const id = uid() + uid(); await redis.set('img:' + id, d); res.json({ url: '/img/' + id, storage: 'redis-legacy', bytes: buf.length });
}));
app.get('/img/:id', async (req, res) => {
  try {
    const d = await redis.get('img:' + req.params.id.replace(/[^a-z0-9]/gi, ''));
    if (!d || typeof d !== 'string') return res.status(404).end();
    res.set({ 'Content-Type': d.slice(5, d.indexOf(';')), 'Cache-Control': 'public,max-age=31536000,immutable', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    res.send(Buffer.from(d.slice(d.indexOf(',') + 1), 'base64'));
  } catch { res.status(500).end(); }
});

app.use('/assets', express.static(path.join(__dirname, 'assets'), { maxAge: '1h' }));
const htmlPage = file => { // pre-compressed page with ETag (revalidated on every open, so updates are instant)
  const raw = fsRaw.readFileSync(path.join(__dirname, file));
  const gz = zlib.gzipSync(raw, { level: 9 });
  const etag = '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20) + '"';
  return (req, res) => {
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding' });
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.set('Content-Encoding', 'gzip'); return res.end(gz); }
    res.end(raw);
  };
};
app.get('/admin', htmlPage('admin.html'));
// Home page: landing.html if it exists next to server.js (falls back to the app itself), the real app lives at /app
const HAS_LANDING = fsRaw.existsSync(path.join(__dirname, 'landing.html'));
app.get('/', htmlPage(HAS_LANDING ? 'landing.html' : 'index.html'));
app.get('/app', htmlPage('index.html'));
if (HAS_LANDING) app.get('/landing', htmlPage('landing.html'));
// Download button: APK_URL env (https link) -> redirect, else WolfClash.apk next to server.js -> download, else open the web app
app.get('/download', (req, res) => {
  const u = process.env.APK_URL || '';
  if (/^https:\/\//.test(u)) return res.redirect(u);
  const f = path.join(__dirname, 'WolfClash.apk');
  if (fsRaw.existsSync(f)) { res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="WolfClash.apk"', 'Cache-Control': 'no-cache' }); return res.sendFile(f); }
  res.redirect('/app');
});
// Phone screenshot on the landing page: drop app-shot.jpg next to server.js to change it
app.get('/app-shot.jpg', (req, res) => { const f = path.join(__dirname, 'app-shot.jpg'); if (!fsRaw.existsSync(f)) return res.status(404).end(); res.set('Cache-Control', 'public,max-age=300'); res.sendFile(f); });
app.get('/favicon.ico', (q, r) => r.status(204).end());
app.get('/health', (q, r) => r.send('ok'));

if (require.main === module) load().then(initPush).then(() => { runAutoMatches(); setInterval(runAutoMatches, 30e3); setInterval(() => lock(sweepDeposits).catch(() => {}), 60e3); return app.listen(PORT, () => console.log('Running on', PORT)); }).catch(e => { console.error('Startup failed (Redis unreachable?):', e.message); process.exit(1); });
module.exports = { app, load, getDb: () => db, autoProcessMatches };
