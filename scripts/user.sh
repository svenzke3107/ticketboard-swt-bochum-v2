#!/bin/sh
# Konten verwalten, solange der Container läuft. Beispiele:
#   ./scripts/user.sh add-user "Inhaber" owner
#   ./scripts/user.sh add-user "Dev 1" dev
#   ./scripts/user.sh list-users
#   ./scripts/user.sh set-password "Dev 1"
set -eu
cd "$(dirname "$0")/.."
exec docker compose exec app node src/cli.js "$@"
