'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ticketboard-acc-'));

const config = require('../src/config');
const auth = require('../src/auth');
const { db } = require('../src/db');
const { createApp, flushMail, flushNotify } = require('../src/server');

const PASSWORD = 'ein-langes-passwort';
const NEW_PASSWORD = 'ein-anderes-passwort';

/* ---------- Minimaler Test-Mailserver ---------- */

function startFakeSmtp() {
  const mails = [];
  const logins = [];
  const server = net.createServer((socket) => {
    let mode = 'cmd';
    let from = '';
    let rcpt = [];
    let data = '';
    let buf = '';
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (mode === 'data') {
          if (line === '.') {
            mails.push({ from, rcpt, raw: data });
            data = ''; mode = 'cmd';
            socket.write('250 queued\r\n');
          } else { data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`; }
        } else if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH PLAIN/i.test(line)) { logins.push(Buffer.from(line.slice(11), 'base64').toString('utf8')); socket.write('235 ok\r\n'); }
        else if (/^MAIL FROM/i.test(line)) { from = line; rcpt = []; socket.write('250 ok\r\n'); }
        else if (/^RCPT TO/i.test(line)) { rcpt.push(line); socket.write('250 ok\r\n'); }
        else if (/^DATA/i.test(line)) { mode = 'data'; socket.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { socket.end('221 bye\r\n'); }
        else socket.write('500 unbekannt\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, mails, logins, port: server.address().port })));
}

function decode(mail) {
  const [head, body] = mail.raw.split('\r\n\r\n');
  const text = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
  const subjectLine = /^Subject: (.*)$/m.exec(head)[1];
  const m = /^=\?UTF-8\?B\?(.*)\?=$/.exec(subjectLine);
  return { head, text, subject: m ? Buffer.from(m[1], 'base64').toString('utf8') : subjectLine };
}

/* ---------- Hilfen ---------- */

let server; let base; let smtp;

async function client(login, password = PASSWORD) {
  let cookie = '';
  async function call(method, url, body) {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set && set.includes('tb_session=') && !set.includes('Max-Age=0')) cookie = set.split(';')[0];
    const raw = await res.text();
    return { status: res.status, body: raw ? JSON.parse(raw) : null };
  }
  if (login) assert.equal((await call('POST', '/api/login', { login, password })).status, 200, `Login ${login}`);
  return { call };
}

const tokenOf = (link) => link.split('#einladung=')[1];

test.before(async () => {
  await auth.createUser('Inhaber', 'owner', PASSWORD, 'Chef@Example.de');
  await auth.createUser('Dev 1', 'dev', PASSWORD, 'dev1@example.de');
  await auth.createUser('Altkonto', 'dev', PASSWORD); // ohne E-Mail
  smtp = await startFakeSmtp();
  await new Promise((resolve) => { server = createApp().listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => { server.close(); smtp.server.close(); });

function useSmtp(extra = {}) {
  config.ACCOUNT_MAILS = true;
  Object.assign(config.SMTP, {
    host: '127.0.0.1', port: smtp.port, secure: false, user: '', pass: '', from: 'Ticketboard <tickets@example.de>',
    allowInsecure: true, timeoutMs: 5000, ...extra,
  });
}

/* ---------- Anmeldung ---------- */

test('Anmeldung mit E-Mail (Groß-/Kleinschreibung egal) und mit Name bei Altkonten', async () => {
  const c = await client();
  const byMail = await c.call('POST', '/api/login', { login: 'CHEF@example.DE', password: PASSWORD });
  assert.equal(byMail.status, 200);
  assert.equal(byMail.body.user.email, 'chef@example.de');
  assert.equal((await c.call('POST', '/api/login', { login: 'Altkonto', password: PASSWORD })).status, 200);
  assert.equal((await c.call('POST', '/api/login', { login: 'Inhaber', password: PASSWORD })).status, 200, 'Name geht weiter');
  assert.equal((await c.call('POST', '/api/login', { login: 'chef@example.de', password: 'falsch-falsch' })).status, 401);
  assert.equal((await c.call('POST', '/api/login', { login: 'niemand@example.de', password: PASSWORD })).status, 401);
});

/* ---------- Einladungen ---------- */

test('Einladen: nur der Inhaber, Adresse wird geprüft, Doppelte werden abgelehnt', async () => {
  const dev = await client('dev1@example.de');
  const owner = await client('chef@example.de');
  assert.equal((await dev.call('POST', '/api/invitations', { email: 'x@example.de', role: 'dev' })).status, 403);
  assert.equal((await dev.call('GET', '/api/invitations')).status, 403);
  assert.equal((await owner.call('POST', '/api/invitations', { email: 'kaputt', role: 'dev' })).status, 400);
  assert.equal((await owner.call('POST', '/api/invitations', { email: 'a@example.de\r\nBcc: boese@example.de', role: 'dev' })).status, 400);
  assert.equal((await owner.call('POST', '/api/invitations', { email: 'x@example.de', role: 'chef' })).status, 400);
  assert.equal((await owner.call('POST', '/api/invitations', { email: 'DEV1@example.de', role: 'dev' })).status, 409);
  assert.equal((await (await client()).call('POST', '/api/invitations', { email: 'x@example.de', role: 'dev' })).status, 401);
});

test('Ohne Mailserver erscheint der Link trotzdem in der Antwort', async () => {
  Object.assign(config.SMTP, { host: '' });
  const owner = await client('chef@example.de');
  const r = await owner.call('POST', '/api/invitations', { email: 'ohne-mail@example.de', role: 'dev' });
  assert.equal(r.status, 201);
  assert.equal(r.body.mail.sent, false);
  assert.equal(r.body.mail.reason, 'not-configured');
  assert.match(r.body.link, new RegExp(`^http://127\\.0\\.0\\.1:${server.address().port}/#einladung=`));
  assert.ok(!JSON.stringify((await owner.call('GET', '/api/invitations')).body).includes(tokenOf(r.body.link)), 'Token steht nicht in der Liste');
});

test('Einladung wird per Mail verschickt, Registrierung funktioniert genau einmal', async () => {
  useSmtp({ user: 'smtp-user', pass: 'smtp-pass' });
  const owner = await client('chef@example.de');
  const inv = await owner.call('POST', '/api/invitations', { email: 'Neu@Example.de', role: 'dev' });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.mail.sent, true);

  assert.equal(smtp.logins.at(-1), '\0smtp-user\0smtp-pass');
  const mail = smtp.mails.at(-1);
  assert.match(mail.rcpt[0], /neu@example\.de/);
  const { text, subject, head } = decode(mail);
  assert.match(subject, /Einladung/);
  assert.match(head, /Content-Type: text\/plain; charset=utf-8/);
  assert.ok(text.includes(inv.body.link), 'Link steht in der Mail');

  const token = tokenOf(inv.body.link);
  const anon = await client();
  const check = await anon.call('POST', '/api/invitations/check', { token });
  assert.deepEqual(check.body, { email: 'neu@example.de', role: 'dev' });
  assert.equal((await anon.call('POST', '/api/invitations/check', { token: 'falsch' })).status, 410);

  assert.equal((await anon.call('POST', '/api/register', { token, name: 'Neu', password: 'kurz' })).status, 400);
  assert.equal((await anon.call('POST', '/api/register', { token, name: 'a@b', password: PASSWORD })).status, 400);
  assert.equal((await anon.call('POST', '/api/register', { token, name: 'Dev 1', password: PASSWORD })).status, 409, 'Name vergeben');

  const reg = await anon.call('POST', '/api/register', { token, name: 'Neuling', password: PASSWORD });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.role, 'dev');
  assert.equal((await anon.call('GET', '/api/me')).body.user.email, 'neu@example.de', 'danach direkt angemeldet');

  assert.equal((await (await client()).call('POST', '/api/register', { token, name: 'Zweiter', password: PASSWORD })).status, 410);
  assert.equal((await (await client()).call('POST', '/api/login', { login: 'neu@example.de', password: PASSWORD })).status, 200);
  assert.equal((await owner.call('POST', '/api/invitations', { email: 'neu@example.de', role: 'dev' })).status, 409, 'Konto existiert jetzt');
});

test('Abgelaufene und widerrufene Einladungen sind unbrauchbar, neue Einladung ersetzt die alte', async () => {
  Object.assign(config.SMTP, { host: '' });
  const owner = await client('chef@example.de');
  const anon = await client();

  const a = await owner.call('POST', '/api/invitations', { email: 'abgelaufen@example.de', role: 'dev' });
  db.prepare('UPDATE invitations SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, a.body.invitation.id);
  assert.equal((await anon.call('POST', '/api/register', { token: tokenOf(a.body.link), name: 'Alt', password: PASSWORD })).status, 410);

  const b = await owner.call('POST', '/api/invitations', { email: 'widerruf@example.de', role: 'dev' });
  assert.equal((await owner.call('DELETE', `/api/invitations/${b.body.invitation.id}`)).status, 200);
  assert.equal((await anon.call('POST', '/api/register', { token: tokenOf(b.body.link), name: 'Widerruf', password: PASSWORD })).status, 410);
  assert.equal((await owner.call('DELETE', `/api/invitations/${b.body.invitation.id}`)).status, 404);

  const c1 = await owner.call('POST', '/api/invitations', { email: 'doppelt@example.de', role: 'dev' });
  const c2 = await owner.call('POST', '/api/invitations', { email: 'doppelt@example.de', role: 'owner' });
  assert.equal((await anon.call('POST', '/api/invitations/check', { token: tokenOf(c1.body.link) })).status, 410, 'alter Link tot');
  assert.equal((await anon.call('POST', '/api/invitations/check', { token: tokenOf(c2.body.link) })).body.role, 'owner');
});

test('In der Datenbank stehen nur Hashes der Links', () => {
  const rows = db.prepare('SELECT token_hash FROM invitations').all();
  assert.ok(rows.length > 0);
  rows.forEach((r) => assert.match(r.token_hash, /^[0-9a-f]{64}$/));
});

/* ---------- Passwort vergessen ---------- */

test('Passwort vergessen: gleiche Antwort für bekannte und unbekannte Adressen', async () => {
  useSmtp();
  config.BASE_URL = 'https://tickets.example.de';
  const anon = await client();
  const before = smtp.mails.length;

  const unknown = await anon.call('POST', '/api/password-reset/request', { email: 'niemand@example.de' });
  const bad = await anon.call('POST', '/api/password-reset/request', { email: 'kein-mail' });
  const known = await anon.call('POST', '/api/password-reset/request', { email: 'Dev1@example.de' });
  await flushMail();
  assert.deepEqual([unknown.status, bad.status, known.status], [200, 200, 200]);
  assert.deepEqual(unknown.body, known.body);
  assert.equal(smtp.mails.length, before + 1, 'nur an die bekannte Adresse');
  assert.match(smtp.mails.at(-1).rcpt[0], /dev1@example\.de/);
});

test('Passwort vergessen: Link setzt neues Passwort, beendet Sitzungen und gilt nur einmal', async () => {
  useSmtp();
  config.BASE_URL = 'https://tickets.example.de';
  const session = await client('altkonto-nicht-nutzen@example.de').catch(() => null);
  assert.equal(session, null);

  await auth.createUser('Reset-Test', 'dev', PASSWORD, 'reset@example.de');
  const loggedIn = await client('reset@example.de');
  const anon = await client();
  await anon.call('POST', '/api/password-reset/request', { email: 'reset@example.de' });
  await flushMail();
  const { text } = decode(smtp.mails.at(-1));
  const link = /https:\/\/tickets\.example\.de\/#passwort-zuruecksetzen=(\S+)/.exec(text);
  assert.ok(link, 'Link in der Mail');
  const token = link[1];

  assert.equal((await anon.call('POST', '/api/password-reset/confirm', { token, password: 'kurz' })).status, 400);
  assert.equal((await anon.call('POST', '/api/password-reset/confirm', { token: 'falsch', password: NEW_PASSWORD })).status, 410);
  assert.equal((await anon.call('POST', '/api/password-reset/confirm', { token, password: NEW_PASSWORD })).status, 200);

  assert.equal((await loggedIn.call('GET', '/api/me')).status, 401, 'alte Sitzung beendet');
  assert.equal((await (await client()).call('POST', '/api/login', { login: 'reset@example.de', password: PASSWORD })).status, 401);
  assert.equal((await (await client()).call('POST', '/api/login', { login: 'reset@example.de', password: NEW_PASSWORD })).status, 200);
  assert.equal((await anon.call('POST', '/api/password-reset/confirm', { token, password: NEW_PASSWORD })).status, 410, 'nur einmal');
});

test('Passwort vergessen: abgelaufener Link, Begrenzung, und ohne BASE_URL wird kein Link gesendet', async () => {
  useSmtp();
  config.BASE_URL = 'https://tickets.example.de';
  const anon = await client();
  await auth.createUser('Limit-Test', 'dev', PASSWORD, 'limit@example.de');

  const start = smtp.mails.length;
  for (let i = 0; i < 5; i += 1) await anon.call('POST', '/api/password-reset/request', { email: 'limit@example.de' });
  await flushMail();
  assert.equal(smtp.mails.length - start, 3, 'höchstens 3 Mails pro Stunde und Adresse');

  const { token_hash: hash } = db.prepare('SELECT token_hash FROM password_resets WHERE user_id = (SELECT id FROM users WHERE email = ?)').get('limit@example.de');
  db.prepare('UPDATE password_resets SET expires_at = ? WHERE token_hash = ?').run(Date.now() - 1000, hash);

  config.BASE_URL = '';
  await auth.createUser('Ohne-Base', 'dev', PASSWORD, 'ohnebase@example.de');
  const n = smtp.mails.length;
  assert.equal((await anon.call('POST', '/api/password-reset/request', { email: 'ohnebase@example.de' })).status, 200);
  await flushMail();
  assert.equal(smtp.mails.length, n, 'ohne BASE_URL keine Mail (Schutz vor gefälschtem Host-Header)');
  config.BASE_URL = 'https://tickets.example.de';
});

/* ---------- Kontenverwaltung ---------- */

test('Kontenverwaltung: nur Inhaber, Sperren und Freigeben, Schutz vor Aussperren', async () => {
  const dev = await client('dev1@example.de');
  const owner = await client('chef@example.de');
  assert.equal((await dev.call('GET', '/api/admin/users')).status, 403);

  const list = (await owner.call('GET', '/api/admin/users')).body;
  const devUser = list.find((u) => u.name === 'Dev 1');
  assert.equal(devUser.email, 'dev1@example.de');
  const self = list.find((u) => u.name === 'Inhaber');
  assert.equal((await owner.call('PATCH', `/api/admin/users/${self.id}`, { active: false })).status, 400);

  assert.equal((await owner.call('PATCH', `/api/admin/users/${devUser.id}`, { active: false })).status, 200);
  assert.equal((await dev.call('GET', '/api/me')).status, 401);
  assert.equal((await (await client()).call('POST', '/api/login', { login: 'dev1@example.de', password: PASSWORD })).status, 401);
  assert.equal((await owner.call('PATCH', `/api/admin/users/${devUser.id}`, { active: true })).status, 200);
  assert.equal((await (await client()).call('POST', '/api/login', { login: 'dev1@example.de', password: PASSWORD })).status, 200);
  assert.equal((await owner.call('PATCH', '/api/admin/users/99999', { active: false })).status, 404);

  // Ein zweiter Inhaber darf den ersten sperren, aber nie der letzte aktive Inhaber gesperrt werden.
  await auth.createUser('Chef 2', 'owner', PASSWORD, 'chef2@example.de');
  const chef2 = await client('chef2@example.de');
  assert.equal((await chef2.call('PATCH', `/api/admin/users/${self.id}`, { active: false })).status, 200);
  const c2 = (await chef2.call('GET', '/api/admin/users')).body.find((u) => u.name === 'Chef 2');
  assert.equal((await chef2.call('PATCH', `/api/admin/users/${c2.id}`, { active: false })).status, 400);
  assert.equal((await chef2.call('PATCH', `/api/admin/users/${self.id}`, { active: true })).status, 200, 'für die weiteren Tests wieder freigeben');
});

test('Die normale Benutzerliste verrät keine E-Mail-Adressen', async () => {
  const dev = await client('dev1@example.de');
  const users = (await dev.call('GET', '/api/users')).body;
  assert.ok(users.length > 0);
  users.forEach((u) => assert.equal(u.email, undefined));
});

/* ---------- Mailversand ---------- */

test('Mailversand verweigert Zugangsdaten ohne Verschlüsselung', async () => {
  const { sendMail } = require('../src/mailer');
  useSmtp({ user: 'u', pass: 'p', allowInsecure: false });
  await assert.rejects(() => sendMail({ to: 'x@example.de', subject: 'Test', text: 'Hallo' }), /Verschlüsselung/);
  useSmtp({ user: '', allowInsecure: false });
  await assert.rejects(() => sendMail({ to: 'x@example.de', subject: 'Test', text: 'Hallo' }), /Verschlüsselung/);
});

test('Mailversand: Umlaute im Betreff und Punkte am Zeilenanfang kommen unverändert an', async () => {
  const { sendMail } = require('../src/mailer');
  useSmtp();
  await sendMail({ to: 'x@example.de', subject: 'Prüfung für Müller', text: 'Zeile 1\n.Zeile mit Punkt\nÄÖÜ ß €' });
  const { text, subject } = decode(smtp.mails.at(-1));
  assert.equal(subject, 'Prüfung für Müller');
  assert.equal(text, 'Zeile 1\r\n.Zeile mit Punkt\r\nÄÖÜ ß €');
});

test('Fehler beim Mailserver lassen die Einladung bestehen und melden den Fehler', async () => {
  useSmtp({ port: 1 }); // dort lauscht niemand
  const owner = await client('chef@example.de');
  const r = await owner.call('POST', '/api/invitations', { email: 'fehler@example.de', role: 'dev' });
  assert.equal(r.status, 201);
  assert.equal(r.body.mail.sent, false);
  assert.equal(r.body.mail.reason, 'error');
  assert.ok(r.body.link);
});

/* ---------- Standard: keine Mails für Einladung und Passwort-Reset ---------- */

test('Standard: Einladungen und Passwort-Reset verschicken keine Mails, auch wenn SMTP eingerichtet ist', async () => {
  useSmtp();
  config.BASE_URL = 'https://tickets.example.de';
  config.ACCOUNT_MAILS = false;
  const owner = await client('chef@example.de');
  const anon = await client();
  const before = smtp.mails.length;

  const inv = await owner.call('POST', '/api/invitations', { email: 'ohne-account-mail@example.de', role: 'dev' });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.mail.sent, false);
  assert.ok(inv.body.link);
  assert.deepEqual((await anon.call('GET', '/api/config')).body, { passwordReset: false });

  await anon.call('POST', '/api/password-reset/request', { email: 'dev1@example.de' });
  await flushMail();
  assert.equal(smtp.mails.length, before, 'keine Mail');

  config.ACCOUNT_MAILS = true;
  assert.deepEqual((await anon.call('GET', '/api/config')).body, { passwordReset: true });
  config.ACCOUNT_MAILS = false;
});

/* ---------- Mails bei Abnahme und Ready for Deployment ---------- */

async function newTicket(who, extra = {}) {
  const r = await who.call('POST', '/api/tickets', { title: 'Zeugnis-Export', type: 'Feature', prio: 'Mittel', ...extra });
  assert.equal(r.status, 201);
  return r.body;
}
const status = (who, t, s) => who.call('PATCH', `/api/tickets/${t.id}`, { status: s });
const rcpts = (from) => smtp.mails.slice(from).map((m) => /<([^>]+)>/.exec(m.rcpt[0])[1]).sort();

test('Abnahme: alle anderen aktiven Inhaber bekommen eine Mail, sonst niemand', async () => {
  useSmtp();
  config.ACCOUNT_MAILS = false;
  config.BASE_URL = 'https://tickets.example.de';
  config.NOTIFY_DELAY_SECONDS = 0;
  const dev = await client('dev1@example.de');
  const t = await newTicket(dev, { assignee: 'Dev 1' });

  const n = smtp.mails.length;
  assert.equal((await status(dev, t, 'doing')).status, 200);
  assert.equal((await status(dev, t, 'test')).status, 200);
  await flushNotify();
  assert.equal(smtp.mails.length, n, 'andere Wechsel lösen keine Mail aus');

  assert.equal((await status(dev, t, 'abnahme')).status, 200);
  await flushNotify();
  assert.deepEqual(rcpts(n), ['chef2@example.de', 'chef@example.de']);
  const { subject, text } = decode(smtp.mails.at(-1));
  assert.match(subject, new RegExp(`^WZ-${t.id} wartet auf Abnahme: Zeugnis-Export`));
  assert.ok(text.includes(`https://tickets.example.de/#ticket=${t.id}`));
  assert.match(text, /Dev 1 hat das Ticket/);

  const m = smtp.mails.length;
  assert.equal((await status(dev, t, 'abnahme')).status, 200);
  await flushNotify();
  assert.equal(smtp.mails.length, m, 'gleicher Status: keine zweite Mail');
});

test('Ready for Deployment: Zuständiger und Ersteller, nicht der Inhaber selbst', async () => {
  const dev = await client('dev1@example.de');
  const owner = await client('chef@example.de');
  const t = await newTicket(dev, { assignee: 'Dev 1' });
  await status(dev, t, 'abnahme');
  await flushNotify();

  const n = smtp.mails.length;
  assert.equal((await status(owner, t, 'ready')).status, 200);
  await flushNotify();
  assert.deepEqual(rcpts(n), ['dev1@example.de'], 'Zuständiger und Ersteller sind dieselbe Person: eine Mail');
  assert.match(decode(smtp.mails.at(-1)).subject, /ist bereit für das Deployment/);

  assert.equal((await status(dev, t, 'done')).status, 200);
  await flushNotify();
  assert.equal(smtp.mails.length, n + 1, 'Erledigt löst keine Mail aus');
});

test('Ready: ohne anderen Beteiligten gehen die Mails an alle Entwickler mit Adresse', async () => {
  const owner = await client('chef@example.de');
  const t = await newTicket(owner); // Ersteller = Inhaber, kein Zuständiger
  await status(owner, t, 'abnahme');
  await flushNotify();
  const n = smtp.mails.length;
  await status(owner, t, 'ready');
  await flushNotify();
  assert.deepEqual(rcpts(n), ['dev1@example.de', 'limit@example.de', 'neu@example.de', 'ohnebase@example.de', 'reset@example.de'],
    'alle aktiven Entwickler mit Adresse; das Altkonto ohne Adresse wird übersprungen');
});

test('Wartezeit: wird der Status vorher zurückgenommen, geht keine Mail raus', async () => {
  const dev = await client('dev1@example.de');
  const t = await newTicket(dev);
  config.NOTIFY_DELAY_SECONDS = 0.3;
  const n = smtp.mails.length;
  await status(dev, t, 'abnahme');
  await status(dev, t, 'doing'); // aus Versehen geklickt und zurückgenommen
  await new Promise((r) => setTimeout(r, 600));
  await flushNotify();
  assert.equal(smtp.mails.length, n);

  await status(dev, t, 'abnahme');
  await new Promise((r) => setTimeout(r, 600));
  await flushNotify();
  assert.equal(smtp.mails.length, n + 2, 'bleibt der Status, kommt die Mail nach der Wartezeit (2 Inhaber)');
  config.NOTIFY_DELAY_SECONDS = 0;
});

test('Ohne SMTP-Einstellungen oder bei Mailfehlern funktioniert der Statuswechsel trotzdem', async () => {
  const dev = await client('dev1@example.de');
  Object.assign(config.SMTP, { host: '' });
  const t = await newTicket(dev);
  assert.equal((await status(dev, t, 'abnahme')).status, 200);

  useSmtp({ port: 1 });
  const t2 = await newTicket(dev);
  assert.equal((await status(dev, t2, 'abnahme')).status, 200);
  await flushNotify();
});
