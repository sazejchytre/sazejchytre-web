#!/usr/bin/env bash
# sazejchytre.cz — prove that a backup is authentic and restores completely.
# Owner's machine, never the VPS.
#
#   restore-verify.sh --environment <staging|production> \
#     ( --archive <stamp>.dump.age --manifest <stamp>.manifest --signature <stamp>.manifest.sig
#     | --fetch <environment>/<stamp> --reader-env <backup-reader.env> ) \
#     --identity <age identity file> --signers <allowed_signers file> \
#     --tools-image <repo@sha256:…> [--expected-migration-head <name>] [--allow-unsigned]
#
# --fetch downloads the backup with the READER credentials only (Object Read):
# the reader env file must not contain the writer pair, and no container this
# script starts ever receives writer credentials.
#
# Trust anchor: the allowed_signers file the OWNER keeps (the server's backup
# signing PUBLIC key under the principal sazejchytre-backup-<environment>).
# A holder of the bucket token alone cannot produce a manifest that verifies.
# `--allow-unsigned` exists for local tests only and is announced loudly; a
# checksum or age encryption on their own prove nothing about authenticity.
#
# What is verified:
#   - the manifest signature (unless --allow-unsigned) and its environment;
#   - archive size and SHA-256 against the signed manifest;
#   - the restored database against the inventory taken in the backup's own
#     snapshot: migration head and count, every table with its exact row
#     count, every trigger with its enabled state (any difference fails);
#   - required tables (payload, auth, tips), required integrity triggers
#     present AND enabled, optional D-025 tables (RESTORE_REQUIRED_D025_TABLES
#     once SC-023 has landed), the expected migration head if given.
#
# Isolation: its OWN throwaway PostgreSQL on an internal Docker network (no
# published port, no internet), tmpfs only, bounded memory and CPU. Inputs go
# in on stdin; it takes no database URL, so it cannot touch a real database.
#
# Not the D-025 recovery procedure and not the pre-launch restore drill into a
# new Neon branch (deploy/README.md, "Restore drill").

set -Eeuo pipefail
umask 077

ENVIRONMENT="" ARCHIVE="" MANIFEST="" SIGNATURE="" IDENTITY="" SIGNERS="" IMAGE="" HEAD="" UNSIGNED=0
FETCH="" READER_ENV=""
while (($#)); do
  case "$1" in
    --environment) ENVIRONMENT="$2"; shift ;;
    --fetch) FETCH="$2"; shift ;;
    --reader-env) READER_ENV="$2"; shift ;;
    --archive) ARCHIVE="$2"; shift ;;
    --manifest) MANIFEST="$2"; shift ;;
    --signature) SIGNATURE="$2"; shift ;;
    --identity) IDENTITY="$2"; shift ;;
    --signers) SIGNERS="$2"; shift ;;
    --tools-image) IMAGE="$2"; shift ;;
    --expected-migration-head) HEAD="$2"; shift ;;
    --allow-unsigned) UNSIGNED=1 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
  shift
done
PG_IMAGE="${RESTORE_PG_IMAGE:-postgres:17-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9}"

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
refuse() { echo "restore-verify: $*" >&2; exit 2; }
[[ "$ENVIRONMENT" =~ ^(staging|production)$ && -f "$IDENTITY" && -n "$IMAGE" ]] || usage
if [[ -n "$FETCH" ]]; then
  [[ "$FETCH" =~ ^(staging|production)/[0-9]{8}T[0-9]{6}Z$ ]] || refuse "--fetch must be <environment>/<UTC stamp>"
  [[ "${FETCH%%/*}" == "$ENVIRONMENT" ]] || refuse "--fetch names another environment than --environment"
  [[ -f "$READER_ENV" ]] || refuse "--fetch needs --reader-env <file with the reader credentials>"
  # Reader only. The writer pair must not even be present in the file.
  grep -Eq '^[[:space:]]*(export[[:space:]]+)?R2_BACKUP_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)=' "$READER_ENV" &&
    refuse "$READER_ENV contains the writer credentials; use a reader-only file"
  # A test remote only when the caller says so explicitly (deploy/tests).
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?(RCLONE_|SC_BACKUP_TEST_)' "$READER_ENV" && [[ -z "${RESTORE_TEST_VOLUME:-}" ]]; then
    refuse "$READER_ENV contains rclone or test settings"
  fi
else
  [[ -f "$ARCHIVE" && -f "$MANIFEST" ]] || usage
fi
if ((UNSIGNED)); then
  echo "##### WARNING: --allow-unsigned — the manifest is NOT authenticated. Local tests only. #####" >&2
else
  [[ -f "$SIGNERS" ]] || refuse "a signed manifest is required (--signers)"
  [[ -n "$FETCH" || -f "$SIGNATURE" ]] || refuse "a signed manifest is required (--signature, --signers)"
fi

id="$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
NET="sc-restore-net-$id"
DB="sc-restore-db-$id"
PASSWORD="$(od -An -N18 -tx1 /dev/urandom | tr -d ' \n')"
# The disposable database's own password: by NAME (-e VAR), so on no command
# line. It is in that container's configuration; it exists for minutes, on a
# network without any other access, and protects only this restored copy from
# other containers. The restoring container gets it in its input stream.
export POSTGRES_PASSWORD="$PASSWORD"
STAGE="$(mktemp -d)"
cleanup() {
  rm -rf "$STAGE"
  docker rm -f "$DB" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if [[ -n "$FETCH" ]]; then
  vol=()
  [[ -n "${RESTORE_TEST_VOLUME:-}" ]] && vol=(-v "${RESTORE_TEST_VOLUME}:/remote:ro")
  MSYS_NO_PATHCONV=1 docker run --rm --env-file "$READER_ENV" -e BACKUP_REF="$FETCH" "${vol[@]}" \
    --memory 512m --memory-swap 512m --cpus 1.0 --pids-limit 64 \
    --tmpfs /work:rw,size=2g,uid=65534,gid=65534 --read-only --tmpfs /tmp:rw,size=16m \
    --cap-drop ALL --security-opt no-new-privileges:true \
    "$IMAGE" fetch | tar -C "$STAGE" -xf - || refuse "could not fetch $FETCH with the reader credentials"
  [[ -s "$STAGE/backup.dump.age" && -s "$STAGE/backup.manifest" ]] || refuse "fetched backup is incomplete"
  echo "fetched $FETCH with the reader credentials"
else
  cp "$ARCHIVE" "$STAGE/backup.dump.age"
  cp "$MANIFEST" "$STAGE/backup.manifest"
  [[ -f "$SIGNATURE" ]] && cp "$SIGNATURE" "$STAGE/backup.manifest.sig"
fi
cp "$IDENTITY" "$STAGE/identity.txt"
[[ -f "$SIGNERS" ]] && cp "$SIGNERS" "$STAGE/allowed_signers"

(umask 077 && printf 'postgresql://sc_restore:%s@%s:5432/sc_restore_verify' "$PASSWORD" "$DB" >"$STAGE/restore.url")

started=$SECONDS
docker network create --internal "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" \
  -e POSTGRES_USER=sc_restore -e POSTGRES_PASSWORD -e POSTGRES_DB=sc_restore_verify \
  --memory 1g --memory-swap 1g --cpus 1.0 --pids-limit 256 --tmpfs /var/lib/postgresql/data:rw,size=2g \
  "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  docker exec "$DB" pg_isready -U sc_restore -d sc_restore_verify >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$DB" pg_isready -U sc_restore -d sc_restore_verify >/dev/null

(cd "$STAGE" && tar -cf - ./*) |
  MSYS_NO_PATHCONV=1 docker run --rm -i --network "$NET" \
    -e RESTORE_ENVIRONMENT="$ENVIRONMENT" -e EXPECTED_MIGRATION_HEAD="$HEAD" \
    -e RESTORE_ALLOW_UNSIGNED="$UNSIGNED" \
    -e RESTORE_REQUIRED_D025_TABLES="${RESTORE_REQUIRED_D025_TABLES:-}" \
    --memory 512m --memory-swap 512m --cpus 1.0 --pids-limit 64 \
    --tmpfs /work:rw,size=2g,uid=65534,gid=65534 \
    --read-only --tmpfs /tmp:rw,size=16m \
    --cap-drop ALL --security-opt no-new-privileges:true \
    "$IMAGE" restore-check -

echo "restore verified in $((SECONDS - started)) s (backup: ${FETCH:-$(basename "$ARCHIVE")})"
