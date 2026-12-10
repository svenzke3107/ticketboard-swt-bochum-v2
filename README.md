# Ticketboard

Ein kleines Ticketsystem für ein Entwicklerteam: Board mit sechs Spalten, Login, Kommentare, Screenshots und eine Abnahme-Regel. Es läuft als einzelner Container und braucht keine Fremdpakete.

## Funktionen

- **Board und Liste** mit Suche und Filter nach Zuständigem
- **Status:** Backlog → In Arbeit → Im Test → Abnahme → Ready for Deployment → Erledigt
- **Tickets** mit Titel, Beschreibung, Typ (Feature, Bug, Anforderung), Priorität und Zuständigem; Titel und Beschreibung lassen sich in der Detailansicht über „Bearbeiten“ nachträglich ändern
- **Kommentare:** jeder kann kommentieren, bearbeiten und löschen darf nur der Verfasser
- **Archiv:** Tickets lassen sich archivieren; sie verschwinden vom Board, bleiben unter **Archiv** lesbar und lassen sich wiederherstellen
- **Löschen:** der Inhaber kann Tickets nach einer Rückfrage endgültig löschen, samt Kommentaren und Screenshots
- **Screenshots:** per Dateiauswahl oder Strg+V, werden im Browser auf max. 1600 px verkleinert
- **Login** mit E-Mail und Passwort, Konten nur per Einladung des Inhabers (Link wird selbst weitergegeben)
- **Mail bei Abnahme und Ready for Deployment** (optional, sobald SMTP eingerichtet ist)
- Mehrere Personen sehen denselben Stand, die Seite aktualisiert sich alle 20 Sekunden

### Abnahme-Regel

| Wechsel | Wer darf das? |
|---|---|
| nach **Ready for Deployment** | nur der Inhaber (Rolle `owner`), nach seinem Test |
| nach **Erledigt** | der Inhaber jederzeit, Entwickler (`dev`) erst ab „Ready for Deployment“ |
| alle anderen | jeder angemeldete Nutzer |

Der Server erzwingt die Regel. Die Oberfläche sperrt die nicht erlaubten Status zusätzlich.

### Archiv und Löschen

| Aktion | Wer darf das? |
|---|---|
| **Archivieren** | der Inhaber jederzeit, Entwickler nur Tickets in „Erledigt“ |
| **Wiederherstellen** | jeder angemeldete Nutzer |
| **Endgültig löschen** | nur der Inhaber, nach einer Rückfrage |

Archivierte Tickets sind schreibgeschützt: Status, Felder, Kommentare und Screenshots lassen sich erst nach dem Wiederherstellen ändern. Beim Löschen entfernt der Server auch Kommentare und Screenshot-Dateien; das lässt sich nur aus einer Datensicherung zurückholen. Regeln im Code: `checkArchive` und `checkDelete` in `backend/src/tickets.js`.

## Aufbau

```
ticketboard/
├── Dockerfile
├── docker-compose.yml        startet den Container, Daten liegen in ./data
├── .env.example              Vorlage für Einstellungen
├── frontend/                 Oberfläche (index.html, app.css, app.js)
├── backend/
│   ├── src/
│   │   ├── server.js         Server und Routen
│   │   ├── auth.js           Login, Sitzungen, Konten
│   │   ├── accounts.js       Einladungen, Registrierung, Passwort-Reset, Kontenverwaltung
│   │   ├── mailer.js         SMTP-Versand ohne Fremdpaket
│   │   ├── notify.js         Mails bei Abnahme und Ready for Deployment
│   │   ├── tickets.js        Tickets, Kommentare, Screenshots, Rechte
│   │   ├── db.js             SQLite-Datenbank
│   │   ├── http-util.js      kleine HTTP-Helfer
│   │   └── cli.js            Konten anlegen, Datensicherung
│   └── test/api.test.js      automatische Tests
├── scripts/                  user.sh und backup.sh
├── docs/betrieb.md           Betrieb: Backup, Wiederherstellung, Updates
└── data/                     entsteht beim Start, NICHT im Repository
```

Die Daten liegen in `data/`: die Datenbank `ticketboard.db` und die Screenshots in `data/uploads/`. Genau dieser Ordner muss ins Backup.

## Starten mit Docker (auch auf dem NAS)

Voraussetzung: Docker und Docker Compose.

```bash
cp .env.example .env          # bei Bedarf anpassen (siehe unten)
mkdir -p data
docker compose up -d --build
```

Danach ist die Seite unter `http://<Adresse-des-Rechners>:3000` erreichbar. Beim ersten Start gibt es noch kein Konto.

**Rechte auf `data/`:** Der Container läuft unter `APP_UID:APP_GID` (Standard 1000:1000) und muss `data/` beschreiben dürfen. Auf dem NAS trägst du in der `.env` die Kennung eines Benutzers ein, dem der Ordner gehört (`id -u` und `id -g` zeigen sie). Kommt beim Start „EACCES: permission denied“ oder „unable to open database file“, liegt es meist daran.

## Konten und Anmeldung

Die Anmeldung läuft mit **E-Mail-Adresse und Passwort**. Es gibt keine offene Registrierung: neue Konten entstehen nur durch eine **Einladung des Inhabers**.

**1. Erstes Konto (Inhaber)** legt der Administrator einmalig von Hand an:

```bash
./scripts/user.sh add-user "Chef" owner --email chef@firma.de
```

**2. Weitere Personen** lädt der Inhaber in der Oberfläche ein: Button **Team** → E-Mail-Adresse und Rolle → *Einladung senden*. Die Oberfläche zeigt einen Link an, den der Inhaber selbst weitergibt (Messenger, Mail). Die Person öffnet ihn, wählt Namen und Passwort und ist danach angemeldet. Der Link gilt 7 Tage und nur einmal. Standardmäßig verschickt das Board dazu **keine** Mail (siehe `ACCOUNT_MAILS` unten). Im Team-Dialog lassen sich auch offene Einladungen zurückziehen und Konten sperren oder freigeben.

**3. Passwort vergessen:** Standardmäßig setzt der Administrator das Passwort von Hand: `./scripts/user.sh set-password "Name"`. Der Link „Passwort vergessen?“ erscheint auf der Anmeldeseite nur, wenn `ACCOUNT_MAILS=true`, `BASE_URL` und der Mailversand eingerichtet sind. Der Link kommt dann per Mail, gilt eine Stunde und nur einmal; danach sind alle alten Anmeldungen des Kontos beendet.

Weitere Kommandos für den Administrator:

```bash
./scripts/user.sh list-users
./scripts/user.sh invite dev1@firma.de dev          # Einladungslink ohne Oberfläche erzeugen
./scripts/user.sh set-email "Dev 1" dev1@firma.de   # E-Mail für ein älteres Konto nachtragen
./scripts/user.sh set-password "Dev 1"
./scripts/user.sh deactivate-user "Dev 1"           # sperren, Kommentare bleiben erhalten
```

Ältere Konten ohne E-Mail-Adresse melden sich weiter mit ihrem Namen an. Der Name erscheint als Zuständiger und Verfasser und darf kein `@` enthalten.

### Mails bei Abnahme und Ready for Deployment

Sobald der Mailversand eingerichtet ist (unten), verschickt das Board genau diese Mails:

| Ticket wird verschoben nach | Mail geht an |
|---|---|
| **Abnahme** | alle aktiven Inhaber (außer der Person, die verschoben hat) |
| **Ready for Deployment** | Zuständiger und Ersteller des Tickets (außer der Person, die verschoben hat); bleibt niemand übrig, alle aktiven Entwickler |

Andere Statuswechsel, Kommentare und Änderungen lösen keine Mail aus. Konten ohne E-Mail-Adresse werden übersprungen. Die Mail enthält Ticket-Nummer, Titel, wer verschoben hat und (mit `BASE_URL`) einen Link, der das Ticket öffnet.

Die Mail geht erst nach 60 Sekunden raus (`NOTIFY_DELAY_SECONDS`) und nur, wenn das Ticket dann noch im selben Status steht. Wer versehentlich verschiebt und zurücknimmt, löst also keine Mail aus. Wird der Server in dieser Minute neu gestartet, entfällt die Mail.

### Mailversand einrichten

Ohne diese Einstellungen läuft das Board vollständig, nur ohne Mails. In der `.env` eintragen, was der Mailanbieter der Firma für „SMTP“ nennt (bei IONOS, Strato, Microsoft 365, Google oder iCloud steht es in deren Hilfe; am besten ein eigenes Postfach wie `tickets@firma.de` anlegen):

```
BASE_URL=https://tickets.firma.de   # so erreichen die Personen die Seite; kommt in die Links der Mails
SMTP_HOST=smtp.example.de
SMTP_PORT=587                       # 587 = STARTTLS, 465 = von Anfang an verschlüsselt
SMTP_SECURE=false                   # bei Port 465: true
SMTP_USER=tickets@firma.de
SMTP_PASS=...
MAIL_FROM=Ticketboard <tickets@firma.de>
TICKET_PREFIX=WZ-                   # Präfix der Ticket-Nummern in den Mails (wie in der Oberfläche)
# ACCOUNT_MAILS=true                # zusätzlich Einladungen und "Passwort vergessen" per Mail
```

Nach der Änderung `docker compose up -d`. Zugangsdaten werden nur über eine verschlüsselte Verbindung gesendet. Die Mails kommen am zuverlässigsten an, wenn die Absenderadresse zum Mailkonto gehört. Als `BASE_URL` muss eine Adresse stehen, die die Empfänger erreichen (z. B. die VPN-Adresse des NAS); die Links funktionieren nur dort.

## Lokal entwickeln (ohne Docker)

Voraussetzung: Node.js ab 22.5.

```bash
cd backend
node src/cli.js add-user "Test" owner      # legt data/ im Projektordner an
node src/server.js                          # http://localhost:3000
npm test                                    # 34 automatische Tests
```

Es gibt keine Abhängigkeiten, ein `npm install` ist nicht nötig. Die Datenbank nutzt das in Node eingebaute `node:sqlite`, das in Node 22 noch als experimentell gilt. Deshalb ist im Dockerfile die Version 22 festgelegt. Nach einem Wechsel der Node-Version zuerst die Tests laufen lassen.

Anpassbar im Code:

- Projektname, Ticket-Präfix (`WZ-`), Status, Typen und Prioritäten: oben in `frontend/app.js`
- Status und Typen müssen zusätzlich in `backend/src/tickets.js` stehen
- Regeln für den Statuswechsel: `checkStatusChange` in `backend/src/tickets.js`

## Datensicherung

```bash
./scripts/backup.sh
```

Das legt eine konsistente Kopie von Datenbank und Screenshots in `data/backups/` ab und behält die letzten 14. Das geht bei laufendem Betrieb. **Kopiere `data/backups/` zusätzlich an einen zweiten Ort**, sonst ist bei einem Defekt des NAS beides weg. Wiederherstellung und weitere Hinweise: [docs/betrieb.md](docs/betrieb.md).

## Update

```bash
git pull
docker compose up -d --build
```

Die Daten in `data/` bleiben erhalten. Vorher `./scripts/backup.sh` laufen lassen.

## Sicherheit

- Alle Daten nur nach Login, Passwörter mit scrypt gehasht, Sitzungen 7 Tage gültig
- Nach 8 falschen Anmeldungen für eine Adresse bzw. einen Namen ist sie 15 Minuten gesperrt
- Einladungs- und Reset-Links sind Zufallswerte (32 Byte), in der Datenbank steht nur ihr Hash; sie stehen im `#`-Teil der Adresse und landen so nicht in Server-Logs. „Passwort vergessen“ antwortet für bekannte und unbekannte Adressen gleich und ist begrenzt (3 Mails pro Adresse und Stunde)
- Cookie `HttpOnly` und `SameSite=Strict`, Anfragen mit fremdem Origin werden abgelehnt
- Hochgeladene Dateien werden geprüft (nur JPEG, PNG, WebP, max. 6 MB, 20 pro Ticket) und mit zufälligem Namen gespeichert
- **Nicht ungeschützt ins Internet stellen.** Für den Zugriff von zu Hause ein VPN verwenden (z. B. WireGuard oder Tailscale). Wird die Seite über HTTPS ausgeliefert (Reverse Proxy), in der `.env` `COOKIE_SECURE=true` setzen.
- Die Verbindung zum Server ist ohne HTTPS unverschlüsselt. Im VPN ist das für ein internes Team vertretbar, ohne VPN nicht.

## Bekannte Grenzen

- Mails gibt es nur bei Abnahme und Ready for Deployment (optional Einladung und Passwort-Reset); keine weiteren Benachrichtigungen, kein Verlauf der Statusänderungen, keine Einstellung pro Person
- Der Mailversand ist nur gegen einen Test-Server geprüft, nicht gegen echte Anbieter (IONOS, Microsoft 365 …). Bei Problemen steht der Fehler im Log (`docker compose logs app`); der Einladungslink bleibt trotzdem nutzbar
- Die E-Mail-Adresse eines Kontos lässt sich nur per `set-email` ändern, nicht in der Oberfläche
- Die Sperre nach Fehlversuchen liegt im Arbeitsspeicher und wird beim Neustart zurückgesetzt
- Für ein Team von etwa 3 bis 10 Personen gedacht
