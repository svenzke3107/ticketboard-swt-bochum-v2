# Betrieb

Kurzanleitung für die Person, die das Ticketboard am Laufen hält.

## Regelmäßig

| Aufgabe | Wie oft | Wie |
|---|---|---|
| Sicherung erstellen | täglich (automatisch) | `./scripts/backup.sh`, z. B. per Aufgabenplaner des NAS oder Cron |
| Sicherung an zweiten Ort kopieren | täglich oder wöchentlich | Ordner `data/backups/` auf externe Platte oder zu anderem Anbieter |
| Wiederherstellung testen | mindestens einmal, danach halbjährlich | siehe unten, am besten auf einem anderen Rechner |
| Update einspielen | monatlich | siehe README, vorher Sicherung |
| Läuft der Container? | bei Auffälligkeiten | `docker compose ps` (Status „healthy“) und `docker compose logs --tail 50` |

Beispiel für einen täglichen Cron-Eintrag um 2:30 Uhr:

```
30 2 * * * cd /pfad/zu/ticketboard && ./scripts/backup.sh >> data/backup.log 2>&1
```

## Wiederherstellen

Angenommen, die Sicherung heißt `data/backups/ticketboard-20261125-023000`:

```bash
docker compose down
mv data data.alt                       # alten Stand zur Sicherheit behalten
mkdir -p data/uploads
cp data.alt/backups/ticketboard-20261125-023000/ticketboard.db data/
cp -r data.alt/backups/ticketboard-20261125-023000/uploads/. data/uploads/
chown -R <APP_UID>:<APP_GID> data      # Werte aus der .env
docker compose up -d
```

Auf einem neuen Rechner entfällt `data.alt`: Repository klonen, `.env` anlegen, Sicherung nach `data/` kopieren, starten. Danach anmelden und prüfen, ob Tickets und Screenshots da sind.

## Zugang von zu Hause

Alle arbeiten von zu Hause, deshalb muss das NAS von außen erreichbar sein, aber nicht öffentlich.

- **Empfohlen: VPN.** Ein VPN-Dienst auf dem NAS oder auf dem Router (z. B. WireGuard) oder ein Dienst wie Tailscale. Das Ticketboard bleibt im internen Netz, die Seite wird über die interne Adresse aufgerufen.
- **Nicht empfohlen:** den Port 3000 im Router ins Internet weiterleiten. Auf demselben NAS liegen die Firmenbackups.
- **Mit HTTPS:** Wer einen Reverse Proxy (z. B. Caddy oder der des NAS) mit Zertifikat vorschaltet, setzt in der `.env` `COOKIE_SECURE=true` und startet neu (`docker compose up -d`).

## Wenn etwas nicht klappt

| Problem | Ursache und Lösung |
|---|---|
| „EACCES: permission denied“ oder „unable to open database file“ beim Start | Der Container darf `data/` nicht beschreiben. `APP_UID` und `APP_GID` in der `.env` auf den Besitzer des Ordners setzen oder `chown -R` auf `data/`, dann `docker compose up -d`. |
| Anmeldung nicht möglich | `./scripts/user.sh list-users` prüfen. Passwort neu setzen mit `./scripts/user.sh set-password "Name"`. Nach zu vielen Fehlversuchen 15 Minuten warten oder den Container neu starten. |
| Nach Anmeldung sofort wieder abgemeldet | `COOKIE_SECURE=true` ist gesetzt, die Seite wird aber ohne HTTPS aufgerufen. Wert auf `false` setzen oder HTTPS einrichten. |
| Screenshot lässt sich nicht hochladen | Erlaubt sind JPEG, PNG und WebP bis 6 MB, höchstens 20 pro Ticket. |
| Seite zeigt alten Stand | Seite neu laden (Strg+F5). Sie aktualisiert sich sonst alle 20 Sekunden. |

## Konten und Rechte

- Genau ein Konto mit Rolle `owner` ist üblich (der Inhaber), alle anderen `dev`. Neue Personen lädt der Inhaber über **Team** ein (siehe README). Mindestens ein aktiver Inhaber bleibt immer bestehen.
- E-Mail-Adressen sind personenbezogene Daten. Sie liegen in der Datenbank und damit in jedem Backup; ein Team-Mitglied, das ausscheidet, wird gesperrt (Name und Kommentare bleiben).
- **Einladung:** Der Link aus dem Team-Dialog wird selbst weitergegeben (Standard). Mail-Einladungen gibt es nur mit `ACCOUNT_MAILS=true` und eingerichtetem SMTP.
- **Passwort vergessen:** Standard ist `./scripts/user.sh set-password "Name"`. Der Link auf der Anmeldeseite erscheint nur mit `ACCOUNT_MAILS=true`, `BASE_URL` und SMTP.
- **Mail bei Abnahme / Ready kommt nicht an:** Hat der Empfänger eine E-Mail-Adresse im Konto (`list-users`)? Spam-Ordner prüfen, `docker compose logs app` ansehen (SMTP-Fehler stehen dort). Die Mail geht erst 60 Sekunden nach dem Verschieben raus.
- Die Rolle lässt sich nachträglich nicht über die Oberfläche ändern. Ein Konto mit falscher Rolle sperren (`deactivate-user`) und ein neues anlegen. Kommentare des gesperrten Kontos bleiben mit dem alten Namen erhalten.
- Ein gesperrter Name bleibt belegt. Beim Neuanlegen deshalb einen anderen Namen wählen (z. B. „Dev 1 neu“).
