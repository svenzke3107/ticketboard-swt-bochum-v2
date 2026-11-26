'use strict';

/**
 * Konten per E-Mail: Einladung durch den Inhaber, Registrierung über den Einladungslink,
 * "Passwort vergessen" und die Kontenverwaltung. Es gibt keine offene Registrierung.
 *
 * Einmal-Links enthalten eine Zufallszahl (32 Byte). In der Datenbank steht nur ihr
 * SHA-256-Hash, ein Datenbank-Backup allein reicht also nicht, um einen Link zu benutzen.
 * Die Zufallszahl steht im "#"-Teil der Adresse und gelangt dadurch nicht in Server-Logs.
 */

const crypto = require('node:crypto');
const config = require('./config');
const auth = require('./auth');
const mailer = require('./mailer');
const { db, tx } = require('./db');
const { HttpError } = require('./http-error');

/* ---------- Begrenzung gegen Missbrauch (im Arbeitsspeicher) ---------- */

const hits = new Map(); // Schlüssel -> { count, first }

/** Zählt einen Aufruf. Gibt false zurück, wenn das Limit überschritten ist. */
function allow(key, max, windowMs) {
  if (hits.size > 5000) hits.clear();
  const now = Date.now();
  const h = hits.get(key);
  if (!h || now - h.first > windowMs) { hits.set(key, { count: 1, first: now }); return true; }
  h.count += 1;
  return h.count <= max;
}

function clientIp(req) { return (req.socket && req.socket.remoteAddress) || 'unbekannt'; }

function limitByIp(ctx, scope, max, windowMs) {
  if (!allow(`${scope}:${clientIp(ctx.req)}`, max, windowMs)) {
    throw new HttpError(429, 'Zu viele Anfragen. Bitte in einigen Minuten erneut versuchen.');
  }
}

/* ---------- Hilfsfunktionen ---------- */

const pending = new Set();
/** Mails werden im Hintergrund gesendet; Tests warten mit flushMail() darauf. */
function sendInBackground(mail) {
  const p = mailer.trySend(mail).finally(() => pending.delete(p));
  pending.add(p);
  return p;
}
function flushMail() { return Promise.all([...pending]); }

function newToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, hash: auth.sha256(token) };
}

function requireOwner(ctx) {
  if (!ctx.user || ctx.user.role !== 'owner') throw new HttpError(403, 'Das darf nur der Inhaber.');
}

/** Basisadresse für Links. Ohne BASE_URL wird sie aus der Anfrage des angemeldeten Inhabers abgeleitet. */
function baseUrlFromRequest(req) {
  if (config.BASE_URL) return config.BASE_URL;
  const host = String(req.headers.host || '');
  if (!/^[\w.-]+(:\d+)?$/.test(host)) throw new HttpError(400, 'Ungültige Adresse der Seite.');
  return `${config.COOKIE_SECURE ? 'https' : 'http'}://${host}`;
}

function inviteMail(link, inviter, role) {
  return {
    subject: `Einladung zu ${config.PROJECT_NAME}`,
    text:
`Hallo,

${inviter} hat dich als ${role === 'owner' ? 'Inhaber' : 'Entwickler'} zum Ticketboard "${config.PROJECT_NAME}" eingeladen.

Über diesen Link legst du dein Konto an (gültig ${Math.round(config.INVITE_HOURS / 24)} Tage, nur einmal benutzbar):
${link}

Falls du die Einladung nicht erwartet hast, kannst du diese Mail ignorieren.`,
  };
}

function resetMail(link) {
  return {
    subject: `Passwort zurücksetzen – ${config.PROJECT_NAME}`,
    text:
`Hallo,

für dein Konto im Ticketboard "${config.PROJECT_NAME}" wurde ein neues Passwort angefordert.

Über diesen Link wählst du ein neues Passwort (gültig ${config.RESET_HOURS} Stunde, nur einmal benutzbar):
${link}

Hast du das nicht angefordert, kannst du diese Mail ignorieren. Dein Passwort bleibt dann unverändert.`,
  };
}

function publicInvitation(row) {
  return { id: row.id, email: row.email, role: row.role, expiresAt: row.expires_at, createdAt: row.created_at };
}

/* ---------- Routen ---------- */

function register(route) {
  /** Öffentliche Einstellungen, die die Anmeldeseite braucht. */
  route('GET', '/api/config', (ctx) => {
    ctx.json({ passwordReset: !!(config.ACCOUNT_MAILS && config.BASE_URL && mailer.isConfigured()) });
  }, { public: true });

  /** Einladung erstellen (nur Inhaber). Der Link wird immer zurückgegeben, die Mail ist ein Zusatz. */
  route('POST', '/api/invitations', async (ctx) => {
    requireOwner(ctx);
    const email = auth.cleanEmail(ctx.body.email);
    const role = ctx.body.role === 'owner' ? 'owner' : ctx.body.role === 'dev' ? 'dev' : null;
    if (!role) throw new HttpError(400, 'Bitte eine Rolle wählen (Inhaber oder Entwickler).');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
      throw new HttpError(409, 'Zu dieser Adresse gibt es schon ein Konto.');
    }
    const { token, hash } = newToken();
    const expires = Date.now() + config.INVITE_HOURS * 3600 * 1000;
    const row = tx(() => {
      db.prepare('DELETE FROM invitations WHERE email = ? AND used_at IS NULL').run(email);
      const r = db.prepare('INSERT INTO invitations (email, role, token_hash, invited_by, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(email, role, hash, ctx.user.id, expires);
      return db.prepare('SELECT * FROM invitations WHERE id = ?').get(Number(r.lastInsertRowid));
    });
    const link = `${baseUrlFromRequest(ctx.req)}/#einladung=${token}`;
    const mail = config.ACCOUNT_MAILS
      ? await mailer.trySend({ to: email, ...inviteMail(link, ctx.user.name, role) })
      : { sent: false, reason: 'not-configured' };
    ctx.json({ invitation: publicInvitation(row), link, mail: { sent: mail.sent, reason: mail.reason || null } }, 201);
  });

  route('GET', '/api/invitations', (ctx) => {
    requireOwner(ctx);
    const rows = db.prepare('SELECT * FROM invitations WHERE used_at IS NULL AND expires_at > ? ORDER BY id DESC').all(Date.now());
    ctx.json(rows.map(publicInvitation));
  });

  route('DELETE', '/api/invitations/:id', (ctx) => {
    requireOwner(ctx);
    const r = db.prepare('DELETE FROM invitations WHERE id = ? AND used_at IS NULL').run(Number(ctx.params.id));
    if (!r.changes) throw new HttpError(404, 'Einladung nicht gefunden.');
    ctx.json({ ok: true });
  });

  /** Prüft einen Einladungslink, damit die Seite die Adresse anzeigen kann. */
  route('POST', '/api/invitations/check', (ctx) => {
    limitByIp(ctx, 'token', 60, 15 * 60 * 1000);
    const inv = findOpenInvitation(ctx.body.token);
    ctx.json({ email: inv.email, role: inv.role });
  }, { public: true });

  route('POST', '/api/register', async (ctx) => {
    limitByIp(ctx, 'token', 60, 15 * 60 * 1000);
    const inv = findOpenInvitation(ctx.body.token);
    const name = auth.cleanName(ctx.body.name);
    auth.checkPassword(ctx.body.password);
    const pwHash = await auth.hashPassword(ctx.body.password);
    const userId = tx(() => {
      // Die Einladung wird in derselben Transaktion verbraucht: ein Link gilt nur einmal.
      const used = db.prepare('UPDATE invitations SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?')
        .run(Date.now(), inv.id, Date.now());
      if (!used.changes) throw new HttpError(410, 'Diese Einladung ist abgelaufen oder wurde schon benutzt.');
      try {
        const r = db.prepare('INSERT INTO users (name, email, role, pw_hash) VALUES (?, ?, ?, ?)')
          .run(name, inv.email, inv.role, pwHash);
        return Number(r.lastInsertRowid);
      } catch (err) {
        if (/UNIQUE/i.test(err.message)) {
          throw new HttpError(409, /email/i.test(err.message) ? 'Zu dieser Adresse gibt es schon ein Konto.' : 'Diesen Namen gibt es schon. Bitte einen anderen wählen.');
        }
        throw err;
      }
    });
    const session = auth.createSession(userId);
    auth.setSessionCookie(ctx.res, session);
    ctx.json({ user: { id: userId, name, email: inv.email, role: inv.role } }, 201);
  }, { public: true });

  /** "Passwort vergessen": antwortet immer gleich, damit niemand Adressen ausprobieren kann. */
  route('POST', '/api/password-reset/request', (ctx) => {
    limitByIp(ctx, 'reset', 20, 3600 * 1000);
    let email = null;
    try { email = auth.cleanEmail(ctx.body.email); } catch (_) { /* gleiche Antwort wie sonst */ }
    const reply = () => ctx.json({ ok: true });
    if (!email || !allow(`reset-mail:${email}`, 3, 3600 * 1000)) { reply(); return; }

    const user = db.prepare('SELECT id, name FROM users WHERE email = ? AND active = 1').get(email);
    if (!user) { reply(); return; }
    if (!config.ACCOUNT_MAILS || !config.BASE_URL || !mailer.isConfigured()) {
      console.warn('Passwort-Reset angefordert, aber ACCOUNT_MAILS=true, BASE_URL oder der Mailversand (SMTP_HOST, MAIL_FROM) ist nicht eingerichtet. ' +
        `Alternative: node src/cli.js set-password "${user.name}"`);
      reply();
      return;
    }
    const { token, hash } = newToken();
    tx(() => {
      db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
      db.prepare('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(hash, user.id, Date.now() + config.RESET_HOURS * 3600 * 1000);
    });
    sendInBackground({ to: email, ...resetMail(`${config.BASE_URL}/#passwort-zuruecksetzen=${token}`) });
    reply();
  }, { public: true });

  route('POST', '/api/password-reset/confirm', async (ctx) => {
    limitByIp(ctx, 'token', 60, 15 * 60 * 1000);
    const token = typeof ctx.body.token === 'string' ? ctx.body.token : '';
    auth.checkPassword(ctx.body.password);
    const row = token
      ? db.prepare('SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?').get(auth.sha256(token), Date.now())
      : null;
    if (!row) throw new HttpError(410, 'Dieser Link ist abgelaufen oder wurde schon benutzt. Bitte „Passwort vergessen“ erneut ausführen.');
    const pwHash = await auth.hashPassword(ctx.body.password);
    tx(() => {
      const used = db.prepare('DELETE FROM password_resets WHERE token_hash = ?').run(auth.sha256(token));
      if (!used.changes) throw new HttpError(410, 'Dieser Link wurde schon benutzt.');
      db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(pwHash, row.user_id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id); // alle Geräte abmelden
      db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(row.user_id);
    });
    ctx.json({ ok: true });
  }, { public: true });

  /* ---------- Kontenverwaltung (nur Inhaber) ---------- */

  route('GET', '/api/admin/users', (ctx) => {
    requireOwner(ctx);
    ctx.json(auth.listUsers().map((u) => ({
      id: u.id, name: u.name, email: u.email, role: u.role, active: !!u.active, createdAt: u.created_at,
    })));
  });

  route('PATCH', '/api/admin/users/:id', (ctx) => {
    requireOwner(ctx);
    const id = Number(ctx.params.id);
    const user = db.prepare('SELECT id, name, role, active FROM users WHERE id = ?').get(id);
    if (!user) throw new HttpError(404, 'Konto nicht gefunden.');
    if (typeof ctx.body.active !== 'boolean') throw new HttpError(400, 'Es fehlt "active" (true oder false).');
    if (id === ctx.user.id && !ctx.body.active) throw new HttpError(400, 'Du kannst dein eigenes Konto nicht sperren.');
    if (!ctx.body.active && user.role === 'owner'
        && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1 AND id != ?").get(id).n === 0) {
      throw new HttpError(400, 'Es muss mindestens ein aktiver Inhaber übrig bleiben.');
    }
    auth.setActive(user.name, ctx.body.active);
    ctx.json({ ok: true });
  });
}

function findOpenInvitation(token) {
  const t = typeof token === 'string' ? token : '';
  const row = t ? db.prepare('SELECT * FROM invitations WHERE token_hash = ?').get(auth.sha256(t)) : null;
  if (!row || row.used_at || row.expires_at <= Date.now()) {
    throw new HttpError(410, 'Diese Einladung ist abgelaufen oder wurde schon benutzt. Bitte den Inhaber um eine neue.');
  }
  return row;
}

/** Für die Kommandozeile: Einladung erzeugen und den Link zurückgeben. */
function createInvitationDirect(email, role, baseUrl) {
  const mail = auth.cleanEmail(email);
  if (!auth.ROLES.includes(role)) throw new HttpError(400, 'Die Rolle muss "owner" oder "dev" sein.');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(mail)) throw new HttpError(409, 'Zu dieser Adresse gibt es schon ein Konto.');
  const { token, hash } = newToken();
  tx(() => {
    db.prepare('DELETE FROM invitations WHERE email = ? AND used_at IS NULL').run(mail);
    db.prepare('INSERT INTO invitations (email, role, token_hash, expires_at) VALUES (?, ?, ?, ?)')
      .run(mail, role, hash, Date.now() + config.INVITE_HOURS * 3600 * 1000);
  });
  return `${(baseUrl || config.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')}/#einladung=${token}`;
}

module.exports = { register, flushMail, createInvitationDirect, inviteMail, resetMail };
