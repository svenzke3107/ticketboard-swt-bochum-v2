#!/bin/sh
# Sichert Datenbank und Screenshots nach ./data/backups und behält die letzten 14 Sicherungen.
# Läuft bei laufendem Container und liefert eine konsistente Kopie.
# Tipp: Täglich per Aufgabenplaner des NAS oder per Cron starten.
set -eu
cd "$(dirname "$0")/.."
docker compose exec -T app node src/cli.js backup /data/backups --keep 14
echo "Wichtig: Kopiere ./data/backups zusätzlich an einen zweiten Ort (externe Festplatte oder anderer Anbieter)."
