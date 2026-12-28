#!/usr/bin/env bash
# Generic, self-hosted Docmost backup (Docker Compose). Run on the Docker host.
# Produces a consistent, verifiable, self-contained backup of Docmost ONLY.
#
# Configure via environment variables (all have placeholder defaults that the
# script validates and refuses to run with if they do not exist):
#   COMPOSE_DIR   directory containing the Docmost docker-compose.yml
#   DATA_DIR      Docmost file-storage directory
#   BACKUP_ROOT   where backups are written
#   DOCMOST_CTR   Docmost app container name    (default: docmost)
#   DB_CTR        PostgreSQL container name      (default: db)
#   EXCLUDE_DIR   optional path to exclude from the file-storage tar (e.g. a
#                 co-located, unrelated app's data). Leave empty to exclude nothing.
#   QUIESCE=0     skip the brief app-container stop (zero downtime, slightly
#                 less consistent). Default 1 = stop docmost, dump, start.
#
# What it captures: PostgreSQL via pg_dump (custom format), the file storage,
# the compose config incl. APP_SECRET, the running image tag + digest, and
# SHA-256 checksums. It then verifies readability (gzip -t, tar -t, pg_restore -l).
#
# NOTHING here modifies Docmost data. Review and set the variables before running.
set -euo pipefail

COMPOSE_DIR="${COMPOSE_DIR:-/path/to/docmost/compose}"
COMPOSE_FILE="${COMPOSE_FILE:-$COMPOSE_DIR/docker-compose.yml}"
DATA_DIR="${DATA_DIR:-/path/to/docmost/data}"
BACKUP_ROOT="${BACKUP_ROOT:-/path/to/backups}"
EXCLUDE_DIR="${EXCLUDE_DIR:-}"          # optional dir to exclude from the file tar
DOCMOST_CTR="${DOCMOST_CTR:-docmost}"
DB_CTR="${DB_CTR:-db}"
QUIESCE="${QUIESCE:-1}"

ts="$(date +%Y%m%dT%H%M%SZ)"
dest="$BACKUP_ROOT/docmost/$ts"
mkdir -p "$dest"
chmod 700 "$BACKUP_ROOT/docmost" "$dest"
echo "[backup] destination: $dest"

# --- 0. Verify actual configuration BEFORE backing up ---
echo "[backup] verifying configuration..."
test -f "$COMPOSE_FILE" || { echo "compose file not found: $COMPOSE_FILE"; exit 1; }
test -d "$DATA_DIR"     || { echo "data dir not found: $DATA_DIR"; exit 1; }
docker inspect "$DB_CTR" >/dev/null       || { echo "db container $DB_CTR not running"; exit 1; }
docker inspect "$DOCMOST_CTR" >/dev/null  || { echo "docmost container $DOCMOST_CTR not running"; exit 1; }
[ -n "$EXCLUDE_DIR" ] && [ "$DATA_DIR" = "$EXCLUDE_DIR" ] && { echo "refusing: DATA_DIR equals EXCLUDE_DIR"; exit 1; }

# Record image tag + digest (verified source of what is running)
docker inspect --format '{{.Config.Image}}' "$DOCMOST_CTR" > "$dest/docmost-image.txt"
docker inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' \
  "$(docker inspect --format '{{.Image}}' "$DOCMOST_CTR")" >> "$dest/docmost-image.txt" || true
echo "[backup] image: $(cat "$dest/docmost-image.txt" | tr '\n' ' ')"

# --- 1. Quiesce app (keep db/redis up) for a consistent snapshot ---
if [ "$QUIESCE" = "1" ]; then
  echo "[backup] stopping $DOCMOST_CTR for a consistent snapshot..."
  docker compose -f "$COMPOSE_FILE" stop docmost
  trap 'echo "[backup] restarting docmost..."; docker compose -f "'"$COMPOSE_FILE"'" start docmost' EXIT
fi

# --- 2. PostgreSQL dump (custom format; credentials read from the container) ---
echo "[backup] pg_dump..."
docker exec "$DB_CTR" sh -c \
  'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$dest/docmost-db.dump"

# --- 3. File storage (optional EXCLUDE_DIR left out) ---
echo "[backup] archiving file storage..."
tar ${EXCLUDE_DIR:+--exclude="$EXCLUDE_DIR"} -czf "$dest/docmost-data.tgz" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")"

# --- 4. Compose config incl. APP_SECRET (restricted perms) ---
echo "[backup] copying compose config..."
cp "$COMPOSE_FILE" "$dest/docker-compose.yml"
[ -f "$COMPOSE_DIR/.env" ] && cp "$COMPOSE_DIR/.env" "$dest/compose.env" || true
chmod 600 "$dest/docker-compose.yml" "$dest/compose.env" 2>/dev/null || true

# --- 5. Checksums (only over files that actually exist) ---
echo "[backup] checksums..."
( cd "$dest" && sha256sum $(ls docmost-db.dump docmost-data.tgz docker-compose.yml compose.env docmost-image.txt 2>/dev/null) > SHA256SUMS )
chmod 600 "$dest"/*

# --- 6. Verify readability / restorability (no data changes) ---
echo "[backup] verifying artifacts..."
gzip -t "$dest/docmost-data.tgz"                         && echo "  data.tgz: gzip OK"
tar tzf "$dest/docmost-data.tgz" >/dev/null             && echo "  data.tgz: tar OK"
docker exec -i "$DB_CTR" pg_restore -l < "$dest/docmost-db.dump" >/dev/null \
  && echo "  db.dump: pg_restore -l OK (restorable custom-format dump)"
( cd "$dest" && sha256sum -c SHA256SUMS >/dev/null )    && echo "  checksums: OK"

echo "[backup] DONE -> $dest"
echo "[backup] size: $(du -sh "$dest" | cut -f1)"
echo
echo "RESTORE (to a fresh/empty Docmost of the SAME image version):"
echo "  1) docker compose -f $COMPOSE_FILE up -d db redis"
echo "  2) cat $dest/docmost-db.dump | docker exec -i $DB_CTR sh -c \\"
echo "        'pg_restore -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" --clean --if-exists'"
echo "  3) tar xzf $dest/docmost-data.tgz -C $(dirname "$DATA_DIR")"
echo "  4) restore APP_SECRET from $dest/compose.env, then: docker compose -f $COMPOSE_FILE up -d"
echo
echo "OFF-SITE: copy $dest to external storage, e.g.:"
echo "  rsync -a --chmod=600 $dest <offsite-host>:/secure/docmost-backups/$ts/"
