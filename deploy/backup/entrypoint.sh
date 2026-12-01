#!/usr/bin/env bash
# Inside the backup image. Two commands:
#
#   backup         pg_dump (custom format) | age (public key) | rclone rcat
#                  Plaintext never touches a disk: it exists only in the pipe.
#   restore-check  age -d | pg_restore into a DISPOSABLE database, then
#                  structural checks. Run by restore-verify.sh only, on a
#                  machine that holds the private key (never the VPS).
#
# All configuration arrives as environment variables (backup.env on the VPS).
set -Eeuo pipefail
umask 077

die() { echo "sc-backup-tool: $*" >&2; exit 1; }

require() {
  local name
  for name in "$@"; do
    [[ -n "${!name:-}" ]] || die "$name is not set"
  done
}

# rclone remote "backup:" from R2_BACKUP_* unless a remote is already
# configured through RCLONE_CONFIG_BACKUP_* (used by the local smoke test).
configure_remote() {
  if [[ -z "${RCLONE_CONFIG_BACKUP_TYPE:-}" ]]; then
    require R2_BACKUP_ACCOUNT_ID R2_BACKUP_ACCESS_KEY_ID R2_BACKUP_SECRET_ACCESS_KEY
    export RCLONE_CONFIG_BACKUP_TYPE=s3
    export RCLONE_CONFIG_BACKUP_PROVIDER=Cloudflare
    export RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID="$R2_BACKUP_ACCESS_KEY_ID"
    export RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY="$R2_BACKUP_SECRET_ACCESS_KEY"
    export RCLONE_CONFIG_BACKUP_ENDPOINT="https://${R2_BACKUP_ACCOUNT_ID}.r2.cloudflarestorage.com"
    export RCLONE_CONFIG_BACKUP_REGION=auto
    # The token may write objects but need not list or create buckets.
    export RCLONE_CONFIG_BACKUP_NO_CHECK_BUCKET=true
  fi
  export RCLONE_CONFIG=/dev/null
}

cmd_backup() {
  require BACKUP_DATABASE_URL AGE_RECIPIENT R2_BACKUP_BUCKET BACKUP_PREFIX
  [[ "$AGE_RECIPIENT" == age1* ]] || die "AGE_RECIPIENT must be an age public key (age1...)"
  [[ "$BACKUP_PREFIX" =~ ^[a-z0-9-]+$ ]] || die "BACKUP_PREFIX must be [a-z0-9-]+"
  configure_remote

  local started stamp object sha_file size server_version
  started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  object="${BACKUP_PREFIX}/${stamp}.dump.age"
  sha_file="$(mktemp)"

  server_version="$(psql "$BACKUP_DATABASE_URL" -XAtqc 'show server_version' 2>/dev/null || echo unknown)"

  # pipefail: a failing pg_dump fails the whole pipeline, so a truncated
  # archive is never reported as a backup.
  pg_dump --format=custom --compress=6 --no-password "$BACKUP_DATABASE_URL" |
    age --encrypt --recipient "$AGE_RECIPIENT" |
    tee >(sha256sum | awk '{print $1}' >"$sha_file") |
    rclone rcat --s3-upload-cutoff 64M "backup:${R2_BACKUP_BUCKET}/${object}"

  # tee's process substitution may finish just after the pipeline.
  local waited=0
  while [[ ! -s "$sha_file" && $waited -lt 20 ]]; do sleep 0.5; waited=$((waited + 1)); done
  [[ -s "$sha_file" ]] || die "checksum missing"

  size="$(rclone lsjson "backup:${R2_BACKUP_BUCKET}/${object}" | sed -n 's/.*"Size":\([0-9]*\).*/\1/p' | head -n 1)"
  [[ -n "$size" && "$size" -gt 0 ]] || die "uploaded object not found or empty: $object"

  printf '{"object":"%s","sha256":"%s","bytes":%s,"started":"%s","finished":"%s","pg_dump":"%s","server":"%s","encryption":"age","recipient":"%s"}\n' \
    "$object" "$(cat "$sha_file")" "$size" "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    "$(pg_dump --version | awk '{print $3}')" "$server_version" "$AGE_RECIPIENT" |
    tee /dev/stderr |
    rclone rcat "backup:${R2_BACKUP_BUCKET}/${object%.dump.age}.manifest.json"
  echo "backup ok: $object ($size bytes)"
}

cmd_restore_check() {
  local archive="${1:-/in/backup.dump.age}" identity="${2:-/in/identity.txt}"
  require RESTORE_DATABASE_URL
  # `-`: archive and identity arrive as a tar stream on stdin, unpacked into
  # the /work tmpfs (restore-verify.sh does this).
  if [[ "$archive" == - ]]; then
    tar -C /work -xf - backup.dump.age identity.txt
    archive=/work/backup.dump.age
    identity=/work/identity.txt
  fi
  # Only ever the throwaway database restore-verify.sh creates.
  [[ "$RESTORE_DATABASE_URL" =~ ^postgresql://sc_restore:[^@]+@sc-restore-db-[a-z0-9]+:5432/sc_restore_verify$ ]] ||
    die "refusing: RESTORE_DATABASE_URL is not a restore-verify.sh disposable database"
  [[ -r "$archive" && -r "$identity" ]] || die "archive or identity not readable"

  local plain=/work/backup.dump list=/work/restore.list errors=/work/restore.err
  age --decrypt --identity "$identity" --output "$plain" "$archive"
  [[ "$identity" == /work/* ]] && rm -f "$identity" "$archive"
  pg_restore --list "$plain" >/work/full.list
  # pg_cron exists only on Neon; its objects cannot be created here and are
  # not data this check is about.
  grep -v -E 'pg_cron|SCHEMA - cron|cron\.' /work/full.list >"$list" || true

  set +e
  pg_restore --no-owner --no-privileges --use-list="$list" \
    --dbname="$RESTORE_DATABASE_URL" "$plain" 2>"$errors"
  local status=$?
  set -e
  rm -f "$plain"

  # Accept only errors caused by roles that exist on Neon and not here.
  local unexpected
  unexpected="$(grep -E '^pg_restore: error:' "$errors" | grep -v -E 'role "[^"]+" does not exist' || true)"
  if [[ -n "$unexpected" ]]; then
    echo "$unexpected" >&2
    die "pg_restore reported unexpected errors (exit $status)"
  fi
  if [[ -s "$errors" ]]; then
    echo "pg_restore warnings (missing Neon roles only):" >&2
    grep -c 'does not exist' "$errors" >&2 || true
  fi

  psql "$RESTORE_DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
\pset footer off
analyze;
select 'schemas' as check, string_agg(nspname, ',' order by nspname) as value
  from pg_namespace where nspname in ('public', 'auth');
select 'payload migrations' as check, count(*)::text as value from public.payload_migrations;
select 'last migration' as check, max(name) as value from public.payload_migrations;
select 'tables public' as check, count(*)::text as value
  from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE';
select 'tables auth' as check, count(*)::text as value
  from information_schema.tables where table_schema = 'auth' and table_type = 'BASE TABLE';
select 'user triggers' as check, count(*)::text as value
  from pg_trigger where not tgisinternal;
select 'rows: ' || relname as check, n_live_tup::text as value
  from pg_stat_user_tables where schemaname = 'public'
   and relname in ('users', 'tips', 'tip_selections', 'tip_audit_events', 'sporting_events',
                   'customers', 'subscriptions', 'invoices')
 order by relname;
SQL
  psql "$RESTORE_DATABASE_URL" -XAtqc 'select count(*) from public.payload_migrations' |
    awk '{ if ($1 < 1) { print "no migrations recorded: not a usable backup" > "/dev/stderr"; exit 1 } }'
  echo "restore-check ok"
}

case "${1:-help}" in
  backup) shift; cmd_backup "$@" ;;
  restore-check) shift; cmd_restore_check "$@" ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
