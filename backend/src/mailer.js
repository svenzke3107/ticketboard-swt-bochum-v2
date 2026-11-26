'use strict';

/**
 * Minimaler SMTP-Versand ohne Fremdpaket (node:net / node:tls).
 * Unterstützt: verschlüsselt von Anfang an (SMTP_SECURE=true, meist Port 465) oder
 * STARTTLS (Port 587), Anmeldung per AUTH PLAIN bzw. LOGIN, reine Textmails in UTF-8.
 * Zugangsdaten werden nie unverschlüsselt gesendet, außer SMTP_ALLOW_INSECURE=true ist gesetzt.
 */

const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const config = require('./config');

const EMAIL_RE = /^[^\s@<>"',;:()\\]+@[^\s@<>"',;:()\\]+\.[^\s@<>"',;:()\\]+$/;

function isConfigured() {
  const s = config.SMTP;
  return !!(s.host && s.from);
}

/** Entfernt Zeilenumbrüche, damit keine zusätzlichen Mail-Kopfzeilen eingeschleust werden können. */
function oneLine(text) {
  return String(text).replace(/[\r\n]+/g, ' ').trim();
}

function addressOf(text) {
  const m = /<([^<>]+)>\s*$/.exec(oneLine(text));
  return m ? m[1] : oneLine(text);
}

function encodeHeader(text) {
  const t = oneLine(text);
  return /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${Buffer.from(t, 'utf8').toString('base64')}?=`;
}

function buildMessage({ from, to, subject, text }) {
  const domain = (addressOf(from).split('@')[1] || 'localhost').replace(/[^\w.-]/g, '');
  const body = Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return [
    `From: ${oneLine(from)}`,
    `To: ${oneLine(to)}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

/** Liest SMTP-Antworten (auch mehrzeilige) von einem Socket. */
function createReader(socket) {
  let buffer = '';
  let lines = [];
  let waiting = null;
  let failure = null;

  function deliver() {
    if (!waiting) return;
    if (failure) { const w = waiting; waiting = null; w.reject(failure); return; }
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const w = waiting;
        waiting = null;
        const reply = { code: Number(line.slice(0, 3)), lines };
        lines = [];
        w.resolve(reply);
        return;
      }
    }
  }
  const onData = (chunk) => { buffer += chunk.toString('utf8'); deliver(); };
  const onFail = (err) => { failure = err || new Error('Verbindung unerwartet beendet.'); deliver(); };
  socket.on('data', onData);
  socket.on('error', onFail);
  socket.on('close', () => onFail(new Error('Verbindung unerwartet beendet.')));

  return {
    read() {
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        deliver();
      });
    },
    stop() { socket.removeListener('data', onData); },
  };
}

function connect(settings) {
  return new Promise((resolve, reject) => {
    const opts = { host: settings.host, port: settings.port };
    const socket = settings.secure
      ? tls.connect({ ...opts, servername: settings.host }, () => resolve(socket))
      : net.connect(opts, () => resolve(socket));
    socket.setTimeout(settings.timeoutMs, () => socket.destroy(new Error('Zeitüberschreitung beim Mailserver.')));
    socket.once('error', reject);
  });
}

async function sendMail({ to, subject, text }) {
  const s = config.SMTP;
  if (!isConfigured()) return { sent: false, reason: 'not-configured' };
  const recipient = oneLine(to);
  if (!EMAIL_RE.test(recipient)) return { sent: false, reason: 'invalid-address' };

  let socket = await connect(s);
  let reader = createReader(socket);

  async function expect(okCodes, what) {
    const r = await reader.read();
    if (!okCodes.includes(r.code)) throw new Error(`Mailserver lehnte ab (${what}): ${r.lines.join(' ')}`);
    return r;
  }
  async function command(line, okCodes, what) {
    socket.write(`${line}\r\n`);
    return expect(okCodes, what);
  }

  try {
    await expect([220], 'Begrüßung');
    let ehlo = await command('EHLO ticketboard', [250], 'EHLO');
    let secured = s.secure;

    if (!secured && ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
      await command('STARTTLS', [220], 'STARTTLS');
      reader.stop();
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: s.host }, () => resolve(upgraded));
        upgraded.once('error', reject);
        upgraded.setTimeout(s.timeoutMs, () => upgraded.destroy(new Error('Zeitüberschreitung beim Mailserver.')));
      });
      reader = createReader(socket);
      ehlo = await command('EHLO ticketboard', [250], 'EHLO nach STARTTLS');
      secured = true;
    }

    if (s.user) {
      if (!secured && !s.allowInsecure) {
        throw new Error('Der Mailserver bietet keine Verschlüsselung an; Zugangsdaten werden nicht unverschlüsselt gesendet.');
      }
      const plain = Buffer.from(`\0${s.user}\0${s.pass}`, 'utf8').toString('base64');
      const methods = ehlo.lines.map((l) => l.slice(4)).find((l) => /^AUTH\b/i.test(l)) || '';
      if (/\bPLAIN\b/i.test(methods) || !/\bLOGIN\b/i.test(methods)) {
        await command(`AUTH PLAIN ${plain}`, [235], 'Anmeldung');
      } else {
        await command('AUTH LOGIN', [334], 'Anmeldung');
        await command(Buffer.from(s.user, 'utf8').toString('base64'), [334], 'Anmeldung');
        await command(Buffer.from(s.pass, 'utf8').toString('base64'), [235], 'Anmeldung');
      }
    } else if (!secured && !s.allowInsecure) {
      throw new Error('Der Mailserver bietet keine Verschlüsselung an. Zum Testen im eigenen Netz: SMTP_ALLOW_INSECURE=true.');
    }

    await command(`MAIL FROM:<${addressOf(s.from)}>`, [250], 'Absender');
    await command(`RCPT TO:<${recipient}>`, [250, 251], 'Empfänger');
    await command('DATA', [354], 'DATA');
    const message = buildMessage({ from: s.from, to: recipient, subject, text })
      .replace(/^\./gm, '..'); // Zeilen, die mit einem Punkt beginnen, müssen verdoppelt werden
    socket.write(`${message}\r\n.\r\n`);
    await expect([250], 'Nachricht');
    try { socket.write('QUIT\r\n'); } catch (_) { /* egal */ }
    return { sent: true };
  } finally {
    socket.destroy();
  }
}

/** Sendet eine Mail und fängt Fehler ab: ein Mailproblem darf nie eine Anfrage abstürzen lassen. */
async function trySend(mail) {
  try {
    return await sendMail(mail);
  } catch (err) {
    console.error(`E-Mail an ${mail.to} konnte nicht gesendet werden: ${err.message}`);
    return { sent: false, reason: 'error', message: err.message };
  }
}

module.exports = { isConfigured, sendMail, trySend, EMAIL_RE, buildMessage };
