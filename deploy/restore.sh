#!/usr/bin/env bash
# Restore a production backup into the scorpio_data Docker volume.
#
#   ./restore.sh /path/to/final-backup.sqlite [/path/to/uploads.tgz]
#
# Run on the server, from this folder, BEFORE the first `docker compose up`.
# Safe to re-run: it refuses to overwrite a database that already has data
# unless you pass FORCE=1.
set -euo pipefail

DB_SRC="${1:?usage: restore.sh <final-backup.sqlite> [uploads.tgz]}"
UPLOADS_SRC="${2:-}"
VOLUME="${COMPOSE_PROJECT_NAME:-deploy}_scorpio_data"

[ -f "$DB_SRC" ] || { echo "Database backup not found: $DB_SRC" >&2; exit 1; }

# 1. Check the file really is a healthy SQLite database before touching anything.
docker run --rm -v "$(cd "$(dirname "$DB_SRC")" && pwd)":/in:ro node:20-slim node -e "
  console.log('header:', require('fs').readFileSync('/in/$(basename "$DB_SRC")').subarray(0,15).toString());
" | grep -q "SQLite format 3" || { echo "That file is not a SQLite database." >&2; exit 1; }

docker volume create "$VOLUME" >/dev/null

# 2. Refuse to clobber an existing live database.
if docker run --rm -v "$VOLUME":/data alpine sh -c '[ -s /data/db/zimselar.db ]' && [ "${FORCE:-0}" != "1" ]; then
  echo "The volume already contains a database. Re-run with FORCE=1 to overwrite it." >&2
  exit 1
fi

# 3. Copy the database in (removing any stale WAL so it cannot be replayed onto it).
docker run --rm -v "$VOLUME":/data -v "$(cd "$(dirname "$DB_SRC")" && pwd)":/in:ro alpine sh -c "
  mkdir -p /data/db &&
  rm -f /data/db/zimselar.db-wal /data/db/zimselar.db-shm &&
  cp /in/$(basename "$DB_SRC") /data/db/zimselar.db &&
  ls -la /data/db"

# 4. Legacy uploaded files (the archive contains a top-level uploads/ folder).
if [ -n "$UPLOADS_SRC" ]; then
  [ -f "$UPLOADS_SRC" ] || { echo "Uploads archive not found: $UPLOADS_SRC" >&2; exit 1; }
  docker run --rm -v "$VOLUME":/data -v "$(cd "$(dirname "$UPLOADS_SRC")" && pwd)":/in:ro alpine \
    sh -c "tar xzf /in/$(basename "$UPLOADS_SRC") -C /data && ls /data/uploads | head -5"
fi

echo "Restore complete. Now run: docker compose up -d --build"
