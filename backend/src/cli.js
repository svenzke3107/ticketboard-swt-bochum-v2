'use strict';

/**
 * Verwaltung per Kommandozeile: Konten anlegen und Datensicherung.
 * Aufruf: node src/cli.js <Befehl> ...   (im Container: docker compose exec -it app node src/cli.js ...)
 */

const fs = require('node:fs');
const path = require('node:path');
const auth = require('./auth');
const accounts = require('./accounts');
const { db, UPLOAD_DIR, DB_FILE } = require('./db');

const HELP = `Befehle:
  add-user <Name> <owner|dev> [--email Adresse]  Neues Konto anlegen (owner = Inhaber, dev = Entwickler)
  invite <Adresse> <owner|dev>  Einladungslink erzeugen (ohne Mailversand; Link selbst weitergeben)
  set-email <Name> <Adresse>    E-Mail-Adresse eines Kontos setzen oder ändern
  set-password <Name>           Passwort eines Kontos ändern
  list-users                    Alle Konten anzeigen
  deactivate-user <Name>        Konto sperren (Anmeldung nicht mehr möglich, Kommentare bleiben)
  activate-user <Name>          Gesperrtes Konto wieder freigeben
  backup <Zielordner> [--keep N]  Datenbank und Screenshots sichern, nur die letzten N Sicherungen behalten`;

function readPassword(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => { data += c; });
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0]));
      return;
    }
    process.stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const cleanup = () => { stdin.removeListener('data', onData); stdin.setRawMode(false); stdin.pause(); };
    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { cleanup(); process.stdout.write('\n'); resolve(buf); return; }
        if (ch === '\u0003') { cleanup(); process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') { buf = buf.slice(0, -1); continue; }
        if (ch >= ' ') buf += ch;
      }
    }
    stdin.on('data', onData);
  });
}

async function askNewPassword() {
  const first = await readPassword('Passwort (mindestens 10 Zeichen): ');
  if (process.stdin.isTTY) {
    const second = await readPassword('Passwort wiederholen: ');
    if (first !== second) throw new Error('Die Passwörter stimmen nicht überein.');
  }
  return first;
}

function backup(destination, keep) {
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  const root = path.resolve(destination);
  const dir = path.join(root, `ticketboard-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });
  // VACUUM INTO erzeugt eine konsistente Kopie, auch während der Server läuft.
  db.exec(`VACUUM INTO '${path.join(dir, 'ticketboard.db').replace(/'/g, "''")}'`);
  fs.cpSync(UPLOAD_DIR, path.join(dir, 'uploads'), { recursive: true });
  console.log(`Sicherung erstellt: ${dir}`);

  if (keep > 0) {
    const old = fs.readdirSync(root)
      .filter((n) => /^ticketboard-\d{8}-\d{6}$/.test(n))
      .sort()
      .slice(0, -keep);
    old.forEach((n) => fs.rmSync(path.join(root, n), { recursive: true, force: true }));
    if (old.length) console.log(`${old.length} alte Sicherung(en) gelöscht (behalten: ${keep}).`);
  }
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);

  if (cmd === 'add-user') {
    if (args.length < 2) throw new Error('Aufruf: add-user <Name> <owner|dev> [--email Adresse]');
    const e = args.indexOf('--email');
    if (e >= 0 && !args[e + 1]) throw new Error('--email braucht eine Adresse.');
    const email = e >= 0 ? args[e + 1] : undefined;
    const password = await askNewPassword();
    await auth.createUser(args[0], args[1], password, email);
    console.log(`Konto "${args[0]}" (${args[1]}) angelegt${email ? ` – Anmeldung mit ${email.toLowerCase()}` : ' – ohne E-Mail-Adresse, Anmeldung mit dem Namen'}.`);
  } else if (cmd === 'invite') {
    if (args.length < 2) throw new Error('Aufruf: invite <Adresse> <owner|dev>');
    console.log(`Einladungslink (einmal benutzbar, gültig ${Math.round(require('./config').INVITE_HOURS / 24)} Tage):`);
    console.log(accounts.createInvitationDirect(args[0], args[1]));
  } else if (cmd === 'set-email') {
    if (args.length < 2) throw new Error('Aufruf: set-email <Name> <Adresse>');
    auth.setEmail(args[0], args[1]);
    console.log('E-Mail-Adresse gespeichert.');
  } else if (cmd === 'set-password') {
    if (!args[0]) throw new Error('Aufruf: set-password <Name>');
    const password = await askNewPassword();
    await auth.setPassword(args[0], password);
    console.log('Passwort geändert. Bestehende Anmeldungen dieses Kontos wurden beendet.');
  } else if (cmd === 'list-users') {
    const users = auth.listUsers();
    if (!users.length) console.log('Noch keine Konten.');
    users.forEach((u) => console.log(`${String(u.id).padStart(3)}  ${u.name.padEnd(24)} ${(u.email || '–').padEnd(32)} ${u.role.padEnd(6)} ${u.active ? 'aktiv' : 'gesperrt'}`));
  } else if (cmd === 'deactivate-user' || cmd === 'activate-user') {
    if (!args[0]) throw new Error(`Aufruf: ${cmd} <Name>`);
    auth.setActive(args[0], cmd === 'activate-user');
    console.log(cmd === 'activate-user' ? 'Konto freigegeben.' : 'Konto gesperrt.');
  } else if (cmd === 'backup') {
    if (!args[0]) throw new Error('Aufruf: backup <Zielordner> [--keep N]');
    const i = args.indexOf('--keep');
    const keep = i >= 0 ? Number(args[i + 1]) : 0;
    if (i >= 0 && (!Number.isInteger(keep) || keep < 1)) throw new Error('--keep braucht eine ganze Zahl ab 1.');
    backup(args[0], keep);
  } else {
    console.log(HELP);
    if (cmd) process.exitCode = 1;
  }
  if (cmd) console.log(`(Datenbank: ${DB_FILE})`);
}

main().then(() => { try { db.close(); } catch (_) { /* egal */ } }).catch((err) => {
  console.error(`Fehler: ${err.message}`);
  process.exit(1);
});
