'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Jeder Testlauf bekommt einen eigenen, leeren Datenordner.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ticketboard-test-'));

const auth = require('../src/auth');
const { createApp } = require('../src/server');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PASSWORD = 'ein-langes-passwort';

let server;
let base;

async function client(name, password = PASSWORD) {
  let cookie = '';
  async function call(method, url, body, headers = {}) {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set && set.includes('tb_session=') && !set.includes('Max-Age=0')) cookie = set.split(';')[0];
    const raw = await res.text();
    return { status: res.status, body: raw ? JSON.parse(raw) : null, res };
  }
  if (name) {
    const r = await call('POST', '/api/login', { name, password });
    assert.equal(r.status, 200, `Login von ${name} fehlgeschlagen`);
  }
  return { call, raw: () => ({ cookie }) };
}

test.before(async () => {
  await auth.createUser('Inhaber', 'owner', PASSWORD);
  await auth.createUser('Dev 1', 'dev', PASSWORD);
  await auth.createUser('Dev 2', 'dev', PASSWORD);
  await new Promise((resolve) => { server = createApp().listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => { server.close(); });

test('ohne Anmeldung ist kein Zugriff möglich', async () => {
  const c = await client();
  assert.equal((await c.call('GET', '/api/tickets')).status, 401);
  assert.equal((await c.call('GET', '/api/me')).status, 401);
  assert.equal((await c.call('GET', '/api/shots/1/file')).status, 401);
});

test('Login: falsches Passwort wird abgelehnt, richtiges setzt ein Cookie', async () => {
  const c = await client();
  assert.equal((await c.call('POST', '/api/login', { name: 'Inhaber', password: 'falsch-falsch' })).status, 401);
  assert.equal((await c.call('POST', '/api/login', { name: 'gibtsnicht', password: PASSWORD })).status, 401);
  const ok = await c.call('POST', '/api/login', { name: 'inhaber', password: PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.name, 'Inhaber');
  assert.match(ok.res.headers.get('set-cookie'), /HttpOnly/);
  assert.match(ok.res.headers.get('set-cookie'), /SameSite=Strict/);
  assert.equal((await c.call('GET', '/api/me')).body.user.role, 'owner');
});

test('Logout beendet die Sitzung', async () => {
  const c = await client('Dev 1');
  assert.equal((await c.call('GET', '/api/me')).status, 200);
  await c.call('POST', '/api/logout', {});
  assert.equal((await c.call('GET', '/api/me')).status, 401);
});

test('Ticket anlegen, ändern und mit Screenshot lesen', async () => {
  const dev = await client('Dev 1');
  const created = await dev.call('POST', '/api/tickets', {
    title: 'PDF-Umbruch', desc: 'Text', type: 'Bug', prio: 'Hoch', assignee: 'Dev 2',
    shots: [{ name: 'a.png', dataUrl: PNG }],
  });
  assert.equal(created.status, 201);
  const t = created.body;
  assert.equal(t.status, 'backlog');
  assert.equal(t.assignee, 'Dev 2');
  assert.equal(t.creator, 'Dev 1');
  assert.equal(t.shots.length, 1);

  const file = await fetch(`${base}/api/shots/${t.shots[0].id}/file`, { headers: { Cookie: dev.raw().cookie } });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'image/png');

  const patched = await dev.call('PATCH', `/api/tickets/${t.id}`, { status: 'doing', prio: 'Mittel', assignee: '' });
  assert.equal(patched.body.status, 'doing');
  assert.equal(patched.body.prio, 'Mittel');
  assert.equal(patched.body.assignee, '');

  const list = await dev.call('GET', '/api/tickets');
  assert.ok(list.body.some((x) => x.id === t.id));
});

test('Abnahme-Regel: Freigabe nur durch den Inhaber', async () => {
  const dev = await client('Dev 1');
  const owner = await client('Inhaber');
  const t = (await dev.call('POST', '/api/tickets', { title: 'Regel', type: 'Feature', prio: 'Mittel' })).body;

  await dev.call('PATCH', `/api/tickets/${t.id}`, { status: 'abnahme' });
  assert.equal((await dev.call('PATCH', `/api/tickets/${t.id}`, { status: 'ready' })).status, 403);
  assert.equal((await dev.call('PATCH', `/api/tickets/${t.id}`, { status: 'done' })).status, 403);

  assert.equal((await owner.call('PATCH', `/api/tickets/${t.id}`, { status: 'ready' })).status, 200);
  assert.equal((await dev.call('PATCH', `/api/tickets/${t.id}`, { status: 'done' })).status, 200);
});

test('Kommentare: nur eigene lassen sich ändern und löschen', async () => {
  const dev = await client('Dev 1');
  const other = await client('Dev 2');
  const owner = await client('Inhaber');
  const t = (await dev.call('POST', '/api/tickets', { title: 'Kommentare', type: 'Feature', prio: 'Niedrig' })).body;

  const withComment = (await dev.call('POST', `/api/tickets/${t.id}/comments`, { text: 'Erster' })).body;
  const cid = withComment.comments[0].id;
  assert.equal(withComment.comments[0].who, 'Dev 1');

  assert.equal((await other.call('PATCH', `/api/comments/${cid}`, { text: 'Fremd' })).status, 403);
  assert.equal((await owner.call('DELETE', `/api/comments/${cid}`)).status, 403);

  const edited = await dev.call('PATCH', `/api/comments/${cid}`, { text: 'Geändert' });
  assert.equal(edited.body.comments[0].text, 'Geändert');
  assert.equal(edited.body.comments[0].edited, true);

  const deleted = await dev.call('DELETE', `/api/comments/${cid}`);
  assert.equal(deleted.body.comments.length, 0);
  assert.equal((await dev.call('DELETE', `/api/comments/${cid}`)).status, 404);
});

test('Screenshots: hinzufügen und entfernen, Fremddateien werden abgelehnt', async () => {
  const dev = await client('Dev 1');
  const t = (await dev.call('POST', '/api/tickets', { title: 'Bilder', type: 'Bug', prio: 'Hoch' })).body;

  const added = await dev.call('POST', `/api/tickets/${t.id}/shots`, { name: 'x.png', dataUrl: PNG });
  assert.equal(added.status, 201);
  assert.equal(added.body.shots.length, 1);

  const fake = 'data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64');
  assert.equal((await dev.call('POST', `/api/tickets/${t.id}/shots`, { name: 'x', dataUrl: fake })).status, 400);
  const svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64');
  assert.equal((await dev.call('POST', `/api/tickets/${t.id}/shots`, { name: 'x', dataUrl: svg })).status, 400);

  const uploads = path.join(process.env.DATA_DIR, 'uploads');
  const before = fs.readdirSync(uploads).length;
  const removed = await dev.call('DELETE', `/api/shots/${added.body.shots[0].id}`);
  assert.equal(removed.body.shots.length, 0);
  assert.equal(fs.readdirSync(uploads).length, before - 1);
});

test('Archiv: Entwickler nur erledigte Tickets, archivierte sind schreibgeschützt', async () => {
  const dev = await client('Dev 1');
  const owner = await client('Inhaber');
  const t = (await dev.call('POST', '/api/tickets', { title: 'Archiv', type: 'Feature', prio: 'Mittel' })).body;
  assert.equal(t.archived, false);

  // Entwickler: offenes Ticket nicht archivierbar
  assert.equal((await dev.call('POST', `/api/tickets/${t.id}/archive`, {})).status, 403);

  // Inhaber: jederzeit
  const archived = await owner.call('POST', `/api/tickets/${t.id}/archive`, {});
  assert.equal(archived.status, 200);
  assert.equal(archived.body.archived, true);
  assert.ok(archived.body.archivedAt);
  assert.equal((await owner.call('POST', `/api/tickets/${t.id}/archive`, {})).status, 409);

  // Schreibgeschützt: Felder, Status, Kommentare, Screenshots
  assert.equal((await dev.call('PATCH', `/api/tickets/${t.id}`, { title: 'Neu' })).status, 409);
  assert.equal((await owner.call('PATCH', `/api/tickets/${t.id}`, { status: 'doing' })).status, 409);
  assert.equal((await dev.call('POST', `/api/tickets/${t.id}/comments`, { text: 'Hallo' })).status, 409);
  assert.equal((await dev.call('POST', `/api/tickets/${t.id}/shots`, { name: 'x.png', dataUrl: PNG })).status, 409);

  // Bleibt in der Liste, mit Kennzeichen
  const list = (await dev.call('GET', '/api/tickets')).body;
  assert.equal(list.find((x) => x.id === t.id).archived, true);

  // Wiederherstellen darf jeder; danach wieder änderbar
  const restored = await dev.call('POST', `/api/tickets/${t.id}/restore`, {});
  assert.equal(restored.status, 200);
  assert.equal(restored.body.archived, false);
  assert.equal(restored.body.archivedAt, null);
  assert.equal((await dev.call('PATCH', `/api/tickets/${t.id}`, { title: 'Neu' })).status, 200);

  // Entwickler: erledigtes Ticket archivierbar
  await owner.call('PATCH', `/api/tickets/${t.id}`, { status: 'done' });
  assert.equal((await dev.call('POST', `/api/tickets/${t.id}/archive`, {})).status, 200);
});

test('Löschen: nur der Inhaber, mit Kommentaren und Screenshot-Dateien', async () => {
  const dev = await client('Dev 1');
  const owner = await client('Inhaber');
  const t = (await dev.call('POST', '/api/tickets', {
    title: 'Weg damit', type: 'Bug', prio: 'Niedrig', shots: [{ name: 'a.png', dataUrl: PNG }],
  })).body;
  const withComment = (await dev.call('POST', `/api/tickets/${t.id}/comments`, { text: 'Notiz' })).body;
  const cid = withComment.comments[0].id;
  const shotId = t.shots[0].id;

  const uploads = path.join(process.env.DATA_DIR, 'uploads');
  const before = fs.readdirSync(uploads).length;

  assert.equal((await dev.call('DELETE', `/api/tickets/${t.id}`)).status, 403);

  const del = await owner.call('DELETE', `/api/tickets/${t.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, t.id);

  assert.equal(fs.readdirSync(uploads).length, before - 1);
  assert.ok(!(await owner.call('GET', '/api/tickets')).body.some((x) => x.id === t.id));
  assert.equal((await dev.call('PATCH', `/api/comments/${cid}`, { text: 'x' })).status, 404);
  assert.equal((await owner.call('GET', `/api/shots/${shotId}/file`)).status, 404);
  assert.equal((await owner.call('DELETE', `/api/tickets/${t.id}`)).status, 404);
});

test('Ungültige Eingaben werden abgelehnt', async () => {
  const dev = await client('Dev 1');
  assert.equal((await dev.call('POST', '/api/tickets', { title: '', type: 'Bug', prio: 'Hoch' })).status, 400);
  assert.equal((await dev.call('POST', '/api/tickets', { title: 'x', type: 'Unsinn', prio: 'Hoch' })).status, 400);
  assert.equal((await dev.call('POST', '/api/tickets', { title: 'x', type: 'Bug', prio: 'Hoch', assignee: 'Niemand' })).status, 400);
  assert.equal((await dev.call('PATCH', '/api/tickets/999999', { status: 'doing' })).status, 404);
  assert.equal((await dev.call('PATCH', '/api/tickets/abc', { status: 'doing' })).status, 404);
  const t = (await dev.call('POST', '/api/tickets', { title: 'ok', type: 'Bug', prio: 'Hoch' })).body;
  assert.equal((await dev.call('PATCH', `/api/tickets/${t.id}`, { status: 'unbekannt' })).status, 400);
});

test('Anfragen mit fremdem Origin werden abgelehnt', async () => {
  const dev = await client('Dev 1');
  const r = await dev.call('POST', '/api/tickets', { title: 'x', type: 'Bug', prio: 'Hoch' }, { Origin: 'https://boese.example' });
  assert.equal(r.status, 403);
});

test('Gesperrte Konten können sich nicht mehr anmelden', async () => {
  await auth.createUser('Gast', 'dev', PASSWORD);
  const c = await client('Gast');
  auth.setActive('Gast', false);
  assert.equal((await c.call('GET', '/api/me')).status, 401);
  const again = await client();
  assert.equal((await again.call('POST', '/api/login', { name: 'Gast', password: PASSWORD })).status, 401);
});

test('Nach zu vielen Fehlversuchen wird die Anmeldung gesperrt', async () => {
  const c = await client();
  let last;
  for (let i = 0; i < 9; i += 1) last = await c.call('POST', '/api/login', { name: 'Dev 2', password: 'falsch-falsch' });
  assert.equal(last.status, 429);
  assert.equal((await c.call('POST', '/api/login', { name: 'Dev 2', password: PASSWORD })).status, 429);
});

test('Sicherheits-Header und Gesundheitsprüfung', async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
});
