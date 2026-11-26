'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { db } = require('./db');
const config = require('./config');
const { HttpError } = require('./http-error');
const { EMAIL_RE } = require('./mailer');

const scrypt = promisify(crypto.scrypt);
const COOKIE_NAME = 'tb_session';
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const ROLES = ['owner', 'dev'];
const MIN_PASSWORD = 10;

/* ---------- Passwörter ---------- */

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return crypto.timingSafeEqual(key, expected);
}

// Auch bei unbekanntem Namen wird ein Hash geprüft, damit die Antwortzeit nichts verrät.
let dummyHashPromise = null;
function dummyHash() {
  if (!dummyHashPromise) dummyHashPromise = hashPassword('kein-echtes-passwort');
  return dummyHashPromise;
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new HttpError(400, `Das Passwort muss mindestens ${MIN_PASSWORD} Zeichen lang sein.`);
  }
  if (password.length > 200) throw new HttpError(400, 'Das Passwort ist zu lang.');
}

function cleanName(name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (n.length < 1 || n.length > 40 || /[\u0000-\u001f<>@]/.test(n)) {
    throw new HttpError(400, 'Der Name muss 1 bis 40 Zeichen lang sein und darf weder < > noch @ enthalten.');
  }
  return n;
}

/** Prüft eine E-Mail-Adresse und gibt sie klein geschrieben zurück. */
function cleanEmail(email) {
  const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (e.length > 254 || !EMAIL_RE.test(e)) throw new HttpError(400, 'Bitte eine gültige E-Mail-Adresse angeben.');
  return e;
}

/* ---------- Konten (von Hand per CLI angelegt) ---------- */

async function createUser(name, role, password, email) {
  const n = cleanName(name);
  if (!ROLES.includes(role)) throw new HttpError(400, 'Die Rolle muss "owner" (Inhaber) oder "dev" (Entwickler) sein.');
  const mail = email ? cleanEmail(email) : null;
  checkPassword(password);
  const hash = await hashPassword(password);
  try {
    const r = db.prepare('INSERT INTO users (name, role, pw_hash, email) VALUES (?, ?, ?, ?)').run(n, role, hash, mail);
    return Number(r.lastInsertRowid);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new HttpError(409, /email/i.test(err.message) ? 'Diese E-Mail-Adresse ist schon vergeben.' : 'Diesen Namen gibt es schon.');
    throw err;
  }
}

function setEmail(name, email) {
  const user = db.prepare('SELECT id FROM users WHERE name = ?').get(cleanName(name));
  if (!user) throw new HttpError(404, 'Konto nicht gefunden.');
  try {
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(cleanEmail(email), user.id);
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw new HttpError(409, 'Diese E-Mail-Adresse ist schon vergeben.');
    throw err;
  }
}

async function setPassword(name, password) {
  checkPassword(password);
  const user = db.prepare('SELECT id FROM users WHERE name = ?').get(cleanName(name));
  if (!user) throw new HttpError(404, 'Konto nicht gefunden.');
  const hash = await hashPassword(password);
  db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(hash, user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
}

function setActive(name, active) {
  const user = db.prepare('SELECT id FROM users WHERE name = ?').get(cleanName(name));
  if (!user) throw new HttpError(404, 'Konto nicht gefunden.');
  db.prepare('UPDATE users SET active = ? WHERE id = ?').run(active ? 1 : 0, user.id);
  if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
}

function listUsers() {
  return db.prepare('SELECT id, name, email, role, active, created_at FROM users ORDER BY id').all();
}

function activeUsers() {
  return db.prepare('SELECT id, name, role FROM users WHERE active = 1 ORDER BY id').all();
}

/* ---------- Anmeldung ---------- */

const MAX_FAILS = 8;
const LOCK_MS = 15 * 60 * 1000;
const failures = new Map(); // Name (klein) -> { count, first }

function lockedOut(key) {
  const f = failures.get(key);
  if (!f) return false;
  if (Date.now() - f.first > LOCK_MS) { failures.delete(key); return false; }
  return f.count >= MAX_FAILS;
}

function registerFailure(key) {
  if (failures.size > 1000) failures.clear();
  const f = failures.get(key);
  if (!f || Date.now() - f.first > LOCK_MS) failures.set(key, { count: 1, first: Date.now() });
  else f.count += 1;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = Date.now() + config.SESSION_DAYS * 24 * 3600 * 1000;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, expires);
  return token;
}

/** Anmeldung mit E-Mail-Adresse. Ältere Konten ohne E-Mail können sich weiter mit ihrem Namen anmelden. */
async function login(identifier, password) {
  const given = typeof identifier === 'string' ? identifier.trim().slice(0, 254) : '';
  const key = given.toLowerCase();
  if (lockedOut(key)) {
    throw new HttpError(429, 'Zu viele Fehlversuche. Bitte in 15 Minuten erneut versuchen.');
  }
  const column = given.includes('@') ? 'email' : 'name';
  const user = given
    ? db.prepare(`SELECT id, name, email, role, pw_hash, active FROM users WHERE ${column} = ?`).get(column === 'email' ? key : given)
    : undefined;
  const hash = user ? user.pw_hash : await dummyHash();
  const ok = await verifyPassword(typeof password === 'string' ? password.slice(0, 200) : '', hash);
  if (!user || !ok || !user.active) {
    registerFailure(key);
    throw new HttpError(401, 'E-Mail-Adresse oder Passwort falsch.');
  }
  failures.delete(key);
  const token = createSession(user.id);
  return { token, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
}

function logout(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

function purgeExpiredSessions() {
  const now = Date.now();
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  db.prepare('DELETE FROM password_resets WHERE expires_at < ?').run(now);
  // Abgelaufene oder benutzte Einladungen bleiben noch einen Tag sichtbar, dann werden sie entfernt.
  db.prepare('DELETE FROM invitations WHERE (expires_at < ? OR used_at IS NOT NULL) AND created_at < datetime(\'now\', \'-1 day\')').run(now);
}

/* ---------- Cookies und Middleware ---------- */

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function sessionToken(req) {
  try { return parseCookies(req.headers.cookie)[COOKIE_NAME] || null; } catch (_) { return null; }
}

function addSetCookie(res, cookie) {
  const previous = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', previous ? [].concat(previous, cookie) : cookie);
}

function setSessionCookie(res, token) {
  const maxAge = config.SESSION_DAYS * 24 * 3600;
  addSetCookie(res, `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${config.COOKIE_SECURE ? '; Secure' : ''}`);
}

function clearSessionCookie(res) {
  addSetCookie(res, `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${config.COOKIE_SECURE ? '; Secure' : ''}`);
}

/** Liest die Sitzung aus dem Cookie und gibt den angemeldeten Nutzer zurück (oder null). */
function userFromRequest(req) {
  const token = sessionToken(req);
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.name, u.email, u.role
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
  `).get(sha256(token), Date.now());
  return row ? { id: row.id, name: row.name, email: row.email, role: row.role } : null;
}

/** Schutz vor fremden Webseiten: Änderungen mit fremdem Origin werden abgelehnt. */
function checkOrigin(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (!origin) return;
  let host = null;
  try { host = new URL(origin).host; } catch (_) { /* ungültig */ }
  if (host !== req.headers.host) throw new HttpError(403, 'Anfrage von fremder Herkunft abgelehnt.');
}

module.exports = {
  COOKIE_NAME, ROLES, MIN_PASSWORD,
  createUser, setPassword, setActive, setEmail, listUsers, activeUsers,
  cleanName, cleanEmail, checkPassword, hashPassword, sha256, createSession,
  login, logout, purgeExpiredSessions,
  setSessionCookie, clearSessionCookie, sessionToken,
  userFromRequest, checkOrigin,
};
