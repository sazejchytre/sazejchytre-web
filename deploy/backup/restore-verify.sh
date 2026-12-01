#!/usr/bin/env bash
# sazejchytre.cz — prove that a backup restores. Owner's machine, not the VPS.
#
#   restore-verify.sh <backup.dump.age> <age-identity-file> <manifest.json> [backup-image]
#
# The manifest is required: backup.sh writes it only after the dump, the
# encryption and the upload all succeeded, so an object without one is an
# interrupted run and is not a backup.
#
# Creates its OWN throwaway PostgreSQL container on an internal Docker network
# (no published port, no internet), decrypts the archive inside a second
# container's tmpfs, restores it, runs structural checks and removes
# everything. It takes no database URL as input, so it cannot be pointed at a
# real database.
#
# This proves the archive is complete and restorable. It is NOT the D-025
# recovery procedure and does not replace the pre-launch restore drill into a
# new Neon branch (deploy/README.md, "Restore drill").

set -Eeuo pipefail
umask 077

ARCHIVE="${1:-}"
IDENTITY="${2:-}"
MANIFEST="${3:-}"
IMAGE="${4:-${BACKUP_IMAGE:-sazejchytre-backup:local}}"
PG_IMAGE="${RESTORE_PG_IMAGE:-postgres:17-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9}"

[[ -f "$ARCHIVE" && -f "$IDENTITY" && -f "$MANIFEST" ]] || {
  echo "usage: $0 <backup.dump.age> <age-identity-file> <manifest.json> [backup-image]" >&2
  exit 2
}


{
  expected="$(sed -n 's/.*"sha256":"\([0-9a-f]*\)".*/\1/p' "$MANIFEST")"
  actual="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
  [[ -n "$expected" && "$expected" == "$actual" ]] || {
    echo "checksum mismatch: manifest $expected, file $actual" >&2
    exit 1
  }
  echo "checksum matches manifest: $actual"
}

id="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
NET="sc-restore-net-$id"
DB="sc-restore-db-$id"
PASSWORD="$(od -An -N18 -tx1 /dev/urandom | tr -d ' \n')"

STAGE=""
cleanup() {
  [[ -n "$STAGE" ]] && rm -rf "$STAGE"
  docker rm -f "$DB" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Archive and key travel to the container on stdin, as a tar stream into its
# tmpfs: no bind mount, so no file-ownership or mode mismatch between the
# owner's files and the container's unprivileged user.
STAGE="$(mktemp -d)"
cp "$ARCHIVE" "$STAGE/backup.dump.age"
cp "$IDENTITY" "$STAGE/identity.txt"

started=$SECONDS
docker network create --internal "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" \
  -e POSTGRES_USER=sc_restore -e POSTGRES_PASSWORD="$PASSWORD" -e POSTGRES_DB=sc_restore_verify \
  --memory 1g --tmpfs /var/lib/postgresql/data:rw,size=2g \
  "$PG_IMAGE" >/dev/null

for _ in $(seq 1 60); do
  docker exec "$DB" pg_isready -U sc_restore -d sc_restore_verify >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$DB" pg_isready -U sc_restore -d sc_restore_verify >/dev/null

docker exec "$DB" psql -U sc_restore -d sc_restore_verify -XAtqc 'select 1' >/dev/null

tar -C "$STAGE" -cf - backup.dump.age identity.txt |
  MSYS_NO_PATHCONV=1 docker run --rm -i --network "$NET" \
    -e RESTORE_DATABASE_URL="postgresql://sc_restore:${PASSWORD}@${DB}:5432/sc_restore_verify" \
    --tmpfs /work:rw,size=2g,uid=65534,gid=65534 \
    --read-only --tmpfs /tmp:rw,size=16m \
    --cap-drop ALL --security-opt no-new-privileges:true \
    "$IMAGE" restore-check -

echo "restore verified in $((SECONDS - started)) s (archive: $(basename "$ARCHIVE"))"
