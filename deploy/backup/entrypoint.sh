#!/usr/bin/env bash
# Inside the tools image (pg_dump/pg_restore/psql, age, rclone, ssh-keygen).
#
#   backup            one snapshot: inventory + pg_dump | age | rclone rcat,
#                     then a manifest (and its signature when a key is given)
#   restore-check -   stdin: tar of archive, identity, manifest, signature,
#                     allowed signers; verify, restore into the DISPOSABLE
#                     database restore-verify.sh created, compare
#   role-check        runtime (and migration) database roles (D-025 section 8)
#   backup-ref-check  is <environment>/<stamp> a signed, recent, complete backup
#   list-incomplete   archives without a signed manifest (interrupted runs)
#
# Configuration arrives as environment variables; secrets never on argv.
set -Eeuo pipefail
umask 077

die() { echo "sc-backup-tool: $*" >&2; exit 1; }
require() { local n; for n in "$@"; do [[ -n "${!n:-}" ]] || die "$n is not set"; done; }
SIG_NAMESPACE=sazejchytre-backup

configure_remote() {
  if [[ -z "${RCLONE_CONFIG_BACKUP_TYPE:-}" ]]; then
    require R2_BACKUP_ACCOUNT_ID R2_BACKUP_ACCESS_KEY_ID R2_BACKUP_SECRET_ACCESS_KEY
    export RCLONE_CONFIG_BACKUP_TYPE=s3
    export RCLONE_CONFIG_BACKUP_PROVIDER=Cloudflare
    export RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID="$R2_BACKUP_ACCESS_KEY_ID"
    export RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY="$R2_BACKUP_SECRET_ACCESS_KEY"
    export RCLONE_CONFIG_BACKUP_ENDPOINT="https://${R2_BACKUP_ACCOUNT_ID}.r2.cloudflarestorage.com"
    export RCLONE_CONFIG_BACKUP_REGION=auto
    export RCLONE_CONFIG_BACKUP_NO_CHECK_BUCKET=true
  fi
  export RCLONE_CONFIG=/dev/null
}

# Inventory of the database as seen by the current transaction: migration
# head, every base table with its exact row count, every user trigger with
# its enabled state. Lines are sorted so the restore can compare text.
INVENTORY_SQL="
select 'migration_head=' || coalesce(max(name), '') from public.payload_migrations;
select 'migration_count=' || count(*) from public.payload_migrations;
select 'table=' || table_schema || '.' || table_name || ' ' ||
       (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text
  from information_schema.tables
 where table_type = 'BASE TABLE'
   and table_schema not in ('pg_catalog', 'information_schema', 'cron')
   and table_schema !~ '^pg_'
 order by 1;
select 'trigger=' || c.relnamespace::regnamespace::text || '.' || c.relname::text || ':' || t.tgname::text || ':' || t.tgenabled::text
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
 where not t.tgisinternal
 order by 1;
"

cmd_backup() {
  require BACKUP_DATABASE_URL AGE_RECIPIENT R2_BACKUP_BUCKET BACKUP_PREFIX
  [[ "$AGE_RECIPIENT" == age1* ]] || die "AGE_RECIPIENT must be an age public key (age1...)"
  [[ "$BACKUP_PREFIX" =~ ^[a-z0-9-]+$ ]] || die "BACKUP_PREFIX must be [a-z0-9-]+"
  configure_remote

  local key=""
  if [[ "${BACKUP_SIGNING_KEY_STDIN:-0}" == 1 ]]; then
    key=/tmp/signing.key
    cat >"$key"
    chmod 600 "$key"
    ssh-keygen -y -f "$key" >/dev/null 2>&1 || die "BACKUP_SIGNING_KEY_STDIN: not a usable private key"
  fi

  local started stamp base object sha_file manifest size server_version snap
  started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  base="${BACKUP_PREFIX}/${stamp}"
  object="${base}.dump.age"
  sha_file="$(mktemp)"
  manifest="$(mktemp)"

  # One REPEATABLE READ snapshot held open by ONE psql session: the inventory
  # is written from it (\o), its id is exported (\gset) and pg_dump runs
  # inside the open transaction (\!) with --snapshot, so the counts describe
  # exactly the archive. The dump pipeline writes its own exit status.
  local inv=/tmp/inventory.txt status=/tmp/dump.status script=/tmp/backup.sql
  export SC_OBJECT="$object" SC_SHA_FILE="$sha_file" SC_STATUS="$status"
  {
    printf '%s\n' '\set ON_ERROR_STOP 1'
    printf '%s\n' 'begin transaction isolation level repeatable read read only;'
    printf '%s\n' 'select pg_export_snapshot() as snap \gset'
    printf '%s\n' "\o $inv"
    printf '%s\n' "$INVENTORY_SQL"
    printf '%s\n' '\o'
    printf '%s\n' '\setenv SC_SNAPSHOT :snap'
    printf '%s\n' '\! /usr/local/bin/sc-backup-tool __dump'
    printf '%s\n' 'commit;'
  } >"$script"
  psql "$BACKUP_DATABASE_URL" -XAtq -f "$script" || die "snapshot session failed"
  [[ "$(cat "$status" 2>/dev/null)" == 0 ]] || die "pg_dump | age | upload failed (status $(cat "$status" 2>/dev/null || echo none))"
  grep -q '^migration_head=' "$inv" && grep -q '^table=' "$inv" || die "inventory incomplete"
  snap="$(cat /tmp/snapshot.id 2>/dev/null || echo unknown)"
  server_version="$(psql "$BACKUP_DATABASE_URL" -XAtqc 'show server_version' 2>/dev/null || echo unknown)"

  local waited=0
  while [[ ! -s "$sha_file" && $waited -lt 20 ]]; do sleep 0.5; waited=$((waited + 1)); done
  [[ -s "$sha_file" ]] || die "checksum missing"
  size="$(rclone lsjson "backup:${R2_BACKUP_BUCKET}/${object}" | sed -n 's/.*"Size":\([0-9]*\).*/\1/p' | head -n 1)"
  [[ -n "$size" && "$size" -gt 0 ]] || die "uploaded object not found or empty: $object"

  {
    printf 'format=sazejchytre-backup-manifest/v2\nenvironment=%s\nobject=%s\nsha256=%s\nbytes=%s\n' \
      "$BACKUP_PREFIX" "$object" "$(cat "$sha_file")" "$size"
    printf 'started=%s\nfinished=%s\npg_dump=%s\nserver=%s\nencryption=age\nrecipient=%s\nsnapshot=%s\n' \
      "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(pg_dump --version | awk '{print $3}')" \
      "$server_version" "$AGE_RECIPIENT" "$snap"
    cat "$inv"
  } >"$manifest"

  # Upload order: archive, manifest, signature. Only an archive whose signed
  # manifest exists is a backup; anything else is an interrupted run.
  rclone rcat "backup:${R2_BACKUP_BUCKET}/${base}.manifest" <"$manifest"
  if [[ -n "$key" ]]; then
    ssh-keygen -Y sign -q -f "$key" -n "$SIG_NAMESPACE" "$manifest" >/dev/null
    rclone rcat "backup:${R2_BACKUP_BUCKET}/${base}.manifest.sig" <"$manifest.sig"
    rm -f "$key"
    echo "backup ok: $object ($size bytes), manifest signed"
  else
    echo "backup ok: $object ($size bytes), manifest NOT signed"
  fi
  grep -E '^(migration_head|migration_count)=' "$manifest"
}


# Internal: run by psql's \! inside the open snapshot transaction.
cmd_dump() {
  require BACKUP_DATABASE_URL AGE_RECIPIENT R2_BACKUP_BUCKET SC_SNAPSHOT SC_OBJECT SC_SHA_FILE SC_STATUS
  configure_remote
  printf '%s' "$SC_SNAPSHOT" >/tmp/snapshot.id
  set +e
  pg_dump --format=custom --compress=6 --no-password --snapshot="$SC_SNAPSHOT" "$BACKUP_DATABASE_URL" |
    age --encrypt --recipient "$AGE_RECIPIENT" |
    tee >(sha256sum | awk '{print $1}' >"$SC_SHA_FILE") |
    rclone rcat --s3-upload-cutoff 64M "backup:${R2_BACKUP_BUCKET}/${SC_OBJECT}"
  echo $? >"$SC_STATUS"
}

# verify_manifest <manifest> <sig> <allowed signers> <environment>
verify_manifest() {
  local m="$1" s="$2" signers="$3" env="$4"
  [[ -s "$s" && -s "$signers" ]] || die "manifest signature or allowed signers missing"
  ssh-keygen -Y verify -f "$signers" -I "sazejchytre-backup-$env" -n "$SIG_NAMESPACE" -s "$s" <"$m" >/dev/null 2>&1 ||
    die "manifest signature does not verify for signer sazejchytre-backup-$env"
  grep -qx 'format=sazejchytre-backup-manifest/v2' "$m" || die "unknown manifest format"
  grep -qx "environment=$env" "$m" || die "manifest belongs to another environment"
}

mval() { sed -n "s/^$1=//p" "$2" | head -n 1; }

cmd_restore_check() {
  require RESTORE_DATABASE_URL RESTORE_ENVIRONMENT
  [[ "$RESTORE_DATABASE_URL" =~ ^postgresql://sc_restore:[^@]+@sc-restore-db-[a-z0-9]+:5432/sc_restore_verify$ ]] ||
    die "refusing: RESTORE_DATABASE_URL is not a restore-verify.sh disposable database"
  [[ "${1:-}" == - ]] || die "restore-check reads its inputs from stdin (restore-verify.sh)"
  tar -C /work -xf - || die "could not read the input stream"
  local w=/work
  [[ -s $w/backup.dump.age && -s $w/identity.txt && -s $w/backup.manifest ]] || die "archive, identity or manifest missing"

  if [[ "${RESTORE_ALLOW_UNSIGNED:-0}" == 1 ]]; then
    echo "WARNING: --allow-unsigned: the manifest is NOT authenticated (local tests only)" >&2
  else
    verify_manifest $w/backup.manifest $w/backup.manifest.sig $w/allowed_signers "$RESTORE_ENVIRONMENT"
    echo "ok    manifest signature verified (sazejchytre-backup-$RESTORE_ENVIRONMENT)"
  fi
  [[ "$(sha256sum $w/backup.dump.age | awk '{print $1}')" == "$(mval sha256 $w/backup.manifest)" ]] ||
    die "archive checksum does not match the manifest"
  [[ "$(stat -c %s $w/backup.dump.age)" == "$(mval bytes $w/backup.manifest)" ]] || die "archive size does not match the manifest"
  echo "ok    archive matches the manifest (sha256, size)"
  if [[ -n "${EXPECTED_MIGRATION_HEAD:-}" ]]; then
    [[ "$(mval migration_head $w/backup.manifest)" == "$EXPECTED_MIGRATION_HEAD" ]] ||
      die "manifest migration head $(mval migration_head $w/backup.manifest) != expected $EXPECTED_MIGRATION_HEAD"
  fi

  local plain=$w/backup.dump list=$w/restore.list errors=$w/restore.err
  age --decrypt --identity $w/identity.txt --output "$plain" $w/backup.dump.age
  rm -f $w/identity.txt $w/backup.dump.age
  pg_restore --list "$plain" >$w/full.list || die "archive is not a readable pg_dump custom archive"
  grep -v -E 'pg_cron|SCHEMA - cron|cron\.' $w/full.list >"$list" || true
  set +e
  pg_restore --no-owner --no-privileges --use-list="$list" --dbname="$RESTORE_DATABASE_URL" "$plain" 2>"$errors"
  local status=$?
  set -e
  rm -f "$plain"
  local unexpected
  unexpected="$(grep -E '^pg_restore: error:' "$errors" | grep -v -E 'role "[^"]+" does not exist' || true)"
  [[ -z "$unexpected" ]] || { echo "$unexpected" >&2; die "pg_restore reported unexpected errors (exit $status)"; }
  echo "ok    pg_restore completed (only missing-role messages tolerated: $(grep -c 'does not exist' "$errors" || true))"

  # Compare the restored database with the inventory taken in the backup's
  # own snapshot. Any difference fails.
  psql "$RESTORE_DATABASE_URL" -XAtq -v ON_ERROR_STOP=1 -f - <<<"$INVENTORY_SQL" | sort >$w/restored.inv
  grep -E '^(migration_head|migration_count|table|trigger)=' $w/backup.manifest | sort >$w/expected.inv
  if ! diff -u $w/expected.inv $w/restored.inv >$w/inv.diff; then
    sed 's/^/  /' $w/inv.diff | head -n 40 >&2
    die "restored database differs from the backup's inventory"
  fi
  echo "ok    inventory identical: $(grep -c '^table=' $w/expected.inv) tables (exact row counts), $(grep -c '^trigger=' $w/expected.inv) triggers, migration head $(mval migration_head $w/backup.manifest)"

  local t
  for t in ${RESTORE_REQUIRED_TABLES:-public.payload_migrations auth.user auth.session auth.account auth.verification auth.twoFactor public.tips public.tip_selections public.tip_audit_events}; do
    grep -q "^table=$t " $w/restored.inv || die "required table $t missing"
  done
  for t in ${RESTORE_REQUIRED_TRIGGERS:-public.tips:tips_immutable_after_publication public.tips:tips_no_delete_after_publication public.tip_selections:tip_selections_immutable_after_publication public.tip_selections:tip_selections_no_delete_after_publication public.tip_selections:tip_selections_no_insert_after_publication public.tip_audit_events:tip_audit_events_no_update public.tip_audit_events:tip_audit_events_no_delete public.credit_notes:credit_notes_total_within_invoice}; do
    grep -Eq "^trigger=$t:[OA]$" $w/restored.inv || die "required integrity trigger $t missing or not enabled"
  done
  grep -E '^trigger=.*:[DR]$' $w/restored.inv && die "a trigger is disabled in the backup"
  echo "ok    required tables and enabled integrity triggers present"
  for t in ${RESTORE_REQUIRED_D025_TABLES:-}; do
    grep -q "^table=$t " $w/restored.inv || die "required D-025 table $t missing"
  done
  [[ -n "${RESTORE_REQUIRED_D025_TABLES:-}" ]] && echo "ok    D-025 tables present: $RESTORE_REQUIRED_D025_TABLES"
  echo "restore-check ok"
}

cmd_role_check() {
  require RUNTIME_DATABASE_URL
  local fail=0 q runtime_user
  q() { psql "$1" -XAtq -v ON_ERROR_STOP=1 -c "$2"; }
  runtime_user="$(q "$RUNTIME_DATABASE_URL" 'select current_user')" || die "cannot connect with the runtime credential"
  check() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1 (got $2)"; fail=1; fi; }

  check "runtime role has no superuser/createrole/createdb/replication/bypassrls attribute" \
    "$(q "$RUNTIME_DATABASE_URL" "select (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls)::text from pg_roles where rolname = current_user")" false
  check "runtime role inherits no such attribute through role membership" \
    "$(q "$RUNTIME_DATABASE_URL" "select coalesce(bool_or(rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls), false)::text from pg_roles r where r.rolname <> current_user and pg_has_role(current_user, r.oid, 'MEMBER')")" false
  check "runtime role owns no table, view, sequence or index (cannot ALTER/DISABLE TRIGGER)" \
    "$(q "$RUNTIME_DATABASE_URL" "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_' and pg_has_role(current_user, c.relowner, 'USAGE')")" 0
  check "runtime role owns no function or schema" \
    "$(q "$RUNTIME_DATABASE_URL" "select (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog','information_schema') and pg_has_role(current_user, p.proowner, 'USAGE')) + (select count(*) from pg_namespace n where n.nspname not in ('pg_catalog','information_schema','public') and n.nspname !~ '^pg_' and pg_has_role(current_user, n.nspowner, 'USAGE'))")" 0
  check "runtime role cannot CREATE in public/auth or in the database" \
    "$(q "$RUNTIME_DATABASE_URL" "select (coalesce(bool_or(has_schema_privilege(current_user, n.oid, 'CREATE')), false) or has_database_privilege(current_user, current_database(), 'CREATE'))::text from pg_namespace n where n.nspname in ('public','auth')")" false
  check "runtime role cannot TRUNCATE any table" \
    "$(q "$RUNTIME_DATABASE_URL" "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and has_table_privilege(current_user, c.oid, 'TRUNCATE')")" 0
  check "runtime role has no access to the pg_cron schema (D-025 section 8)" \
    "$(q "$RUNTIME_DATABASE_URL" "select coalesce(bool_or(has_schema_privilege(current_user, n.oid, 'USAGE')), false)::text from pg_namespace n where n.nspname = 'cron'")" false

  if [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then
    local mig_user
    mig_user="$(q "$MIGRATION_DATABASE_URL" 'select current_user')" || die "cannot connect with the migration credential"
    [[ "$mig_user" =~ ^[A-Za-z0-9_]+$ ]] || die "unexpected migration role name"
    [[ "$mig_user" != "$runtime_user" ]] && echo "ok    migration role differs from the runtime role" ||
      { echo "FAIL  migration and runtime credentials are the same role"; fail=1; }
    check "migration and runtime credentials reach the same database" \
      "$(q "$MIGRATION_DATABASE_URL" 'select current_database()')" "$(q "$RUNTIME_DATABASE_URL" 'select current_database()')"
    check "runtime role is not a member of the migration role" \
      "$(q "$RUNTIME_DATABASE_URL" "select pg_has_role(current_user, (select oid from pg_roles where rolname = '$mig_user'), 'MEMBER')::text")" false
    check "migration role can change the schema (owns public or may CREATE in it)" \
      "$(q "$MIGRATION_DATABASE_URL" "select (pg_has_role(current_user, (select nspowner from pg_namespace where nspname = 'public'), 'USAGE') or has_schema_privilege(current_user, 'public', 'CREATE'))::text")" true
  fi
  ((fail == 0)) || die "role separation not satisfied"
  echo "role check ok"
}

cmd_backup_ref_check() {
  require BACKUP_REF MAX_BACKUP_AGE_MINUTES BACKUP_ALLOWED_SIGNERS R2_BACKUP_BUCKET
  configure_remote
  local env="${BACKUP_REF%%/*}" m s signers finished age_min obj size
  m="$(mktemp)"; s="$(mktemp)"; signers="$(mktemp)"
  printf '%s' "$BACKUP_ALLOWED_SIGNERS" | base64 -d >"$signers" || die "BACKUP_ALLOWED_SIGNERS is not base64"
  rclone cat "backup:${R2_BACKUP_BUCKET}/${BACKUP_REF}.manifest" >"$m" 2>/dev/null || die "manifest not found"
  rclone cat "backup:${R2_BACKUP_BUCKET}/${BACKUP_REF}.manifest.sig" >"$s" 2>/dev/null || die "manifest signature not found"
  verify_manifest "$m" "$s" "$signers" "$env"
  obj="$(mval object "$m")"
  [[ "$obj" == "${BACKUP_REF}.dump.age" ]] || die "manifest names another object"
  size="$(rclone lsjson "backup:${R2_BACKUP_BUCKET}/${obj}" | sed -n 's/.*"Size":\([0-9]*\).*/\1/p' | head -n 1)"
  [[ "$size" == "$(mval bytes "$m")" ]] || die "archive size differs from the signed manifest"
  finished="$(mval finished "$m")"
  age_min=$((($(date -u +%s) - $(date -u -d "$finished" +%s)) / 60))
  ((age_min >= 0 && age_min <= MAX_BACKUP_AGE_MINUTES)) ||
    die "backup is $age_min minutes old (limit $MAX_BACKUP_AGE_MINUTES)"
  echo "ok    $BACKUP_REF: signed manifest, archive present ($size bytes), $age_min minutes old, migration head $(mval migration_head "$m")"
}

cmd_list_incomplete() {
  require R2_BACKUP_BUCKET BACKUP_PREFIX
  configure_remote
  local names
  names="$(rclone lsf "backup:${R2_BACKUP_BUCKET}/${BACKUP_PREFIX}/")"
  grep '\.dump\.age$' <<<"$names" | while read -r a; do
    b="${a%.dump.age}"
    grep -qx "$b.manifest" <<<"$names" && grep -qx "$b.manifest.sig" <<<"$names" || echo "incomplete: ${BACKUP_PREFIX}/$a"
  done
}

case "${1:-help}" in
  backup) shift; cmd_backup "$@" ;;
  __dump) shift; cmd_dump "$@" ;;
  restore-check) shift; cmd_restore_check "$@" ;;
  role-check) shift; cmd_role_check "$@" ;;
  backup-ref-check) shift; cmd_backup_ref_check "$@" ;;
  list-incomplete) shift; cmd_list_incomplete "$@" ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
