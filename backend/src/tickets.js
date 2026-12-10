'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, tx, UPLOAD_DIR } = require('./db');
const config = require('./config');
const { HttpError } = require('./http-error');
const notify = require('./notify');

const TYPES = ['Feature', 'Bug', 'Anforderung'];
const PRIOS = ['Hoch', 'Mittel', 'Niedrig'];
const STATUSES = ['backlog', 'doing', 'test', 'abnahme', 'ready', 'done'];

/* ---------- Eingaben prüfen ---------- */

function text(value, field, min, max) {
  if (typeof value !== 'string') throw new HttpError(400, `${field} fehlt.`);
  const s = value.trim();
  if (s.length < min || s.length > max) {
    throw new HttpError(400, `${field} muss ${min === 0 ? 'höchstens' : `${min} bis`} ${max} Zeichen lang sein.`);
  }
  return s;
}

function optionalText(value, field, max) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > max) {
    throw new HttpError(400, `${field} ist zu lang (höchstens ${max} Zeichen).`);
  }
  return value.trimEnd();
}

function oneOf(value, list, field) {
  if (!list.includes(value)) throw new HttpError(400, `${field} ist ungültig.`);
  return value;
}

function assigneeId(name) {
  if (name === undefined || name === null || name === '') return null;
  if (typeof name !== 'string') throw new HttpError(400, 'Der Zuständige ist ungültig.');
  const user = db.prepare('SELECT id FROM users WHERE name = ? AND active = 1').get(name);
  if (!user) throw new HttpError(400, 'Dieser Zuständige existiert nicht.');
  return user.id;
}

function parseId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(404, 'Nicht gefunden.');
  return id;
}

/* ---------- Ausgabeformat ---------- */

function shape(row, comments, shots) {
  return {
    id: row.id,
    title: row.title,
    desc: row.description,
    type: row.type,
    prio: row.prio,
    status: row.status,
    assignee: row.assignee || '',
    creator: row.creator || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archived: !!row.archived_at,
    archivedAt: row.archived_at || null,
    comments: comments.map((c) => ({
      id: c.id, userId: c.user_id, who: c.author_name, text: c.text, edited: !!c.edited, at: c.created_at,
    })),
    shots: shots.map((s) => ({ id: s.id, name: s.name })),
  };
}

const TICKET_SQL = `
  SELECT t.id, t.title, t.description, t.type, t.prio, t.status, t.created_at, t.updated_at, t.archived_at,
         a.name AS assignee, c.name AS creator
  FROM tickets t
  LEFT JOIN users a ON a.id = t.assignee_id
  LEFT JOIN users c ON c.id = t.created_by
`;

function ticketById(id) {
  const row = db.prepare(`${TICKET_SQL} WHERE t.id = ?`).get(id);
  if (!row) return null;
  const comments = db.prepare('SELECT * FROM comments WHERE ticket_id = ? ORDER BY id').all(id);
  const shots = db.prepare('SELECT id, name FROM shots WHERE ticket_id = ? ORDER BY id').all(id);
  return shape(row, comments, shots);
}

function mustTicket(id) {
  const t = ticketById(id);
  if (!t) throw new HttpError(404, 'Ticket nicht gefunden.');
  return t;
}

/** Archivierte Tickets sind schreibgeschützt, bis sie wiederhergestellt werden. */
function mustActiveTicket(id) {
  const t = mustTicket(id);
  if (t.archived) throw new HttpError(409, 'Das Ticket ist archiviert. Stelle es zuerst wieder her, um es zu ändern.');
  return t;
}

function allTickets() {
  const rows = db.prepare(`${TICKET_SQL} ORDER BY t.id`).all();
  const comments = db.prepare('SELECT * FROM comments ORDER BY id').all();
  const shots = db.prepare('SELECT id, ticket_id, name FROM shots ORDER BY id').all();
  const byTicket = (list) => {
    const map = new Map();
    list.forEach((x) => {
      if (!map.has(x.ticket_id)) map.set(x.ticket_id, []);
      map.get(x.ticket_id).push(x);
    });
    return map;
  };
  const cm = byTicket(comments);
  const sm = byTicket(shots);
  return rows.map((r) => shape(r, cm.get(r.id) || [], sm.get(r.id) || []));
}

/* ---------- Screenshots ---------- */

const MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

function hasImageSignature(buf, mime) {
  if (mime === 'image/jpeg') return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/png') return buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/webp') return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

/** Schreibt ein Bild auf die Platte und trägt es in die Datenbank ein. Gibt den Dateinamen zurück. */
function storeShot(ticketId, name, dataUrl, written) {
  if (typeof dataUrl !== 'string') throw new HttpError(400, 'Ungültiges Bild.');
  const m = /^data:(image\/(?:jpeg|png|webp));base64,/.exec(dataUrl.slice(0, 40));
  if (!m) throw new HttpError(400, 'Nur JPEG-, PNG- und WebP-Bilder sind erlaubt.');
  const buf = Buffer.from(dataUrl.slice(m[0].length), 'base64');
  if (!buf.length) throw new HttpError(400, 'Das Bild ist leer.');
  if (buf.length > config.MAX_SHOT_BYTES) throw new HttpError(413, 'Das Bild ist zu groß (höchstens 6 MB).');
  if (!hasImageSignature(buf, m[1])) throw new HttpError(400, 'Die Datei ist kein gültiges Bild.');

  const count = db.prepare('SELECT COUNT(*) AS n FROM shots WHERE ticket_id = ?').get(ticketId).n;
  if (count >= config.MAX_SHOTS_PER_TICKET) {
    throw new HttpError(400, `Pro Ticket sind höchstens ${config.MAX_SHOTS_PER_TICKET} Screenshots erlaubt.`);
  }

  const file = crypto.randomUUID() + MIME_EXT[m[1]];
  fs.writeFileSync(path.join(UPLOAD_DIR, file), buf, { flag: 'wx' });
  written.push(file);
  const cleanName = String(name || 'Screenshot').replace(/[\u0000-\u001f<>]/g, '').slice(0, 120) || 'Screenshot';
  db.prepare('INSERT INTO shots (ticket_id, file, name, mime) VALUES (?, ?, ?, ?)').run(ticketId, file, cleanName, m[1]);
  return file;
}

function removeFiles(files) {
  files.forEach((f) => { try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch (_) { /* schon weg */ } });
}

/* ---------- Rechte ---------- */

/**
 * Abnahme-Regel:
 *  - "Ready for Deployment" setzt nur der Inhaber (nach seinem Test).
 *  - "Erledigt" setzt der Inhaber jederzeit, Entwickler nur ab "Ready for Deployment".
 */
function checkStatusChange(user, from, to) {
  if (from === to) return;
  if (user.role === 'owner') return;
  if (to === 'ready') throw new HttpError(403, 'Nur der Inhaber kann ein Ticket für das Deployment freigeben.');
  if (to === 'done' && from !== 'ready') {
    throw new HttpError(403, 'Ein Ticket kann erst nach der Freigabe (Ready for Deployment) auf Erledigt gesetzt werden.');
  }
}

/**
 * Archiv-Regel:
 *  - Archivieren: der Inhaber jederzeit, Entwickler nur erledigte Tickets.
 *  - Wiederherstellen: jeder angemeldete Nutzer.
 *  - Endgültig löschen: nur der Inhaber.
 */
function checkArchive(user, ticket) {
  if (user.role === 'owner') return;
  if (ticket.status !== 'done') throw new HttpError(403, 'Entwickler können nur erledigte Tickets archivieren.');
}

function checkDelete(user) {
  if (user.role !== 'owner') throw new HttpError(403, 'Nur der Inhaber kann Tickets löschen.');
}

/* ---------- Routen ---------- */

/** Trägt alle Ticket-Routen im Router (siehe server.js) ein. */
function register(route) {
  route('GET', '/api/tickets', (ctx) => ctx.json(allTickets()));

  route('POST', '/api/tickets', (ctx) => {
    const b = ctx.body;
    const title = text(b.title, 'Der Titel', 1, 200);
    const desc = optionalText(b.desc, 'Die Beschreibung', 10000);
    const type = oneOf(b.type, TYPES, 'Der Typ');
    const prio = oneOf(b.prio, PRIOS, 'Die Priorität');
    const assignee = assigneeId(b.assignee);
    const shots = Array.isArray(b.shots) ? b.shots : [];
    if (shots.length > config.MAX_SHOTS_PER_TICKET) throw new HttpError(400, 'Zu viele Screenshots.');

    const written = [];
    let id;
    try {
      id = tx(() => {
        const r = db.prepare(
          'INSERT INTO tickets (title, description, type, prio, status, assignee_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(title, desc, type, prio, 'backlog', assignee, ctx.user.id);
        const ticketId = Number(r.lastInsertRowid);
        shots.forEach((s) => storeShot(ticketId, s && s.name, s && s.dataUrl, written));
        return ticketId;
      });
    } catch (err) {
      removeFiles(written);
      throw err;
    }
    ctx.json(ticketById(id), 201);
  });

  route('PATCH', '/api/tickets/:id', (ctx) => {
    const id = parseId(ctx.params.id);
    const current = mustActiveTicket(id);
    const b = ctx.body;
    const sets = [];
    const values = [];

    if (b.title !== undefined) { sets.push('title = ?'); values.push(text(b.title, 'Der Titel', 1, 200)); }
    if (b.desc !== undefined) { sets.push('description = ?'); values.push(optionalText(b.desc, 'Die Beschreibung', 10000)); }
    if (b.type !== undefined) { sets.push('type = ?'); values.push(oneOf(b.type, TYPES, 'Der Typ')); }
    if (b.prio !== undefined) { sets.push('prio = ?'); values.push(oneOf(b.prio, PRIOS, 'Die Priorität')); }
    if (b.assignee !== undefined) { sets.push('assignee_id = ?'); values.push(assigneeId(b.assignee)); }
    if (b.status !== undefined) {
      const status = oneOf(b.status, STATUSES, 'Der Status');
      checkStatusChange(ctx.user, current.status, status);
      sets.push('status = ?');
      values.push(status);
    }

    if (sets.length) {
      sets.push("updated_at = datetime('now')");
      db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
    }
    if (b.status !== undefined) notify.statusChanged(id, current.status, b.status, ctx.user);
    ctx.json(ticketById(id));
  });

  /* ----- Archiv und Löschen ----- */

  route('POST', '/api/tickets/:id/archive', (ctx) => {
    const id = parseId(ctx.params.id);
    const current = mustActiveTicket(id);
    checkArchive(ctx.user, current);
    db.prepare("UPDATE tickets SET archived_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(id);
    ctx.json(ticketById(id));
  });

  route('POST', '/api/tickets/:id/restore', (ctx) => {
    const id = parseId(ctx.params.id);
    const current = mustTicket(id);
    if (current.archived) {
      db.prepare("UPDATE tickets SET archived_at = NULL, updated_at = datetime('now') WHERE id = ?").run(id);
    }
    ctx.json(ticketById(id));
  });

  route('DELETE', '/api/tickets/:id', (ctx) => {
    checkDelete(ctx.user);
    const id = parseId(ctx.params.id);
    mustTicket(id);
    const files = db.prepare('SELECT file FROM shots WHERE ticket_id = ?').all(id).map((s) => s.file);
    // Kommentare und Screenshot-Einträge löscht die Datenbank mit (ON DELETE CASCADE).
    db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
    removeFiles(files);
    ctx.json({ deleted: id });
  });

  /* ----- Kommentare ----- */

  route('POST', '/api/tickets/:id/comments', (ctx) => {
    const id = parseId(ctx.params.id);
    mustActiveTicket(id);
    const body = text(ctx.body.text, 'Der Kommentar', 1, 5000);
    db.prepare('INSERT INTO comments (ticket_id, user_id, author_name, text) VALUES (?, ?, ?, ?)')
      .run(id, ctx.user.id, ctx.user.name, body);
    db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").run(id);
    ctx.json(ticketById(id), 201);
  });

  const ownComment = (ctx) => {
    const c = db.prepare('SELECT id, ticket_id, user_id FROM comments WHERE id = ?').get(parseId(ctx.params.id));
    if (!c) throw new HttpError(404, 'Kommentar nicht gefunden.');
    if (c.user_id !== ctx.user.id) throw new HttpError(403, 'Du kannst nur deine eigenen Kommentare ändern oder löschen.');
    mustActiveTicket(c.ticket_id);
    return c;
  };

  route('PATCH', '/api/comments/:id', (ctx) => {
    const c = ownComment(ctx);
    const body = text(ctx.body.text, 'Der Kommentar', 1, 5000);
    db.prepare('UPDATE comments SET text = ?, edited = 1 WHERE id = ?').run(body, c.id);
    ctx.json(ticketById(c.ticket_id));
  });

  route('DELETE', '/api/comments/:id', (ctx) => {
    const c = ownComment(ctx);
    db.prepare('DELETE FROM comments WHERE id = ?').run(c.id);
    ctx.json(ticketById(c.ticket_id));
  });

  /* ----- Screenshots ----- */

  route('POST', '/api/tickets/:id/shots', (ctx) => {
    const id = parseId(ctx.params.id);
    mustActiveTicket(id);
    const written = [];
    try {
      storeShot(id, ctx.body.name, ctx.body.dataUrl, written);
    } catch (err) {
      removeFiles(written);
      throw err;
    }
    db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").run(id);
    ctx.json(ticketById(id), 201);
  });

  route('GET', '/api/shots/:id/file', async (ctx) => {
    const shot = db.prepare('SELECT file, mime FROM shots WHERE id = ?').get(parseId(ctx.params.id));
    if (!shot) throw new HttpError(404, 'Screenshot nicht gefunden.');
    await ctx.file(path.join(UPLOAD_DIR, shot.file), shot.mime, {
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=86400',
    });
  });

  route('DELETE', '/api/shots/:id', (ctx) => {
    const shot = db.prepare('SELECT id, ticket_id, file FROM shots WHERE id = ?').get(parseId(ctx.params.id));
    if (!shot) throw new HttpError(404, 'Screenshot nicht gefunden.');
    mustActiveTicket(shot.ticket_id);
    db.prepare('DELETE FROM shots WHERE id = ?').run(shot.id);
    removeFiles([shot.file]);
    ctx.json(ticketById(shot.ticket_id));
  });
}

module.exports = { register, TYPES, PRIOS, STATUSES };
