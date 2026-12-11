/**
 * School WhatsApp service — runs on the VPS.
 *
 * The school software (PHP, on cPanel) calls this service to send guardian messages
 * when a student taps the RFID card. Login once by scanning the QR code
 * (Admin → RFID Attendance → WhatsApp Settings shows it), and the session is kept in ./.wwebjs_auth.
 *
 *   GET  /status   -> { success, state: "starting|qr|ready|disconnected", number }
 *   GET  /qr       -> { success, qr: "data:image/png;base64,..." }   (only while state = qr)
 *   POST /send     -> body { phone: "01712345678" | "8801712345678", message: "..." }
 *   POST /logout   -> logs the WhatsApp number out (a new QR appears)
 *
 * Every request needs the header   X-API-Key: <API_KEY from .env>
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const QRCode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');

// ---- config (.env file, simple KEY=VALUE lines)
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const API_KEY = process.env.API_KEY || '';
const PORT = parseInt(process.env.PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const GAP_MS = Math.max(0, parseFloat(process.env.SEND_GAP_SECONDS || '2')) * 1000;
if (!API_KEY || API_KEY === 'change-me-to-a-long-random-secret' || API_KEY.length < 16) {
  console.error('Set a long API_KEY (16+ characters) in .env first.');
  process.exit(1);
}

// ---- WhatsApp client
let state = 'starting';
let lastQr = null;
let number = null;

const AUTH_DIR = path.join(__dirname, '.wwebjs_auth');
const CACHE_DIR = path.join(__dirname, '.wwebjs_cache');
function makeClient() {
  const opts = {
    authStrategy: new LocalAuth({ dataPath: AUTH_DIR }),
    authTimeoutMs: 120000,          // give the phone time to finish linking
    takeoverOnConflict: true,
    puppeteer: {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-zygote'],
    },
  };
  // Optional: a system Chrome (CHROME_PATH=/usr/bin/google-chrome) often links more reliably than the bundled one
  if (process.env.CHROME_PATH) opts.puppeteer.executablePath = process.env.CHROME_PATH;
  // Optional: pin a WhatsApp Web build (WA_WEB_VERSION_URL=https://.../2.3000.xxxx.html) when "Can't link device" keeps happening
  if (process.env.WA_WEB_VERSION_URL) opts.webVersionCache = { type: 'remote', remotePath: process.env.WA_WEB_VERSION_URL };
  else opts.webVersionCache = { type: 'none' };   // always load the current WhatsApp Web (no stale cached build)
  return new Client(opts);
}
let client = makeClient();
function wire(c) {
c.on('qr', async (qr) => {
  state = 'qr';
  lastQr = await QRCode.toDataURL(qr, { margin: 1, width: 300 });
  console.log(new Date().toISOString(), 'QR ready — scan it from the school software (WhatsApp Settings).');
});
c.on('authenticated', () => { console.log(new Date().toISOString(), 'Authenticated'); });
c.on('ready', () => {
  state = 'ready'; lastQr = null;
  number = c.info && c.info.wid ? c.info.wid.user : null;
  console.log(new Date().toISOString(), 'WhatsApp ready as', number);
});
c.on('auth_failure', (m) => { state = 'disconnected'; console.error('Auth failure:', m); });
c.on('disconnected', (reason) => {
  state = 'disconnected'; number = null;
  console.error(new Date().toISOString(), 'Disconnected:', reason, '— restarting in 5 s');
  setTimeout(() => client.initialize().catch((e) => console.error('Re-init failed', e)), 5000);
});
  c.on('loading_screen', (pct, msg) => console.log(new Date().toISOString(), 'Loading', pct + '%', msg || ''));
  c.on('change_state', (st) => console.log(new Date().toISOString(), 'State:', st));
}
wire(client);
client.initialize().catch((e) => { state = 'disconnected'; console.error('Init failed', e); });

/** Throw away the saved login + cached WhatsApp Web and start fresh (fixes most "Can't link device"). */
async function resetSession() {
  state = 'starting'; number = null; lastQr = null;
  try { await client.destroy(); } catch (e) { /* ignore */ }
  for (const d of [AUTH_DIR, CACHE_DIR]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  client = makeClient(); wire(client);
  client.initialize().catch((e) => { state = 'disconnected'; console.error('Init failed', e); });
}


// ---- helpers
function toChatId(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (/^01\d{9}$/.test(d)) d = '88' + d;           // Bangladesh local -> international
  if (d.length < 10) return null;
  return d + '@c.us';
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function authorised(req) {
  const k = String(req.headers['x-api-key'] || '');
  const a = Buffer.from(k), b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function readJson(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 64 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve(null); } });
  });
}

// One message at a time, with a small gap — protects the number from spam blocks
let chain = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function queueSend(chatId, message) {
  const job = chain.then(async () => {
    const registered = await client.isRegisteredUser(chatId);
    if (!registered) throw new Error('This number is not on WhatsApp');
    const msg = await client.sendMessage(chatId, message);
    await sleep(GAP_MS);
    return msg;
  });
  chain = job.catch(() => {});
  return job;
}

// ---- HTTP API
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!authorised(req)) return send(res, 401, { success: false, message: 'Invalid API key' });

  if (req.method === 'GET' && url.pathname === '/status') {
    return send(res, 200, { success: true, state, number });
  }
  if (req.method === 'GET' && url.pathname === '/qr') {
    if (state === 'ready') return send(res, 200, { success: true, state, qr: null, message: 'Already logged in' });
    if (!lastQr) return send(res, 200, { success: true, state, qr: null, message: 'QR not ready yet — try again in a few seconds' });
    return send(res, 200, { success: true, state, qr: lastQr });
  }
  if (req.method === 'POST' && url.pathname === '/send') {
    const body = await readJson(req);
    if (!body || !body.phone || !body.message) return send(res, 400, { success: false, message: 'phone and message are required' });
    if (state !== 'ready') return send(res, 503, { success: false, message: 'WhatsApp is not logged in (state: ' + state + ')' });
    const chatId = toChatId(body.phone);
    if (!chatId) return send(res, 400, { success: false, message: 'Invalid phone number' });
    try {
      const msg = await queueSend(chatId, String(body.message).slice(0, 4000));
      return send(res, 200, { success: true, id: msg && msg.id ? msg.id._serialized : null });
    } catch (e) {
      return send(res, 422, { success: false, message: e.message || 'Send failed' });
    }
  }
  if (req.method === 'POST' && url.pathname === '/reset') {
    resetSession();
    return send(res, 200, { success: true, message: 'Session cleared — a fresh QR code will appear in about 20 seconds' });
  }
  if (req.method === 'POST' && url.pathname === '/logout') {
    try { await client.logout(); } catch (e) { /* ignore */ }
    state = 'starting'; number = null;
    setTimeout(() => client.initialize().catch(() => {}), 2000);
    return send(res, 200, { success: true, message: 'Logged out — a new QR code will appear shortly' });
  }
  return send(res, 404, { success: false, message: 'Not found' });
}).listen(PORT, HOST, () => console.log(`WhatsApp service listening on ${HOST}:${PORT}`));
