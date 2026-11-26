'use strict';

/**
 * Mails bei Statuswechseln. Nur zwei Wechsel lösen eine Mail aus:
 *   - "Abnahme"               -> an alle aktiven Inhaber (der Test wartet auf sie)
 *   - "Ready for Deployment"  -> an Zuständigen und Ersteller des Tickets; bleibt dadurch niemand übrig
 *                                (z. B. weil der Inhaber beides ist), an alle aktiven Entwickler
 * Die Person, die den Wechsel selbst gemacht hat, bekommt keine Mail. Konten ohne E-Mail-Adresse
 * werden übersprungen. Ohne SMTP-Einstellungen passiert nichts.
 *
 * Die Mail geht erst nach NOTIFY_DELAY_SECONDS raus und nur, wenn das Ticket dann noch im selben Status
 * steht. Die Wartezeit liegt im Arbeitsspeicher: bei einem Neustart des Servers in dieser Zeit entfällt die Mail.
 */

const config = require('./config');
const mailer = require('./mailer');
const { db } = require('./db');

const timers = new Map(); // Ticket-ID -> Timer
const pending = new Set();

const SUBJECTS = {
  abnahme: 'wartet auf Abnahme',
  ready: 'ist bereit für das Deployment',
};

function recipients(ticket, status, actorId) {
  const notSelf = (rows) => rows.filter((u) => u.email && u.id !== actorId);
  if (status === 'abnahme') {
    return notSelf(db.prepare("SELECT id, name, email FROM users WHERE role = 'owner' AND active = 1").all());
  }
  const involved = notSelf(db.prepare('SELECT id, name, email FROM users WHERE active = 1 AND id IN (?, ?)')
    .all(ticket.assignee_id ?? -1, ticket.created_by ?? -1));
  if (involved.length) return involved;
  return notSelf(db.prepare("SELECT id, name, email FROM users WHERE role = 'dev' AND active = 1").all());
}

function buildMail(ticket, status, actorName) {
  const key = `${config.TICKET_PREFIX}${ticket.id}`;
  const link = config.BASE_URL ? `\n\nTicket öffnen: ${config.BASE_URL}/#ticket=${ticket.id}` : '';
  const what = status === 'abnahme'
    ? 'Es wartet darauf, getestet und freigegeben zu werden.'
    : 'Der Inhaber hat es nach der Abnahme freigegeben.';
  return {
    subject: `${key} ${SUBJECTS[status]}: ${ticket.title}`.slice(0, 200),
    text: `${actorName} hat das Ticket ${key} "${ticket.title}" auf "${status === 'abnahme' ? 'Abnahme' : 'Ready for Deployment'}" gesetzt.\n${what}${link}`,
  };
}

/** Wird nach einem Statuswechsel aufgerufen. Fehler hier dürfen die Anfrage nie beeinträchtigen. */
function statusChanged(ticketId, from, to, actor) {
  try {
    if (from === to || !SUBJECTS[to]) return;
    clearTimeout(timers.get(ticketId)); // ein neuer Wechsel ersetzt einen wartenden
    timers.delete(ticketId);
    if (!mailer.isConfigured()) return;

    const run = () => {
      timers.delete(ticketId);
      const ticket = db.prepare('SELECT id, title, status, assignee_id, created_by FROM tickets WHERE id = ?').get(ticketId);
      if (!ticket || ticket.status !== to) return;
      const mail = buildMail(ticket, to, actor.name);
      recipients(ticket, to, actor.id).forEach((u) => {
        const p = mailer.trySend({ to: u.email, ...mail }).finally(() => pending.delete(p));
        pending.add(p);
      });
    };
    const ms = Math.max(0, config.NOTIFY_DELAY_SECONDS) * 1000;
    if (ms === 0) { run(); return; }
    const timer = setTimeout(run, ms);
    timer.unref();
    timers.set(ticketId, timer);
  } catch (err) {
    console.error(`Benachrichtigung fehlgeschlagen: ${err.message}`);
  }
}

function flush() { return Promise.all([...pending]); }

module.exports = { statusChanged, flush };
