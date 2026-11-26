'use strict';

const http = require('node:http');
const config = require('./config');
const auth = require('./auth');
const { db } = require('./db');
const { HttpError } = require('./http-error');
const { sendJson, readJsonBody, sendFile, serveStatic } = require('./http-util');
const tickets = require('./tickets');
const accounts = require('./accounts');

const BODY_LIMIT = 12 * 1024 * 1024;

/* ---------- Routen ---------- */

const routes = [];

/** Meldet eine Route an. Alle Routen außer dem Login verlangen eine Anmeldung. */
function route(method, pattern, handler, options) {
  const names = [];
  const source = pattern.split('/').map((part) => {
    if (part.startsWith(':')) { names.push(part.slice(1)); return '([^/]+)'; }
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  routes.push({ method, regex: new RegExp(`^${source}$`), names, handler, public: !!(options && options.public) });
}

route('POST', '/api/login', async (ctx) => {
  const { token, user } = await auth.login(ctx.body.login || ctx.body.name, ctx.body.password);
  auth.setSessionCookie(ctx.res, token);
  ctx.json({ user });
}, { public: true });

route('POST', '/api/logout', (ctx) => {
  auth.logout(auth.sessionToken(ctx.req));
  auth.clearSessionCookie(ctx.res);
  ctx.json({ ok: true });
}, { public: true });

route('GET', '/api/me', (ctx) => ctx.json({ user: ctx.user }));
route('GET', '/api/users', (ctx) => ctx.json(auth.activeUsers()));
tickets.register(route);
accounts.register(route);

function findRoute(method, pathname) {
  let pathMatched = false;
  for (const r of routes) {
    const m = r.regex.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (r.method !== method) continue;
    const params = {};
    r.names.forEach((n, i) => { params[n] = decodeURIComponent(m[i + 1]); });
    return { route: r, params };
  }
  return { route: null, pathMatched };
}

/* ---------- Anfragen ---------- */

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
}

async function handleApi(req, res, pathname) {
  res.setHeader('Cache-Control', 'no-store');
  const found = findRoute(req.method, pathname);
  if (!found.route) {
    throw new HttpError(found.pathMatched ? 405 : 404, found.pathMatched ? 'Methode nicht erlaubt.' : 'Nicht gefunden.');
  }
  auth.checkOrigin(req);
  const user = auth.userFromRequest(req);
  if (!found.route.public && !user) throw new HttpError(401, 'Bitte anmelden.');

  const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readJsonBody(req, BODY_LIMIT);
  const ctx = {
    req,
    res,
    user,
    body,
    params: found.params,
    json: (data, status) => sendJson(res, status || 200, data),
    file: (absPath, mime, headers) => sendFile(req, res, absPath, mime, headers),
  };
  await found.route.handler(ctx);
  if (!res.headersSent) throw new Error(`Handler ohne Antwort: ${req.method} ${pathname}`);
}

function sendError(res, err) {
  let status = 500;
  let message = 'Interner Fehler.';
  if (err instanceof HttpError) { status = err.status; message = err.message; }
  else console.error(err);
  if (res.headersSent) { res.destroy(); return; }
  if (status === 413) res.setHeader('Connection', 'close');
  sendJson(res, status, { error: message });
}

async function handle(req, res) {
  try {
    securityHeaders(res);
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/healthz') { sendJson(res, 200, { ok: true }); return; }
    if (pathname.startsWith('/api/')) { await handleApi(req, res, pathname); return; }
    await serveStatic(req, res, pathname, config.FRONTEND_DIR);
  } catch (err) {
    sendError(res, err);
  }
}

function createApp() {
  return http.createServer((req, res) => { handle(req, res); });
}

if (require.main === module) {
  auth.purgeExpiredSessions();
  setInterval(auth.purgeExpiredSessions, 3600 * 1000).unref();

  const server = createApp();
  server.listen(config.PORT, '0.0.0.0', () => {
    console.log(`Ticketboard läuft auf Port ${config.PORT} (Daten: ${config.DATA_DIR})`);
    if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
      console.log('Es gibt noch kein Konto. Lege eines an: node src/cli.js add-user <Name> owner --email <Adresse>');
    }
  });

  const shutdown = () => {
    server.close(() => {
      try { db.close(); } catch (_) { /* bereits geschlossen */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createApp, flushMail: accounts.flushMail, flushNotify: require('./notify').flush };
