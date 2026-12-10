(function () {
  'use strict';

  /* ---------- Konfiguration ---------- */
  var PROJECT_NAME = 'Zeugnis-Software';
  var KEY_PREFIX = 'WZ-';
  var POLL_MS = 20000;
  var TYPES = ['Feature', 'Bug', 'Anforderung'];
  var PRIOS = ['Hoch', 'Mittel', 'Niedrig'];
  var STATUSES = [
    { id: 'backlog', label: 'Backlog' },
    { id: 'doing', label: 'In Arbeit' },
    { id: 'test', label: 'Im Test' },
    { id: 'abnahme', label: 'Abnahme' },
    { id: 'ready', label: 'Ready for Deployment' },
    { id: 'done', label: 'Erledigt' }
  ];
  /* ---------------------------------- */

  var state = {
    me: null, users: [], tickets: [],
    view: 'board', search: '', filter: 'Alle',
    selId: null, showNew: false, draft: blank(),
    commentDraft: '', editId: null, editDraft: '', delId: null,
    zoom: null,
    team: null,
    editTicket: null,  // { id, title, desc } solange Titel und Beschreibung bearbeitet werden
    showArchive: false, // true = archivierte Tickets anzeigen statt des Boards
    delTicket: null     // Ticket-ID, solange die Rückfrage zum Löschen offen ist
  };

  /* ---------- Hilfsfunktionen ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function blank() { return { title: '', desc: '', type: 'Feature', prio: 'Mittel', assignee: '', shots: [] }; }
  function initials(name) {
    if (!name) return '–';
    var words = name.trim().split(/\s+/);
    var ini = words.length > 1 ? words[0][0] + words[words.length - 1][0] : name.slice(0, 2);
    return ini.toUpperCase();
  }
  function statusOf(id) { return STATUSES.filter(function (s) { return s.id === id; })[0] || STATUSES[0]; }
  function ticket(id) { return state.tickets.filter(function (t) { return t.id === id; })[0] || null; }
  function icon(path, size) {
    return '<svg aria-hidden="true" width="' + (size || 16) + '" height="' + (size || 16) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' + path + '</svg>';
  }
  var ICON_CLOSE = '<path d="M6 6l12 12M18 6L6 18"/>';
  var ICON_IMG = '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M21 16l-5-5-8 8"/>';
  function fmt(s) {
    if (!s) return '';
    var d = new Date(String(s).replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function isOwner() { return !!state.me && state.me.role === 'owner'; }

  /** Spiegelt die Abnahme-Regel des Servers, damit nicht erlaubte Status gar nicht erst anklickbar sind. */
  function statusAllowed(t, to) {
    if (t.status === to || isOwner()) return true;
    if (to === 'ready') return false;
    if (to === 'done') return t.status === 'ready';
    return true;
  }

  /** Spiegelt die Archiv-Regel des Servers. */
  function archiveAllowed(t) { return isOwner() || t.status === 'done'; }

  var toastTimer = null;
  function toast(message) {
    var el = $('notice');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 6000);
  }
  function toastError(err) { toast(err && err.message ? err.message : 'Es ist ein Fehler aufgetreten.'); }

  /* ---------- Server ---------- */
  function api(method, url, body) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch(url, opts).then(function (res) {
      return res.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { /* keine JSON-Antwort */ }
        if (res.status === 401 && url !== '/api/login') {
          showLogin();
          throw new Error('Bitte erneut anmelden.');
        }
        if (!res.ok) throw new Error((data && data.error) || ('Fehler ' + res.status));
        return data;
      });
    });
  }

  function normalize(t) {
    t.shots = (t.shots || []).map(function (s) {
      return { id: s.id, name: s.name, src: '/api/shots/' + s.id + '/file' };
    });
    return t;
  }
  function upsert(t) {
    normalize(t);
    var found = false;
    state.tickets = state.tickets.map(function (x) {
      if (x.id === t.id) { found = true; return t; }
      return x;
    });
    if (!found) state.tickets.push(t);
  }
  function loadAll() {
    return Promise.all([api('GET', '/api/users'), api('GET', '/api/tickets')]).then(function (r) {
      state.users = r[0];
      state.tickets = r[1].map(normalize);
      if (state.selId && !ticket(state.selId)) state.selId = null;
    });
  }
  function people() { return state.users.map(function (u) { return u.name; }); }

  /** Schickt eine Änderung ab und übernimmt das aktualisierte Ticket aus der Antwort. */
  function mutate(promise) {
    return promise.then(function (t) {
      upsert(t);
      renderMain();
      renderDrawer();
      return t;
    }).catch(toastError);
  }

  /* ---------- Rendern ---------- */
  function filtered() {
    var q = state.search.trim().toLowerCase();
    return state.tickets.filter(function (t) {
      if (!!t.archived !== state.showArchive) return false;
      var okP = state.filter === 'Alle' || t.assignee === state.filter;
      var okT = !q || (KEY_PREFIX + t.id + ' ' + t.title).toLowerCase().indexOf(q) !== -1;
      return okP && okT;
    });
  }

  function renderFilters() {
    if (state.filter !== 'Alle' && people().indexOf(state.filter) === -1) state.filter = 'Alle';
    $('filters').innerHTML = ['Alle'].concat(people()).map(function (p) {
      return '<button class="chip" data-action="filter" data-value="' + esc(p) + '" aria-pressed="' + (state.filter === p) + '">' + esc(p) + '</button>';
    }).join('');
  }

  function cardHtml(t) {
    var shots = t.shots.length;
    return '<button class="card" data-action="open" data-id="' + t.id + '">' +
      '<span class="row"><span class="key">' + KEY_PREFIX + t.id + '</span><span class="badge t-' + esc(t.type) + '">' + esc(t.type) + '</span></span>' +
      '<span class="title">' + esc(t.title) + '</span>' +
      '<span class="row meta"><span class="left"><span class="dot p-' + esc(t.prio) + '" aria-hidden="true"></span>' + esc(t.prio) +
      (shots ? '<span class="left" style="margin-left:8px">' + icon(ICON_IMG, 13) + shots + '</span>' : '') +
      (t.comments.length ? '<span class="left" style="margin-left:8px">' + t.comments.length + ' Komm.</span>' : '') + '</span>' +
      '<span class="right"><span class="avatar" aria-hidden="true">' + esc(initials(t.assignee)) + '</span>' + esc(t.assignee || 'Offen') + '</span></span>' +
      '</button>';
  }

  function renderMain() {
    var items = filtered();
    $('count').textContent = (items.length === 1 ? '1 Ticket' : items.length + ' Tickets') + (state.showArchive ? ' im Archiv' : '');
    var archivedCount = state.tickets.filter(function (t) { return t.archived; }).length;
    var ab = $('archive-btn');
    ab.textContent = state.showArchive ? 'Zurück zum Board' : 'Archiv (' + archivedCount + ')';
    ab.setAttribute('aria-pressed', String(state.showArchive));
    var html;
    if (state.view === 'board' && !state.showArchive) {
      html = '<main class="board">' + STATUSES.map(function (s) {
        var cards = items.filter(function (t) { return t.status === s.id; });
        return '<section class="column">' +
          '<div class="column-head"><h2><span class="dot" style="background:var(--s-' + s.id + '-dot)" aria-hidden="true"></span>' + esc(s.label) + '</h2><span class="num">' + cards.length + '</span></div>' +
          cards.map(cardHtml).join('') +
          (cards.length ? '' : '<div class="empty">Keine Tickets</div>') +
          '</section>';
      }).join('') + '</main>';
    } else {
      html = '<main><div class="tablebox"><div class="table">' +
        '<div class="tr th"><span>Nr.</span><span>Titel</span><span>Typ</span><span>Priorität</span><span>Status</span><span>Zuständig</span></div>' +
        items.map(function (t) {
          var s = statusOf(t.status);
          return '<div class="tr"><span class="muted">' + KEY_PREFIX + t.id + '</span>' +
            '<button class="linkbtn" data-action="open" data-id="' + t.id + '">' + esc(t.title) + '</button>' +
            '<span><span class="badge t-' + esc(t.type) + '">' + esc(t.type) + '</span></span>' +
            '<span class="muted" style="display:flex;align-items:center;gap:6px"><span class="dot p-' + esc(t.prio) + '"></span>' + esc(t.prio) + '</span>' +
            '<span><span class="badge s-' + s.id + '">' + esc(s.label) + '</span></span>' +
            '<span class="muted">' + esc(t.assignee || 'Offen') + '</span></div>';
        }).join('') +
        (items.length ? '' : '<div class="tr"><span></span><span class="muted">' + (state.showArchive ? 'Keine archivierten Tickets' : 'Keine Tickets gefunden') + '</span></div>') +
        '</div></div></main>';
    }
    $('main').innerHTML = html;
  }

  /** list: Texte oder { id, label, disabled }. locked: alle Chips gesperrt (archiviertes Ticket). */
  function chips(label, list, current, action, locked) {
    return '<div class="chips" role="group" aria-label="' + esc(label) + '">' + list.map(function (o) {
      var id = typeof o === 'string' ? o : o.id;
      var text = typeof o === 'string' ? (o === '' ? 'Offen' : o) : o.label;
      var disabled = locked || (typeof o !== 'string' && o.disabled);
      var why = locked ? 'Archiviert. Zuerst wiederherstellen.' : 'Das darf nur der Inhaber.';
      return '<button class="chip big" data-key="' + action + '-' + esc(id) + '" data-action="' + action + '" data-value="' + esc(id) + '" aria-pressed="' + (id === current) + '"' +
        (disabled ? ' disabled title="' + why + '"' : '') + '>' + esc(text) + '</button>';
    }).join('') + '</div>';
  }

  function shotsHtml(shots, removeAction) {
    return '<div class="shots">' + shots.map(function (s) {
      return '<div class="shot">' +
        '<button class="thumb" data-action="zoom" data-id="' + esc(s.id) + '" aria-label="Screenshot vergrößern: ' + esc(s.name) + '"><img src="' + esc(s.src) + '" alt="' + esc(s.name) + '"></button>' +
        (removeAction ? '<button class="rm" data-action="' + removeAction + '" data-id="' + esc(s.id) + '" aria-label="Screenshot entfernen: ' + esc(s.name) + '">Entfernen</button>' : '') + '</div>';
    }).join('') + '</div>';
  }

  function withFocus(container, fn) {
    var a = document.activeElement;
    var key = a && container.contains(a) ? (a.getAttribute('data-key') || a.id) : null;
    fn();
    if (key) {
      var el = container.querySelector('[data-key="' + key + '"]') || document.getElementById(key);
      if (el) el.focus();
    }
  }

  function commentHtml(c) {
    var sel = ticket(state.selId);
    var own = state.me && c.userId === state.me.id && !(sel && sel.archived);
    var head = esc(c.who) + (c.at ? ' · ' + esc(fmt(c.at)) : '') + (c.edited ? ' · bearbeitet' : '');
    if (own && state.editId === c.id) {
      return '<div class="comment"><b>' + esc(c.who) + '</b>' +
        '<label class="label" for="cm-edit">Kommentar bearbeiten</label>' +
        '<textarea id="cm-edit" rows="3">' + esc(state.editDraft) + '</textarea>' +
        '<div class="cactions"><button class="btn" data-action="saveEdit">Speichern</button>' +
        '<button class="btn ghost" data-action="cancelEdit">Abbrechen</button></div></div>';
    }
    if (own && state.delId === c.id) {
      return '<div class="comment"><b>' + head + '</b>' + esc(c.text) +
        '<div class="cactions" role="alert"><span class="label" style="align-self:center">Kommentar wirklich löschen?</span>' +
        '<button class="btn" style="background:var(--danger)" data-action="confirmDel" data-id="' + c.id + '">Ja, löschen</button>' +
        '<button class="btn ghost" data-action="cancelDel">Abbrechen</button></div></div>';
    }
    return '<div class="comment"><b>' + head + '</b>' + esc(c.text) +
      (own ? '<div class="cactions">' +
        '<button class="link" data-action="editComment" data-id="' + c.id + '">Bearbeiten</button>' +
        '<button class="link danger" data-action="delComment" data-id="' + c.id + '">Löschen</button></div>' : '') +
      '</div>';
  }

  function renderDrawer() {
    var box = $('drawer');
    var t = ticket(state.selId);
    if (!t) { box.innerHTML = ''; return; }
    var statusList = STATUSES.map(function (s) { return { id: s.id, label: s.label, disabled: !statusAllowed(t, s.id) }; });
    var hint = '';
    if (t.status === 'abnahme') hint = 'Wartet auf den Test durch den Inhaber. Nur der Inhaber kann auf „Ready for Deployment“ setzen.';
    else if (!isOwner()) hint = '„Ready for Deployment“ setzt der Inhaber nach der Abnahme. „Erledigt“ ist erst danach möglich.';
    var arch = !!t.archived;
    if (arch) hint = '';
    var ed = !arch && state.editTicket && state.editTicket.id === t.id ? state.editTicket : null;
    var titleHtml = ed
      ? '<div class="field"><label class="label" for="et-title">Titel</label>' +
        '<input id="et-title" type="text" maxlength="200" value="' + esc(ed.title) + '"></div>'
      : '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">' +
        '<h2 style="font-size:20px;font-weight:650;line-height:1.3">' + esc(t.title) + '</h2>' +
        (arch ? '' : '<button class="btn ghost small" data-action="editTicket">Bearbeiten</button>') + '</div>';
    var archBanner = arch
      ? '<div class="archived-note" role="status"><span>Archiviert am ' + esc(fmt(t.archivedAt)) + '. Das Ticket ist schreibgeschützt.</span>' +
        '<button class="btn small" data-action="restoreTicket">Wiederherstellen</button></div>'
      : '';
    var manage;
    if (state.delTicket === t.id) {
      manage = '<div class="cactions" role="alert"><span class="label" style="align-self:center">' + KEY_PREFIX + t.id +
        ' mit allen Kommentaren und Screenshots endgültig löschen? Das lässt sich nicht rückgängig machen.</span>' +
        '<button class="btn" style="background:var(--danger)" data-action="confirmDelTicket">Ja, endgültig löschen</button>' +
        '<button class="btn ghost" data-action="cancelDelTicket">Abbrechen</button></div>';
    } else {
      manage = '<div class="cactions">' +
        (arch ? '' : '<button class="btn ghost small" data-action="archiveTicket"' +
          (archiveAllowed(t) ? '' : ' disabled title="Entwickler können nur erledigte Tickets archivieren."') + '>Archivieren</button>') +
        (isOwner() ? '<button class="btn ghost small danger" data-action="delTicket">Löschen</button>' : '') + '</div>' +
        (!arch && !archiveAllowed(t) ? '<p class="hint">Archivieren ist für Entwickler möglich, sobald das Ticket erledigt ist.</p>' : '');
    }
    var descHtml = ed
      ? '<div class="field"><label class="label" for="et-desc">Beschreibung</label>' +
        '<textarea id="et-desc" rows="6">' + esc(ed.desc) + '</textarea>' +
        '<div class="footer" style="justify-content:flex-start">' +
        '<button class="btn" data-action="saveTicket"' + (ed.title.trim() ? '' : ' disabled') + '>Speichern</button>' +
        '<button class="btn ghost" data-action="cancelTicket">Abbrechen</button></div></div>'
      : '<div class="field"><div class="label">Beschreibung</div><p style="line-height:1.55;white-space:pre-wrap">' +
        esc(t.desc && t.desc.trim() ? t.desc : 'Keine Beschreibung hinterlegt.') + '</p></div>';
    withFocus(box, function () {
      box.innerHTML =
        '<div class="overlay"><button class="backdrop" data-action="close" aria-label="Detailansicht schließen"></button>' +
        '<aside class="drawer" role="dialog" aria-label="Ticketdetails">' +
        '<div class="top"><div style="display:flex;align-items:center;gap:10px"><span class="label">' + KEY_PREFIX + t.id + '</span><span class="badge t-' + esc(t.type) + '">' + esc(t.type) + '</span></div>' +
        '<button class="iconbtn" data-action="close" aria-label="Schließen">' + icon(ICON_CLOSE) + '</button></div>' +
        archBanner +
        '<div>' + titleHtml +
        '<p class="hint" style="margin-top:4px">Erstellt' + (t.creator ? ' von ' + esc(t.creator) : '') + ' am ' + esc(fmt(t.createdAt)) + '</p></div>' +
        '<div class="field"><div class="label">Status</div>' + chips('Status ändern', statusList, t.status, 'setStatus', arch) +
        (hint ? '<p class="hint">' + esc(hint) + '</p>' : '') + '</div>' +
        '<div class="field"><div class="label">Zuständig</div>' + chips('Zuständigen ändern', [''].concat(people()), t.assignee, 'setAssignee', arch) + '</div>' +
        '<div class="field"><div class="label">Priorität</div>' + chips('Priorität ändern', PRIOS, t.prio, 'setPrio', arch) + '</div>' +
        '<div class="field"><div class="label">Typ</div>' + chips('Typ ändern', TYPES, t.type, 'setType', arch) + '</div>' +
        descHtml +
        '<div class="field"><div class="label">Screenshots (' + t.shots.length + ')</div>' + shotsHtml(t.shots, arch ? null : 'rmShot') +
        (arch ? '' : '<label class="hint" for="shot-input">Bilddatei auswählen oder im Kommentarfeld mit Strg+V einfügen</label>' +
          '<input id="shot-input" type="file" accept="image/*" multiple>') + '</div>' +
        '<div class="field" style="padding-top:16px;border-top:1px solid var(--line);gap:12px"><div class="label">Kommentare (' + t.comments.length + ')</div>' +
        t.comments.map(commentHtml).join('') +
        (arch ? '' : '<label class="label" for="cm-input">Neuer Kommentar</label>' +
          '<textarea id="cm-input" rows="3" placeholder="Rückfrage, Notiz oder Update">' + esc(state.commentDraft) + '</textarea>' +
          '<div><button class="btn" data-action="addComment">Kommentar senden</button></div>') + '</div>' +
        '<div class="field" style="padding-top:16px;border-top:1px solid var(--line)"><div class="label">Ticket verwalten</div>' + manage + '</div>' +
        '</aside></div>';
    });
  }

  function renderModal() {
    var box = $('modal');
    if (!state.showNew) { box.innerHTML = ''; return; }
    var d = state.draft;
    withFocus(box, function () {
      box.innerHTML =
        '<div class="overlay modal-wrap"><button class="backdrop" data-action="closeNew" aria-label="Dialog schließen"></button>' +
        '<div class="modal" role="dialog" aria-label="Neues Ticket">' +
        '<div class="top"><h2 style="font-size:18px;font-weight:650">Neues Ticket</h2><button class="iconbtn" data-action="closeNew" aria-label="Schließen">' + icon(ICON_CLOSE) + '</button></div>' +
        '<div class="field"><label class="label" for="nt-title">Titel</label><input id="nt-title" type="text" maxlength="200" placeholder="Kurz beschreiben, was gebraucht wird" value="' + esc(d.title) + '"></div>' +
        '<div class="field"><label class="label" for="nt-desc">Beschreibung</label><textarea id="nt-desc" rows="4" placeholder="Was soll passieren? Woran erkennt man, dass es fertig ist?">' + esc(d.desc) + '</textarea></div>' +
        '<div class="field"><div class="label">Typ</div>' + chips('Typ wählen', TYPES, d.type, 'dType') + '</div>' +
        '<div class="field"><div class="label">Priorität</div>' + chips('Priorität wählen', PRIOS, d.prio, 'dPrio') + '</div>' +
        '<div class="field"><div class="label">Zuständig</div>' + chips('Zuständigen wählen', [''].concat(people()), d.assignee, 'dAssignee') + '</div>' +
        '<div class="field"><div class="label">Screenshots</div>' + shotsHtml(d.shots, 'rmDShot') +
        '<label class="hint" for="nt-shots">Bilddatei auswählen oder im Beschreibungsfeld mit Strg+V einfügen</label>' +
        '<input id="nt-shots" type="file" accept="image/*" multiple></div>' +
        '<div class="footer"><button class="btn ghost" data-action="closeNew">Abbrechen</button>' +
        '<button class="btn" data-action="create"' + (d.title.trim() ? '' : ' disabled') + '>Ticket anlegen</button></div>' +
        '</div></div>';
    });
  }

  /* ---------- Team (nur Inhaber): Konten und Einladungen ---------- */
  function roleLabel(r) { return r === 'owner' ? 'Inhaber' : 'Entwickler'; }

  function loadTeam() {
    return Promise.all([api('GET', '/api/admin/users'), api('GET', '/api/invitations')]).then(function (r) {
      state.team.users = r[0];
      state.team.invitations = r[1];
    });
  }

  function renderTeam() {
    var box = $('team'), t = state.team;
    if (!t) { box.innerHTML = ''; return; }
    var me = state.me ? state.me.id : null;
    withFocus(box, function () {
      var users = (t.users || []).map(function (u) {
        var self = u.id === me;
        return '<div class="urow"><div class="meta"><b>' + esc(u.name) + '<span class="tag">' + roleLabel(u.role) + '</span>' +
          (u.active ? '' : '<span class="tag">gesperrt</span>') + '</b><span>' + esc(u.email || 'keine E-Mail-Adresse (Anmeldung mit dem Namen)') + '</span></div>' +
          (self ? '<span class="hint">Das bist du</span>' :
            '<button class="btn ghost small" data-action="toggleUser" data-id="' + esc(u.id) + '" data-value="' + (u.active ? 'off' : 'on') + '">' +
            (u.active ? 'Sperren' : 'Freigeben') + '</button>') + '</div>';
      }).join('');
      var invs = (t.invitations || []).map(function (i) {
        return '<div class="urow"><div class="meta"><b>' + esc(i.email) + '<span class="tag">' + roleLabel(i.role) + '</span></b>' +
          '<span>Gültig bis ' + esc(fmt(new Date(i.expiresAt).toISOString().slice(0, 19).replace('T', ' '))) + '</span></div>' +
          '<button class="btn ghost small" data-action="revokeInv" data-id="' + esc(i.id) + '">Zurückziehen</button></div>';
      }).join('');
      var result = '';
      if (t.result) {
        var m = t.result.mail;
        result = '<div class="linkbox" role="status"><b>Einladung für ' + esc(t.result.email) + ' erstellt</b>' +
          '<span class="hint">' + (m.sent ? 'Die Mail wurde versendet. Der Link funktioniert genauso, falls sie nicht ankommt:' :
            (m.reason === 'not-configured' ? 'Einladungen werden nicht per Mail verschickt. Schicke diesen Link selbst weiter (einmal benutzbar):' :
              'Die Mail konnte nicht gesendet werden. Schicke diesen Link selbst weiter (einmal benutzbar):')) + '</span>' +
          '<code>' + esc(t.result.link) + '</code>' +
          '<div><button class="btn small" data-action="copyLink">Link kopieren</button></div></div>';
      }
      box.innerHTML =
        '<div class="overlay modal-wrap"><button class="backdrop" data-action="closeTeam" aria-label="Dialog schließen"></button>' +
        '<div class="modal team-modal" role="dialog" aria-label="Team">' +
        '<div class="top"><h2 style="font-size:18px;font-weight:650">Team</h2><button class="iconbtn" data-action="closeTeam" aria-label="Schließen">' + icon(ICON_CLOSE) + '</button></div>' +
        '<div class="field"><div class="section-title">Person einladen</div>' +
        '<label class="label" for="inv-email">E-Mail-Adresse</label>' +
        '<input id="inv-email" type="text" inputmode="email" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="name@firma.de" value="' + esc(t.email) + '">' +
        '<div class="label" style="margin-top:6px">Rolle</div>' + chips('Rolle wählen', [{ id: 'dev', label: 'Entwickler' }, { id: 'owner', label: 'Inhaber' }], t.role, 'invRole') +
        (t.error ? '<p class="error" role="alert">' + esc(t.error) + '</p>' : '') +
        '<div><button class="btn" data-action="invite"' + (t.busy || !t.email.trim() ? ' disabled' : '') + '>Einladung senden</button></div></div>' +
        result +
        (invs ? '<div class="field"><div class="section-title">Offene Einladungen</div><div class="rows">' + invs + '</div></div>' : '') +
        '<div class="field"><div class="section-title">Konten</div><div class="rows">' + (users || '<p class="hint">Lade …</p>') + '</div></div>' +
        '</div></div>';
    });
  }

  function openTeam() {
    state.team = { users: [], invitations: [], email: '', role: 'dev', result: null, error: '', busy: false };
    renderTeam();
    loadTeam().then(renderTeam).catch(function (err) { toastError(err); });
  }

  function renderZoom() {
    var box = $('zoom');
    if (!state.zoom) { box.innerHTML = ''; return; }
    box.innerHTML = '<div class="overlay zoom"><button class="backdrop" data-action="closeZoom" aria-label="Vorschau schließen" style="background:rgba(20,24,34,.85)"></button>' +
      '<img src="' + esc(state.zoom) + '" alt="Screenshot in voller Größe">' +
      '<button class="iconbtn" data-action="closeZoom" aria-label="Schließen">' + icon(ICON_CLOSE) + '</button></div>';
  }

  function renderAll() {
    $('who').innerHTML = state.me ? '<b>' + esc(state.me.name) + '</b> · ' + (state.me.role === 'owner' ? 'Inhaber' : 'Entwickler') : '';
    renderFilters(); renderMain(); renderDrawer(); renderModal(); renderZoom(); renderTeam();
  }

  /* ---------- Bilder ---------- */
  function readImage(file) {
    return new Promise(function (resolve) {
      if (!file || !file.type || file.type.indexOf('image/') !== 0 || file.size > 15 * 1024 * 1024) { resolve(null); return; }
      var reader = new FileReader();
      reader.onerror = function () { resolve(null); };
      reader.onload = function () {
        var img = new Image();
        img.onerror = function () { resolve(null); };
        img.onload = function () {
          var max = 1600, w = img.width, h = img.height;
          if (w > max || h > max) { var f = max / Math.max(w, h); w = Math.round(w * f); h = Math.round(h * f); }
          var c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve({ id: 'neu-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8), name: file.name || 'Screenshot', src: c.toDataURL('image/jpeg', 0.85) });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }
  function readImages(files) {
    return Promise.all(Array.prototype.slice.call(files || []).map(readImage)).then(function (a) { return a.filter(Boolean); });
  }
  function pasted(e) {
    var items = (e.clipboardData && e.clipboardData.items) || [], out = [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === 'file' && items[i].type.indexOf('image/') === 0) { var f = items[i].getAsFile(); if (f) out.push(f); }
    }
    return out;
  }
  function uploadShots(ticketId, files) {
    readImages(files).then(function (shots) {
      return shots.reduce(function (chain, s) {
        return chain.then(function () {
          return api('POST', '/api/tickets/' + ticketId + '/shots', { name: s.name, dataUrl: s.src }).then(function (t) {
            upsert(t); renderMain(); renderDrawer();
          });
        });
      }, Promise.resolve());
    }).catch(toastError);
  }
  function addShotsToDraft(files) {
    readImages(files).then(function (shots) {
      if (!shots.length) return;
      state.draft.shots = state.draft.shots.concat(shots);
      renderModal();
    });
  }
  function findShot(id) {
    var t = ticket(state.selId);
    var pool = (t ? t.shots : []).concat(state.draft.shots);
    return pool.filter(function (s) { return String(s.id) === String(id); })[0];
  }

  /* ---------- Anmeldung ---------- */
  var pollTimer = null;
  var pendingTicket = null; // Ticket aus einem Mail-Link (#ticket=12), wird nach der Anmeldung geöffnet
  function showPanel(name, focusId) {
    Array.prototype.forEach.call(document.querySelectorAll('#login [data-panel]'), function (f) {
      f.hidden = f.getAttribute('data-panel') !== name;
    });
    Array.prototype.forEach.call(document.querySelectorAll('#login .error, #login .okmsg'), function (m) { m.hidden = true; });
    $('app').hidden = true;
    $('login').hidden = false;
    var el = $(focusId);
    if (el) el.focus();
  }
  function applyPublicConfig() {
    return api('GET', '/api/config').then(function (c) {
      var b = document.querySelector('#login-form [data-action="forgot"]');
      if (b) b.hidden = !c.passwordReset;
    }).catch(function () { /* Link bleibt sichtbar */ });
  }
  function showLogin() {
    state.me = null; state.selId = null; state.showNew = false; state.zoom = null; state.team = null;
    renderTeam();
    clearInterval(pollTimer);
    showPanel('login', 'login-name');
  }
  function showApp() {
    $('login').hidden = true;
    $('team-btn').hidden = !isOwner();
    if (pendingTicket && ticket(pendingTicket)) { state.selId = pendingTicket; state.commentDraft = ''; }
    pendingTicket = null;
    $('app').hidden = false;
    renderAll();
    clearInterval(pollTimer);
    pollTimer = setInterval(refresh, POLL_MS);
  }

  /** Holt den neuesten Stand, ohne laufende Eingaben zu stören. */
  function refresh() {
    if (!state.me || document.hidden) return;
    loadAll().then(function () {
      renderFilters(); renderMain();
      if (!state.editId && !state.delId && !state.commentDraft && !state.editTicket && !state.delTicket) renderDrawer();
    }).catch(function () { /* beim nächsten Durchlauf erneut */ });
  }

  /* ---------- Ereignisse ---------- */
  document.addEventListener('click', function (e) {
    var el = e.target.closest('[data-action]');
    if (!el || el.disabled) return;
    var a = el.getAttribute('data-action'), v = el.getAttribute('data-value'), id = el.getAttribute('data-id');
    var t = ticket(state.selId);

    if (a === 'view') {
      state.view = v;
      Array.prototype.forEach.call(document.querySelectorAll('[data-action="view"]'), function (b) {
        b.setAttribute('aria-pressed', String(b.getAttribute('data-value') === v));
      });
      renderMain();
    }
    else if (a === 'filter') { state.filter = v; renderFilters(); renderMain(); }
    else if (a === 'forgot') { showPanel('forgot', 'forgot-email'); }
    else if (a === 'toLogin') { showPanel('login', 'login-name'); }
    else if (a === 'team') { openTeam(); }
    else if (a === 'closeTeam') { state.team = null; renderTeam(); }
    else if (a === 'invRole' && state.team) { state.team.role = v; renderTeam(); }
    else if (a === 'invite' && state.team) {
      var tm = state.team;
      tm.busy = true; tm.error = ''; tm.result = null; renderTeam();
      api('POST', '/api/invitations', { email: tm.email.trim(), role: tm.role }).then(function (r) {
        if (!state.team) return;
        state.team.result = { email: r.invitation.email, link: r.link, mail: r.mail };
        state.team.email = '';
        return loadTeam();
      }).catch(function (err) { if (state.team) state.team.error = err.message; })
        .then(function () { if (state.team) { state.team.busy = false; renderTeam(); } });
    }
    else if (a === 'copyLink' && state.team && state.team.result) {
      var link = state.team.result.link;
      var done = function () { toast('Link kopiert.'); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(done, function () { toast('Kopieren nicht möglich. Bitte den Link markieren und mit Strg+C kopieren.'); });
      else toast('Kopieren nicht möglich. Bitte den Link markieren und mit Strg+C kopieren.');
    }
    else if (a === 'revokeInv' && state.team) {
      api('DELETE', '/api/invitations/' + id).then(loadTeam).then(renderTeam).catch(toastError);
    }
    else if (a === 'toggleUser' && state.team) {
      api('PATCH', '/api/admin/users/' + id, { active: v === 'on' }).then(loadTeam).then(function () { renderTeam(); loadAll().then(function () { renderFilters(); renderMain(); }); }).catch(toastError);
    }
    else if (a === 'logout') {
      api('POST', '/api/logout', {}).catch(function () { /* egal */ }).then(function () { showLogin(); });
    }
    else if (a === 'open') { state.selId = Number(id); state.commentDraft = ''; state.editId = null; state.delId = null; state.editTicket = null; state.delTicket = null; renderDrawer(); }
    else if (a === 'close') { state.selId = null; state.editId = null; state.delId = null; state.editTicket = null; state.delTicket = null; renderDrawer(); }
    else if (a === 'toggleArchive') { state.showArchive = !state.showArchive; renderMain(); }
    else if (a === 'archiveTicket' && t) {
      mutate(api('POST', '/api/tickets/' + t.id + '/archive', {}).then(function (nt) {
        state.editTicket = null; state.editId = null; state.delId = null;
        toast(KEY_PREFIX + nt.id + ' wurde archiviert.');
        return nt;
      }));
    }
    else if (a === 'restoreTicket' && t) {
      mutate(api('POST', '/api/tickets/' + t.id + '/restore', {}).then(function (nt) {
        toast(KEY_PREFIX + nt.id + ' ist wieder auf dem Board.');
        return nt;
      }));
    }
    else if (a === 'delTicket' && t) { state.delTicket = t.id; renderDrawer(); }
    else if (a === 'cancelDelTicket') { state.delTicket = null; renderDrawer(); }
    else if (a === 'confirmDelTicket' && t && state.delTicket === t.id) {
      el.disabled = true;
      api('DELETE', '/api/tickets/' + t.id).then(function () {
        state.tickets = state.tickets.filter(function (x) { return x.id !== t.id; });
        state.selId = null; state.delTicket = null; state.editTicket = null;
        renderMain(); renderDrawer();
        toast(KEY_PREFIX + t.id + ' wurde gelöscht.');
      }).catch(function (err) { toastError(err); el.disabled = false; });
    }
    else if (a === 'new') { state.draft = blank(); state.showNew = true; renderModal(); }
    else if (a === 'closeNew') { state.showNew = false; renderModal(); }
    else if (a === 'setStatus' && t) { mutate(api('PATCH', '/api/tickets/' + t.id, { status: v })); }
    else if (a === 'setAssignee' && t) { mutate(api('PATCH', '/api/tickets/' + t.id, { assignee: v })); }
    else if (a === 'setPrio' && t) { mutate(api('PATCH', '/api/tickets/' + t.id, { prio: v })); }
    else if (a === 'setType' && t) { mutate(api('PATCH', '/api/tickets/' + t.id, { type: v })); }
    else if (a === 'dType') { state.draft.type = v; renderModal(); }
    else if (a === 'dPrio') { state.draft.prio = v; renderModal(); }
    else if (a === 'dAssignee') { state.draft.assignee = v; renderModal(); }
    else if (a === 'addComment' && t) {
      var text = state.commentDraft.trim();
      if (!text) return;
      mutate(api('POST', '/api/tickets/' + t.id + '/comments', { text: text }).then(function (nt) {
        state.commentDraft = ''; return nt;
      }));
    }
    else if (a === 'editComment' && t) {
      var c = t.comments.filter(function (x) { return String(x.id) === id; })[0];
      if (c && state.me && c.userId === state.me.id) { state.editId = c.id; state.editDraft = c.text; state.delId = null; renderDrawer(); }
    }
    else if (a === 'editTicket' && t) { state.editTicket = { id: t.id, title: t.title, desc: t.desc || '' }; renderDrawer(); }
    else if (a === 'cancelTicket') { state.editTicket = null; renderDrawer(); }
    else if (a === 'saveTicket' && state.editTicket) {
      var et = state.editTicket;
      if (!et.title.trim()) return;
      mutate(api('PATCH', '/api/tickets/' + et.id, { title: et.title.trim(), desc: et.desc }).then(function (nt) {
        state.editTicket = null; return nt;
      }));
    }
    else if (a === 'saveEdit' && state.editId) {
      var txt = state.editDraft.trim();
      if (!txt) return;
      mutate(api('PATCH', '/api/comments/' + state.editId, { text: txt }).then(function (nt) {
        state.editId = null; return nt;
      }));
    }
    else if (a === 'cancelEdit') { state.editId = null; renderDrawer(); }
    else if (a === 'delComment') { state.delId = Number(id); state.editId = null; renderDrawer(); }
    else if (a === 'cancelDel') { state.delId = null; renderDrawer(); }
    else if (a === 'confirmDel') {
      mutate(api('DELETE', '/api/comments/' + id).then(function (nt) {
        state.delId = null; state.editId = null; return nt;
      }));
    }
    else if (a === 'create') {
      var d = state.draft;
      if (!d.title.trim()) return;
      el.disabled = true;
      api('POST', '/api/tickets', {
        title: d.title.trim(), desc: d.desc, type: d.type, prio: d.prio, assignee: d.assignee,
        shots: d.shots.map(function (s) { return { name: s.name, dataUrl: s.src }; })
      }).then(function (nt) {
        upsert(nt);
        state.showNew = false; state.selId = nt.id; state.commentDraft = '';
        renderMain(); renderModal(); renderDrawer();
      }).catch(function (err) { toastError(err); el.disabled = false; });
    }
    else if (a === 'zoom') { var s = findShot(id); if (s) { state.zoom = s.src; renderZoom(); } }
    else if (a === 'closeZoom') { state.zoom = null; renderZoom(); }
    else if (a === 'rmShot' && t) { mutate(api('DELETE', '/api/shots/' + id)); }
    else if (a === 'rmDShot') { state.draft.shots = state.draft.shots.filter(function (x) { return x.id !== id; }); renderModal(); }
  });

  document.addEventListener('input', function (e) {
    var id = e.target.id;
    if (id === 'search') { state.search = e.target.value; renderMain(); }
    else if (id === 'nt-title') {
      state.draft.title = e.target.value;
      var btn = document.querySelector('[data-action="create"]');
      if (btn) btn.disabled = !state.draft.title.trim();
    }
    else if (id === 'nt-desc') { state.draft.desc = e.target.value; }
    else if (id === 'cm-input') { state.commentDraft = e.target.value; }
    else if (id === 'cm-edit') { state.editDraft = e.target.value; }
    else if (id === 'et-title' && state.editTicket) {
      state.editTicket.title = e.target.value;
      var sb = document.querySelector('[data-action="saveTicket"]');
      if (sb) sb.disabled = !state.editTicket.title.trim();
    }
    else if (id === 'et-desc' && state.editTicket) { state.editTicket.desc = e.target.value; }
    else if (id === 'inv-email' && state.team) {
      state.team.email = e.target.value;
      var ib = document.querySelector('[data-action="invite"]');
      if (ib) ib.disabled = !state.team.email.trim() || state.team.busy;
    }
  });

  document.addEventListener('change', function (e) {
    var files = Array.prototype.slice.call(e.target.files || []);
    if (e.target.id === 'shot-input') { e.target.value = ''; if (state.selId) uploadShots(state.selId, files); }
    else if (e.target.id === 'nt-shots') { e.target.value = ''; addShotsToDraft(files); }
  });

  document.addEventListener('paste', function (e) {
    var files = pasted(e);
    if (!files.length) return;
    if (e.target.id === 'cm-input' && state.selId) { e.preventDefault(); uploadShots(state.selId, files); }
    else if (e.target.id === 'nt-desc') { e.preventDefault(); addShotsToDraft(files); }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (state.zoom) { state.zoom = null; renderZoom(); }
    else if (state.team) { state.team = null; renderTeam(); }
    else if (state.showNew) { state.showNew = false; renderModal(); }
    else if (state.selId && (state.editId || state.delId || state.editTicket || state.delTicket)) { state.editId = null; state.delId = null; state.editTicket = null; state.delTicket = null; renderDrawer(); }
    else if (state.selId) { state.selId = null; renderDrawer(); }
  });

  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });

  function bindForm(formId, errorId, work) {
    $(formId).addEventListener('submit', function (e) {
      e.preventDefault();
      var err = $(errorId), btn = $(formId).querySelector('button[type=submit]');
      err.hidden = true;
      btn.disabled = true;
      Promise.resolve().then(work).catch(function (error) {
        err.textContent = error.message; err.hidden = false;
      }).then(function () { btn.disabled = false; });
    });
  }

  bindForm('login-form', 'login-error', function () {
    return api('POST', '/api/login', { login: $('login-name').value, password: $('login-pw').value })
      .then(function (r) { state.me = r.user; $('login-pw').value = ''; return loadAll(); })
      .then(showApp);
  });

  bindForm('forgot-form', 'forgot-error', function () {
    return api('POST', '/api/password-reset/request', { email: $('forgot-email').value }).then(function () {
      var m = $('forgot-msg');
      m.textContent = 'Wenn es zu dieser Adresse ein Konto gibt, ist eine Mail mit dem Link unterwegs. Schau auch im Spam-Ordner nach.';
      m.hidden = false;
    });
  });

  /** Einmal-Link aus der Adresszeile (#einladung=… oder #passwort-zuruecksetzen=…). */
  var linkToken = null;
  function takeLinkFromAddress() {
    var tm = /^#ticket=(\d+)$/.exec(location.hash || '');
    if (tm) {
      history.replaceState(null, '', location.pathname + location.search);
      pendingTicket = Number(tm[1]);
      return null;
    }
    var m = /^#(einladung|passwort-zuruecksetzen)=([\w-]+)$/.exec(location.hash || '');
    if (!m) return null;
    // Den Token sofort aus der Adresszeile entfernen (Verlauf, Lesezeichen, Bildschirmfotos).
    history.replaceState(null, '', location.pathname + location.search);
    return { kind: m[1], token: m[2] };
  }
  function samePasswords(a, b) {
    if (a !== b) throw new Error('Die beiden Passwörter stimmen nicht überein.');
  }

  bindForm('register-form', 'reg-error', function () {
    samePasswords($('reg-pw').value, $('reg-pw2').value);
    return api('POST', '/api/register', { token: linkToken, name: $('reg-name').value, password: $('reg-pw').value })
      .then(function (r) { state.me = r.user; linkToken = null; $('reg-pw').value = ''; $('reg-pw2').value = ''; return loadAll(); })
      .then(showApp);
  });

  bindForm('reset-form', 'reset-error', function () {
    samePasswords($('reset-pw').value, $('reset-pw2').value);
    return api('POST', '/api/password-reset/confirm', { token: linkToken, password: $('reset-pw').value }).then(function () {
      linkToken = null; $('reset-pw').value = ''; $('reset-pw2').value = '';
      showLogin();
      toast('Passwort gespeichert. Du kannst dich jetzt anmelden.');
    });
  });

  /* ---------- Start ---------- */
  document.title = 'Ticketboard · ' + PROJECT_NAME;
  $('app-title').textContent = PROJECT_NAME;
  $('login-title').textContent = PROJECT_NAME;

  // Wird ein Link in einen schon offenen Tab derselben Seite eingefügt, lädt die Seite neu und löst ihn ein.
  window.addEventListener('hashchange', function () {
    if (/^#(einladung|passwort-zuruecksetzen)=/.test(location.hash)) { location.reload(); return; }
    var tm = /^#ticket=(\d+)$/.exec(location.hash);
    if (tm) {
      history.replaceState(null, '', location.pathname + location.search);
      pendingTicket = Number(tm[1]);
      if (state.me) loadAll().then(function () { showApp(); });
    }
  });

  applyPublicConfig();
  var link = takeLinkFromAddress();
  if (link && link.kind === 'einladung') {
    api('POST', '/api/invitations/check', { token: link.token }).then(function (r) {
      linkToken = link.token;
      $('reg-email').textContent = r.email;
      showPanel('register', 'reg-name');
    }).catch(function (err) { showLogin(); toast(err.message); });
  } else if (link) {
    linkToken = link.token;
    showPanel('reset', 'reset-pw');
  } else {
    api('GET', '/api/me')
      .then(function (r) { state.me = r.user; return loadAll(); })
      .then(showApp)
      .catch(function () { showLogin(); });
  }
})();