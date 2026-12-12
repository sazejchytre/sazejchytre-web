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
#                     (signature, recomputed archive SHA-256, provider time)
#   verify-archive    the same verification, printing a hash-chained record
#                     (the core of the independent verifier, D3)
#   list-incomplete   archives without a signed manifest; exit 3 if any
#   fetch             download a backup for restore-verify.sh (reader)
#   remote-config     print the endpoint/bucket a role would use, no secrets
#
# `backup` uses the WRITER credentials, every other remote command the READER
# credentials. Configuration arrives as environment variables. DATABASE
# credentials never do: they arrive on standard input ("KEY=value" lines up to
# a line "--"; restore-check: a file in its input stream), so they are not in
# the container's configuration (docker inspect) and in no process environment.
# Inside they live in shell memory and in a mode-600 libpq passfile on the
# container's private tmpfs. Whoever controls the Docker daemon can still read
# them there; nothing in a container can prevent that. Secrets are never on
# argv and never in messages.
set -Eeuo pipefail
umask 077

die() { echo "sc-backup-tool: $*" >&2; exit 1; }
require() { local n; for n in "$@"; do [[ -n "${!n:-}" ]] || die "$n is not set"; done; }
SIG_NAMESPACE=sazejchytre-backup

# pg_url <url> <tag>: a database URL that is safe to put on argv. Container
# processes are host processes, and their command lines are readable by every
# local user; the environment is not. The password moves from the URL into a
# mode-600 libpq passfile under /tmp (a per-container tmpfs), named by the
# passfile connection parameter; the printed URL carries no password.
pg_url() {
  local url="$1" tag="$2" scheme rest userinfo user pw esc file
  [[ "$url" =~ ^(postgres(ql)?://)(.+)$ ]] || die "$tag database URL must start with postgresql://"
  scheme="${BASH_REMATCH[1]}" rest="${BASH_REMATCH[3]}"
  # A credential can also hide in a URL parameter; libpq would accept it, and
  # it would stay on the command line. Parameter names are plain words.
  if [[ "$rest" == *\?* ]]; then
    local params="${rest#*\?}" p
    while [[ -n "$params" ]]; do
      p="${params%%&*}"
      [[ "$params" == *"&"* ]] && params="${params#*&}" || params=""
      [[ "${p%%=*}" =~ ^[a-z_]+$ ]] || die "$tag database URL: unexpected parameter name"
      case "${p%%=*}" in
        password | passfile | sslpassword | service) die "$tag database URL: ${p%%=*} is not allowed as a parameter" ;;
      esac
    done
  fi
  [[ "$rest" == *@* ]] || { printf '%s' "$url"; return 0; }
  userinfo="${rest%@*}" rest="${rest##*@}"
  [[ "$userinfo" == *:* ]] || { printf '%s' "$url"; return 0; }
  user="${userinfo%%:*}" pw="${userinfo#*:}"
  [[ "$pw" =~ ^([^%\\]|%[0-9A-Fa-f]{2})*$ ]] || die "$tag database URL: malformed password encoding"
  [[ "$pw" =~ %0[0AaDd] ]] && die "$tag database URL: password contains a control character"
  pw="$(printf '%b' "${pw//%/\\x}")"
  esc="${pw//\\/\\\\}"; esc="${esc//:/\\:}"
  file="/tmp/pgpass.$tag"
  printf '*:*:*:*:%s\n' "$esc" >"$file"
  chmod 600 "$file"
  if [[ "$rest" == *\?* ]]; then printf '%s%s@%s&passfile=%s' "$scheme" "$user" "$rest" "$file"
  else printf '%s%s@%s?passfile=%s' "$scheme" "$user" "$rest" "$file"; fi
}

# ---------------------------------------------------------------------------
# R2 remote. Built ONLY here, from validated parts; nothing in the
# environment may describe, redirect or reconfigure it.
#
#   writer (backup only)       R2_BACKUP_ACCESS_KEY_ID, R2_BACKUP_SECRET_ACCESS_KEY        Object Read & Write
#   reader (everything else)   R2_BACKUP_READ_ACCESS_KEY_ID, R2_BACKUP_READ_SECRET_ACCESS_KEY  Object Read only
#
# The role follows the COMMAND, never the variables present: a reader command
# never uses the writer pair even when it is there.
#
# Test remote (a local directory, deploy/tests only): exactly
# SC_BACKUP_TEST_REMOTE=1 with RCLONE_CONFIG_BACKUP_TYPE=local and
# SC_BACKUP_TEST_ROOT under /remote. The host scripts refuse to pass any of
# these, so a production run cannot be switched to it.
#
# The bucket lock is an external control: nothing here deletes objects, and
# nothing here relies on a deletion failing.
REMOTE=""
R2_HOST=""
configure_remote() {
  local role="$1" prefix="$2" v test=0
  if [[ -n "${SC_BACKUP_TEST_REMOTE+x}" ]]; then
    [[ "$SC_BACKUP_TEST_REMOTE" == 1 ]] || die "SC_BACKUP_TEST_REMOTE may only be 1 (tests)"
    test=1
  fi
  for v in $(compgen -e); do
    [[ "$v" == RCLONE_* ]] || continue
    ((test)) && [[ "$v" == RCLONE_CONFIG_BACKUP_TYPE ]] && continue
    die "foreign rclone configuration in the environment ($v)"
  done
  if ((test)); then
    [[ "${RCLONE_CONFIG_BACKUP_TYPE:-}" == local ]] || die "the test remote must be RCLONE_CONFIG_BACKUP_TYPE=local"
    [[ "${SC_BACKUP_TEST_ROOT:-}" =~ ^/remote(/[a-z0-9_-]+)*$ ]] || die "SC_BACKUP_TEST_ROOT must be a path under /remote"
  else
    [[ -z "${SC_BACKUP_TEST_ROOT+x}" ]] || die "SC_BACKUP_TEST_ROOT is only valid with the test remote"
  fi

  [[ "$prefix" =~ ^(staging|production)$ ]] || die "environment prefix must be staging or production"
  [[ "${R2_BACKUP_ACCOUNT_ID:-}" =~ ^[0-9a-f]{32}$ ]] || die "R2_BACKUP_ACCOUNT_ID must be 32 lowercase hex characters"
  case "${R2_BACKUP_JURISDICTION-}" in
    default) R2_HOST="${R2_BACKUP_ACCOUNT_ID}.r2.cloudflarestorage.com" ;;
    eu) R2_HOST="${R2_BACKUP_ACCOUNT_ID}.eu.r2.cloudflarestorage.com" ;;
    *) die "R2_BACKUP_JURISDICTION must be exactly default or eu" ;;
  esac
  [[ "$R2_HOST" =~ ^[0-9a-f]{32}(\.eu)?\.r2\.cloudflarestorage\.com$ ]] || die "invalid R2 endpoint"
  [[ "${R2_BACKUP_BUCKET:-}" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || die "R2_BACKUP_BUCKET is not a valid bucket name"
  [[ "$R2_BACKUP_BUCKET" == *"-${prefix}-"* ]] || die "R2_BACKUP_BUCKET does not belong to the $prefix environment"

  local id_var secret_var
  case "$role" in
    writer) id_var=R2_BACKUP_ACCESS_KEY_ID secret_var=R2_BACKUP_SECRET_ACCESS_KEY ;;
    reader) id_var=R2_BACKUP_READ_ACCESS_KEY_ID secret_var=R2_BACKUP_READ_SECRET_ACCESS_KEY ;;
    *) die "internal: unknown credential role" ;;
  esac
  [[ -n "${!id_var:-}" && -n "${!secret_var:-}" ]] || die "the $role credentials ($id_var, $secret_var) are required for this command"

  export RCLONE_CONFIG=/dev/null
  if ((test)); then
    REMOTE="backup:${SC_BACKUP_TEST_ROOT}/${R2_BACKUP_BUCKET}"
  else
    export RCLONE_CONFIG_BACKUP_TYPE=s3
    export RCLONE_CONFIG_BACKUP_PROVIDER=Cloudflare
    export RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID="${!id_var}"
    export RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY="${!secret_var}"
    export RCLONE_CONFIG_BACKUP_ENDPOINT="https://${R2_HOST}"
    export RCLONE_CONFIG_BACKUP_REGION=auto
    export RCLONE_CONFIG_BACKUP_NO_CHECK_BUCKET=true
    REMOTE="backup:${R2_BACKUP_BUCKET}"
  fi
  # The other pair, and the raw values, are not needed any further.
  unset R2_BACKUP_ACCESS_KEY_ID R2_BACKUP_SECRET_ACCESS_KEY R2_BACKUP_READ_ACCESS_KEY_ID R2_BACKUP_READ_SECRET_ACCESS_KEY
  export SC_REMOTE="$REMOTE"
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

# read_secrets <key>...: the database credentials, into shell variables that
# are never exported. Byte-exact up to the "--" line; what follows (the
# signing key) stays on standard input.
read_secrets() {
  local line key allowed=" $* "
  while IFS= read -r line; do
    [[ "$line" == -- ]] && return 0
    key="${line%%=*}"
    [[ "$line" == *=* && "$allowed" == *" $key "* ]] || die "unexpected entry on standard input (expected:$allowed)"
    printf -v "$key" '%s' "${line#*=}"
  done
  die "database credentials expected on standard input, ended by a line --"
}

cmd_backup() {
  local BACKUP_DATABASE_URL=""
  read_secrets BACKUP_DATABASE_URL
  require BACKUP_DATABASE_URL AGE_RECIPIENT R2_BACKUP_BUCKET BACKUP_PREFIX
  [[ "$AGE_RECIPIENT" == age1* ]] || die "AGE_RECIPIENT must be an age public key (age1...)"
  [[ "$BACKUP_PREFIX" =~ ^(staging|production)$ ]] || die "BACKUP_PREFIX must be staging or production"
  configure_remote writer "$BACKUP_PREFIX"
  local db
  db="$(pg_url "$BACKUP_DATABASE_URL" backup)"
  BACKUP_DATABASE_URL=""
  # For __dump: the URL without the password, which is in the passfile.
  export SC_DUMP_URL="$db"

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
  SC_DUMP_NONCE="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  printf '%s' "$SC_DUMP_NONCE" >/tmp/dump.nonce
  export SC_DUMP_NONCE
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
  psql "$db" -XAtq -f "$script" || die "snapshot session failed"
  [[ "$(cat "$status" 2>/dev/null)" == 0 ]] || die "pg_dump | age | upload failed (status $(cat "$status" 2>/dev/null || echo none))"
  grep -q '^migration_head=' "$inv" && grep -q '^table=' "$inv" || die "inventory incomplete"
  snap="$(cat /tmp/snapshot.id 2>/dev/null || echo unknown)"
  server_version="$(psql "$db" -XAtqc 'show server_version' 2>/dev/null || echo unknown)"

  local waited=0
  while [[ ! -s "$sha_file" && $waited -lt 20 ]]; do sleep 0.5; waited=$((waited + 1)); done
  [[ -s "$sha_file" ]] || die "checksum missing"
  size="$(rclone lsjson "$REMOTE/${object}" | sed -n 's/.*"Size":\([0-9]*\).*/\1/p' | head -n 1)"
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
  rclone rcat "$REMOTE/${base}.manifest" <"$manifest"
  if [[ -n "$key" ]]; then
    ssh-keygen -Y sign -q -f "$key" -n "$SIG_NAMESPACE" "$manifest" >/dev/null
    rclone rcat "$REMOTE/${base}.manifest.sig" <"$manifest.sig"
    rm -f "$key"
    echo "backup ok: $object ($size bytes), manifest signed"
  else
    echo "backup ok: $object ($size bytes), manifest NOT signed"
  fi
  grep -E '^(migration_head|migration_count)=' "$manifest"
}


# Internal: run by psql's \! inside the open snapshot transaction.
cmd_dump() {
  # Inherits the remote that configure_remote built in cmd_backup (writer).
  require SC_DUMP_URL AGE_RECIPIENT SC_REMOTE SC_SNAPSHOT SC_OBJECT SC_SHA_FILE SC_STATUS
  printf '%s' "$SC_SNAPSHOT" >/tmp/snapshot.id
  set +e
  pg_dump --format=custom --compress=6 --no-password --snapshot="$SC_SNAPSHOT" "$SC_DUMP_URL" |
    age --encrypt --recipient "$AGE_RECIPIENT" |
    tee >(sha256sum | awk '{print $1}' >"$SC_SHA_FILE") |
    rclone rcat --s3-upload-cutoff 64M "${SC_REMOTE}/${SC_OBJECT}"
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
  require RESTORE_ENVIRONMENT
  [[ "${1:-}" == - ]] || die "restore-check reads its inputs from stdin (restore-verify.sh)"
  tar -C /work -xf - || die "could not read the input stream"
  local w=/work rdb target
  [[ -s $w/backup.dump.age && -s $w/identity.txt && -s $w/backup.manifest ]] || die "archive, identity or manifest missing"
  target="$(cat $w/restore.url 2>/dev/null || true)"
  rm -f $w/restore.url
  [[ "$target" =~ ^postgresql://sc_restore:[^@]+@sc-restore-db-[a-z0-9]+:5432/sc_restore_verify$ ]] ||
    die "refusing: the target is not a restore-verify.sh disposable database"
  rdb="$(pg_url "$target" restore)"
  target=""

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
  pg_restore --no-owner --no-privileges --use-list="$list" --dbname="$rdb" "$plain" 2>"$errors"
  local status=$?
  set -e
  rm -f "$plain"
  local unexpected
  unexpected="$(grep -E '^pg_restore: error:' "$errors" | grep -v -E 'role "[^"]+" does not exist' || true)"
  [[ -z "$unexpected" ]] || { echo "$unexpected" >&2; die "pg_restore reported unexpected errors (exit $status)"; }
  echo "ok    pg_restore completed (only missing-role messages tolerated: $(grep -c 'does not exist' "$errors" || true))"

  # Compare the restored database with the inventory taken in the backup's
  # own snapshot. Any difference fails.
  psql "$rdb" -XAtq -v ON_ERROR_STOP=1 -f - <<<"$INVENTORY_SQL" | sort >$w/restored.inv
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
  local RUNTIME_DATABASE_URL="" MIGRATION_DATABASE_URL=""
  [[ -z "${1:-}" || "$1" == --migration-required ]] || die "role-check takes only --migration-required"
  read_secrets RUNTIME_DATABASE_URL MIGRATION_DATABASE_URL
  require RUNTIME_DATABASE_URL
  if [[ "${1:-}" == --migration-required ]]; then
    require MIGRATION_DATABASE_URL
  fi
  local fail=0 runtime_user rt mg=""
  rt="$(pg_url "$RUNTIME_DATABASE_URL" runtime)"
  if [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then mg="$(pg_url "$MIGRATION_DATABASE_URL" migration)"; fi
  q() { psql "$1" -XAtq -v ON_ERROR_STOP=1 -c "$2"; }
  runtime_user="$(q "$rt" 'select current_user')" || die "cannot connect with the runtime credential"
  check() { if [[ "$2" == "$3" ]]; then echo "ok    $1"; else echo "FAIL  $1 (got $2)"; fail=1; fi; }
  # Every role the runtime role can become: itself and every role it is a
  # MEMBER of, inherited or not (a NOINHERIT member can still SET ROLE).
  local reach="(select oid from pg_roles where pg_has_role(current_user, oid, 'MEMBER'))"

  check "runtime role has no superuser/createrole/createdb/replication/bypassrls attribute" \
    "$(q "$rt" "select (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls)::text from pg_roles where rolname = current_user")" false
  check "runtime role inherits no such attribute through role membership" \
    "$(q "$rt" "select coalesce(bool_or(rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls), false)::text from pg_roles r where r.rolname <> current_user and pg_has_role(current_user, r.oid, 'MEMBER')")" false
  check "runtime role owns no table, view, sequence or index, directly or through any membership (cannot ALTER/DISABLE TRIGGER)" \
    "$(q "$rt" "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname not in ('pg_catalog','information_schema') and n.nspname !~ '^pg_' and pg_has_role(current_user, c.relowner, 'MEMBER')")" 0
  check "runtime role owns no function or schema, directly or through any membership" \
    "$(q "$rt" "select (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog','information_schema') and pg_has_role(current_user, p.proowner, 'MEMBER')) + (select count(*) from pg_namespace n where n.nspname not in ('pg_catalog','information_schema','public') and n.nspname !~ '^pg_' and pg_has_role(current_user, n.nspowner, 'MEMBER'))")" 0
  check "no role the runtime role can become may CREATE in public/auth or in the database" \
    "$(q "$rt" "select (coalesce(bool_or(has_schema_privilege(r.oid, n.oid, 'CREATE') or has_database_privilege(r.oid, current_database(), 'CREATE')), false))::text from $reach r cross join pg_namespace n where n.nspname in ('public','auth')")" false
  check "no role the runtime role can become may TRUNCATE any table" \
    "$(q "$rt" "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and exists (select 1 from $reach r where has_table_privilege(r.oid, c.oid, 'TRUNCATE'))")" 0
  check "no role the runtime role can become may SET session_replication_role (would bypass the triggers)" \
    "$(q "$rt" "select coalesce(bool_or(has_parameter_privilege(r.oid, 'session_replication_role', 'SET')), false)::text from $reach r")" false
  check "no role the runtime role can become has access to the pg_cron schema (D-025 section 8)" \
    "$(q "$rt" "select coalesce(bool_or(has_schema_privilege(r.oid, n.oid, 'USAGE')), false)::text from $reach r cross join pg_namespace n where n.nspname = 'cron'")" false

  if [[ -n "$mg" ]]; then
    local mig_user
    mig_user="$(q "$mg" 'select current_user')" || die "cannot connect with the migration credential"
    [[ "$mig_user" =~ ^[A-Za-z0-9_]+$ ]] || die "unexpected migration role name"
    [[ "$mig_user" != "$runtime_user" ]] && echo "ok    migration role differs from the runtime role" ||
      { echo "FAIL  migration and runtime credentials are the same role"; fail=1; }
    check "migration and runtime credentials reach the same database" \
      "$(q "$mg" 'select current_database()')" "$(q "$rt" 'select current_database()')"
    check "runtime role is not a member of the migration role" \
      "$(q "$rt" "select pg_has_role(current_user, (select oid from pg_roles where rolname = '$mig_user'), 'MEMBER')::text")" false
    check "migration role can change the schema (owns public or may CREATE in it)" \
      "$(q "$mg" "select (pg_has_role(current_user, (select nspowner from pg_namespace where nspname = 'public'), 'USAGE') or has_schema_privilege(current_user, 'public', 'CREATE'))::text")" true
  fi
  ((fail == 0)) || die "role separation not satisfied"
  echo "role check ok"
}

# ref_parts <environment>/<stamp>: validates and splits a backup reference.
REF_ENV="" REF_STAMP=""
ref_parts() {
  [[ "${1:-}" =~ ^(staging|production)/([0-9]{8}T[0-9]{6}Z)$ ]] || die "backup reference must be <staging|production>/<UTC stamp>"
  REF_ENV="${BASH_REMATCH[1]}" REF_STAMP="${BASH_REMATCH[2]}"
}

# --use-server-modtime: on S3/R2, rclone otherwise reports the X-Amz-Meta-Mtime
# metadata, which the UPLOADER sets (anyone with the writer token could
# backdate it). With the flag it is the provider's own LastModified. The local
# test backend has no such distinction; the R2 behaviour is verified on the
# real bucket (deploy/README.md, "Archive verification").
modtime() { rclone lsjson --use-server-modtime "$1" 2>/dev/null | sed -n 's/.*"ModTime":"\([^"]*\)".*/\1/p' | head -n 1; }
size_of() { rclone lsjson --use-server-modtime "$1" 2>/dev/null | sed -n 's/.*"Size":\([0-9]*\).*/\1/p' | head -n 1; }

# verify_ref: the core of backup-ref-check and of the independent verifier
# (D3). Reader credentials only. Verifies the signature against the OWNER's
# allowed signers, then recomputes the archive's real SHA-256 from the bytes
# in the bucket (not only its size), and compares the provider's
# LastModified with the host-declared time. Prints one record line.
verify_ref() {
  require BACKUP_REF BACKUP_ALLOWED_SIGNERS
  ref_parts "$BACKUP_REF"
  configure_remote reader "$REF_ENV"
  local m s signers obj size actual mt_manifest mt_archive finished drift tol
  m="$(mktemp)"; s="$(mktemp)"; signers="$(mktemp)"
  printf '%s' "$BACKUP_ALLOWED_SIGNERS" | base64 -d >"$signers" 2>/dev/null || die "BACKUP_ALLOWED_SIGNERS is not base64"
  rclone cat "$REMOTE/${BACKUP_REF}.manifest" >"$m" 2>/dev/null || die "manifest not found"
  rclone cat "$REMOTE/${BACKUP_REF}.manifest.sig" >"$s" 2>/dev/null || die "manifest signature not found"
  verify_manifest "$m" "$s" "$signers" "$REF_ENV"
  obj="$(mval object "$m")"
  [[ "$obj" == "${BACKUP_REF}.dump.age" ]] || die "manifest names another object"
  size="$(size_of "$REMOTE/${obj}")"
  [[ -n "$size" && "$size" == "$(mval bytes "$m")" ]] || die "archive missing or its size differs from the signed manifest"
  actual="$(rclone cat "$REMOTE/${obj}" 2>/dev/null | sha256sum | awk '{print $1}')" || die "could not read the archive to recompute its SHA-256"
  [[ "$actual" == "$(mval sha256 "$m")" ]] || die "archive SHA-256 differs from the signed manifest"
  mt_manifest="$(modtime "$REMOTE/${BACKUP_REF}.manifest")"
  mt_archive="$(modtime "$REMOTE/${obj}")"
  [[ -n "$mt_manifest" && -n "$mt_archive" ]] || die "no provider modification time"
  finished="$(mval finished "$m")"
  tol=$((${BACKUP_TIME_TOLERANCE_MINUTES:-15} * 60))
  drift=$(($(date -u -d "$mt_manifest" +%s) - $(date -u -d "$finished" +%s)))
  ((drift >= -tol && drift <= tol)) || die "provider time of the manifest disagrees with its declared time by ${drift} s"
  VERIFIED_MANIFEST_MTIME="$mt_manifest"
  local prev="${VERIFIER_PREV_RECORD_SHA256:-none}" record
  record="environment=$REF_ENV stamp=$REF_STAMP object=$obj sha256=$actual bytes=$size manifest_sha256=$(sha256sum "$m" | awk '{print $1}') manifest_modtime=$mt_manifest archive_modtime=$mt_archive observed=$(date -u +%Y-%m-%dT%H:%M:%SZ) signature=ok migration_head=$(mval migration_head "$m") prev=$prev"
  printf 'record %s record_sha256=%s\n' "$record" "$(printf '%s' "$record" | sha256sum | awk '{print $1}')"
}

cmd_verify_archive() { verify_ref; }

cmd_backup_ref_check() {
  require MAX_BACKUP_AGE_MINUTES
  verify_ref
  local age_min
  age_min=$((($(date -u +%s) - $(date -u -d "$VERIFIED_MANIFEST_MTIME" +%s)) / 60))
  ((age_min >= 0 && age_min <= MAX_BACKUP_AGE_MINUTES)) ||
    die "backup is $age_min minutes old by the provider's clock (limit $MAX_BACKUP_AGE_MINUTES)"
  echo "ok    $BACKUP_REF: signed manifest, archive SHA-256 recomputed and equal, $age_min minutes old (provider time)"
}

# Archives without a signed manifest: keys only, non-zero exit if any.
cmd_list_incomplete() {
  require BACKUP_PREFIX
  configure_remote reader "$BACKUP_PREFIX"
  local names a b found=0
  names="$(rclone lsf "$REMOTE/${BACKUP_PREFIX}/" 2>/dev/null)" || die "cannot list ${BACKUP_PREFIX}/"
  while read -r a; do
    [[ "$a" == *.dump.age ]] || continue
    b="${a%.dump.age}"
    if ! grep -qx "$b.manifest" <<<"$names" || ! grep -qx "$b.manifest.sig" <<<"$names"; then
      echo "incomplete: ${BACKUP_PREFIX}/$a"
      found=1
    fi
  done <<<"$names"
  ((found == 0)) || exit 3
  echo "no incomplete archives under ${BACKUP_PREFIX}/"
}

# Download a backup for restore-verify.sh with the READER pair: a tar of
# backup.dump.age, backup.manifest, backup.manifest.sig on stdout.
cmd_fetch() {
  require BACKUP_REF
  ref_parts "$BACKUP_REF"
  configure_remote reader "$REF_ENV"
  local w=/work
  rclone cat "$REMOTE/${BACKUP_REF}.dump.age" >$w/backup.dump.age 2>/dev/null || die "archive not found"
  rclone cat "$REMOTE/${BACKUP_REF}.manifest" >$w/backup.manifest 2>/dev/null || die "manifest not found"
  rclone cat "$REMOTE/${BACKUP_REF}.manifest.sig" >$w/backup.manifest.sig 2>/dev/null || rm -f $w/backup.manifest.sig
  tar -C $w -cf - backup.dump.age backup.manifest $([[ -f $w/backup.manifest.sig ]] && echo backup.manifest.sig)
}

# Prints the remote a command would use (B1/B2): no credential values.
cmd_remote_config() {
  local role="${1:-}" prefix="${BACKUP_PREFIX:-}"
  configure_remote "$role" "$prefix"
  printf 'role=%s endpoint=https://%s bucket=%s jurisdiction=%s remote=%s\n' "$role" "$R2_HOST" "$R2_BACKUP_BUCKET" \
    "$R2_BACKUP_JURISDICTION" "$([[ "${SC_BACKUP_TEST_REMOTE:-}" == 1 ]] && echo test-local || echo r2)"
}

# Configuration injection guard, for every command. Variables that would
# silently change where data goes or whom TLS trusts are refused outright:
# TLS trust (SSL_CERT_*), proxies, AWS SDK settings, libpq settings (PG*:
# e.g. PGOPTIONS, PGSSLMODE). RCLONE_* is handled by configure_remote.
guard_environment() {
  local v cmd="${1:-}"
  # psql exports PGSYSCONFDIR and PGLOCALEDIR (its compiled paths) to the
  # subprocess it starts with \!. The internal __dump command is that
  # subprocess: its parent (backup) already passed this guard, so only there
  # are the two tolerated, and they are unset before pg_dump runs.
  # Every top-level command still refuses them.
  # __dump is only valid as the child of `backup` in the SAME container: that
  # parent writes a random nonce to its private /tmp and exports it. A direct
  # `docker run <tools> __dump` has a fresh /tmp and is refused.
  if [[ "$cmd" == __dump ]]; then
    [[ -n "${SC_DUMP_NONCE:-}" && -s /tmp/dump.nonce && "$(cat /tmp/dump.nonce)" == "$SC_DUMP_NONCE" ]] ||
      die "__dump is internal to backup"
    unset PGSYSCONFDIR PGLOCALEDIR
  fi
  for v in $(compgen -e); do
    case "$v" in
      BACKUP_DATABASE_URL | RUNTIME_DATABASE_URL | MIGRATION_DATABASE_URL | RESTORE_DATABASE_URL | DATABASE_URL)
        die "refusing: $v is set in the environment (database credentials come on standard input)" ;;
      # Set by the postgres base image; not read by libpq.
      PGDATA | PG_MAJOR | PG_VERSION | PG_SHA256) ;;
      SSL_CERT_FILE | SSL_CERT_DIR | HTTP_PROXY | HTTPS_PROXY | ALL_PROXY | NO_PROXY | \
        http_proxy | https_proxy | all_proxy | no_proxy | AWS_* | PG*)
        die "refusing: $v is set in the environment (configuration injection)" ;;
    esac
  done
}
guard_environment "${1:-}"

case "${1:-help}" in
  backup) shift; cmd_backup "$@" ;;
  __dump) shift; cmd_dump "$@" ;;
  restore-check) shift; cmd_restore_check "$@" ;;
  role-check) shift; cmd_role_check "$@" ;;
  backup-ref-check) shift; cmd_backup_ref_check "$@" ;;
  verify-archive) shift; cmd_verify_archive "$@" ;;
  list-incomplete) shift; cmd_list_incomplete "$@" ;;
  fetch) shift; cmd_fetch "$@" ;;
  remote-config) shift; cmd_remote_config "$@" ;;
  *) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
