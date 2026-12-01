#!/usr/bin/env bash
# Integration test of the tools image against a real, disposable PostgreSQL
# with the application's real schema (migrator image). Needs Docker.
#
#   bash deploy/tests/tools-integration.sh <tools image> <migrator image>
#
# Covers: role-check (separated roles pass; owner-as-runtime, member-of-
# migrator and same-role fail), snapshot-consistent signed backup to a local
# rclone remote, restore-verify (signed: pass; unsigned, wrong signer,
# tampered archive, forged archive, edited manifest, disabled integrity
# trigger: fail), backup-ref-check and list-incomplete. No real service, no
# real data; everything is removed at the end.
set -uo pipefail
TOOLS="${1:?tools image}"
MIGRATOR="${2:?migrator image}"
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
export MSYS_NO_PATHCONV=1
ID="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
NET="sc-ti-net-$ID" DB="sc-ti-db-$ID" VOL="sc-ti-vol-$ID"
W="$(mktemp -d)"
PG=postgres:17-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
PASS=0 FAIL=0
cleanup() { docker rm -f "$DB" >/dev/null 2>&1; docker network rm "$NET" >/dev/null 2>&1; docker volume rm "$VOL" >/dev/null 2>&1; rm -rf "$W"; }
trap cleanup EXIT
ok() { PASS=$((PASS + 1)); echo "PASS  $1"; }
ko() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; [[ -n "${2:-}" ]] && printf '%s\n' "$2" | tail -n 15 | sed 's/^/      /'; }
expect_pass() { local name="$1"; shift; local out; if out="$("$@" 2>&1)"; then ok "$name"; else ko "$name" "$out"; fi; }
expect_fail() { local name="$1" pat="$2"; shift 2; local out; if out="$("$@" 2>&1)"; then ko "$name (unexpectedly succeeded)" "$out"; elif grep -Eq "$pat" <<<"$out"; then ok "$name"; else ko "$name (wrong reason)" "$out"; fi; }
psql_owner() { docker exec -i "$DB" psql -X -q -v ON_ERROR_STOP=1 -U sc_owner -d app "$@"; }
url() { printf 'postgresql://%s:%s@%s:5432/app?sslmode=disable' "$1" "$2" "$DB"; }
tools() { docker run --rm --network "$NET" --read-only --tmpfs /tmp:rw,size=16m --cap-drop ALL "$@"; }

echo "== disposable database with the real schema"
docker network create "$NET" >/dev/null
docker volume create "$VOL" >/dev/null
docker run --rm -v "$VOL:/remote" --entrypoint sh "$PG" -c 'mkdir -p /remote/sc-staging-backups && chown -R 65534:65534 /remote' >/dev/null
docker run -d --name "$DB" --network "$NET" -e POSTGRES_USER=sc_owner -e POSTGRES_PASSWORD=ownerpw -e POSTGRES_DB=postgres \
  --tmpfs /var/lib/postgresql/data:rw,size=512m --memory 512m "$PG" >/dev/null
for _ in $(seq 1 60); do docker exec "$DB" pg_isready -U sc_owner >/dev/null 2>&1 && break; sleep 1; done; sleep 2
docker exec -i "$DB" psql -X -q -v ON_ERROR_STOP=1 -U sc_owner -d postgres <<'SQL'
CREATE ROLE sc_migrator LOGIN PASSWORD 'migpw' NOSUPERUSER NOCREATEROLE NOCREATEDB;
CREATE DATABASE app OWNER sc_migrator TEMPLATE template0;
CREATE ROLE sc_runtime LOGIN PASSWORD 'runpw' NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
CREATE ROLE sc_member LOGIN PASSWORD 'mempw' IN ROLE sc_migrator;
CREATE ROLE backup_ro LOGIN PASSWORD 'bkpw';
SQL
docker exec -i "$DB" psql -X -q -v ON_ERROR_STOP=1 -U sc_owner -d app -c 'ALTER SCHEMA public OWNER TO sc_migrator'
docker run --rm --network "$NET" --env-file "$REPO/deploy/smoke/smoke.env" -e DATABASE_URL="$(url sc_migrator migpw)" \
  --read-only --tmpfs /tmp:rw,size=64m "$MIGRATOR" >"$W/migrate.log" 2>&1 || { cat "$W/migrate.log"; exit 1; }
grep -q 'better-auth migrations applied' "$W/migrate.log" && ok "real migrations applied as the migration role" || ko "migrations" "$(tail -n 20 "$W/migrate.log")"
psql_owner <<'SQL'
GRANT USAGE ON SCHEMA public, auth TO sc_runtime, backup_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, auth TO sc_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, auth TO sc_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA public, auth TO backup_ro;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public, auth TO backup_ro;
SQL


echo "== migrate:status verdict on the real Payload output"
eval "$(sed -n '/^migrate_status_verdict() {$/,/^}$/p' "$REPO/deploy/deploy.sh")"
status_out() { docker run --rm --network "$NET" --env-file "$REPO/deploy/smoke/smoke.env" -e DATABASE_URL="$(url sc_migrator migpw)" \
  --read-only --tmpfs /tmp:rw,size=64m "$MIGRATOR" node node_modules/payload/bin.js migrate:status 2>&1; }
out="$(status_out)"; migrate_status_verdict <<<"$out"; rc=$?
[[ $rc == 0 ]] && ok "fully migrated database: verdict clean" || ko "verdict on a fully migrated database ($rc)" "$out"
psql_owner -c "CREATE TABLE public.sc_ti_saved AS SELECT * FROM public.payload_migrations WHERE name = (SELECT max(name) FROM public.payload_migrations); DELETE FROM public.payload_migrations WHERE name = (SELECT name FROM public.sc_ti_saved)" >/dev/null
out="$(status_out)"; migrate_status_verdict <<<"$out"; rc=$?
[[ $rc == 1 ]] && ok "one migration not recorded: verdict pending" || ko "verdict with a pending migration ($rc)" "$out"
psql_owner -c "INSERT INTO public.payload_migrations SELECT * FROM public.sc_ti_saved; DROP TABLE public.sc_ti_saved" >/dev/null
out="$(status_out)"; migrate_status_verdict <<<"$out"; rc=$?
[[ $rc == 0 ]] && ok "record restored: verdict clean again" || ko "verdict after restoring the record ($rc)" "$out"
printf 'WARN: No email adapter provided.\n' | migrate_status_verdict; rc=$?
[[ $rc == 2 ]] && ok "log lines alone are unreadable, not clean" || ko "verdict on log lines alone ($rc)"

echo "== role-check"
printf 'RUNTIME_DATABASE_URL=%s\nMIGRATION_DATABASE_URL=%s\n' "$(url sc_runtime runpw)" "$(url sc_migrator migpw)" >"$W/roles-ok.env"
expect_pass "separated runtime and migration roles accepted" tools --env-file "$W/roles-ok.env" "$TOOLS" role-check
printf 'RUNTIME_DATABASE_URL=%s\nMIGRATION_DATABASE_URL=%s\n' "$(url sc_migrator migpw)" "$(url sc_migrator migpw)" >"$W/roles-same.env"
expect_fail "runtime = migration role (schema owner) refused" "owns no table|same role" tools --env-file "$W/roles-same.env" "$TOOLS" role-check
printf 'RUNTIME_DATABASE_URL=%s\nMIGRATION_DATABASE_URL=%s\n' "$(url sc_member mempw)" "$(url sc_migrator migpw)" >"$W/roles-member.env"
expect_fail "runtime that is a member of the migration role refused" "owns no table|member of the migration role" tools --env-file "$W/roles-member.env" "$TOOLS" role-check
# M4: NOINHERIT membership still allows SET ROLE, so it counts.
psql_owner <<'SQL'
CREATE ROLE sc_tableowner NOLOGIN;
CREATE TABLE public.sc_probe (id int);
ALTER TABLE public.sc_probe OWNER TO sc_tableowner;
CREATE ROLE sc_noinherit LOGIN PASSWORD 'nipw' NOINHERIT IN ROLE sc_tableowner;
CREATE ROLE sc_srr LOGIN PASSWORD 'srrpw';
GRANT SET ON PARAMETER session_replication_role TO sc_srr;
GRANT USAGE ON SCHEMA public, auth TO sc_noinherit, sc_srr;
SQL
printf 'RUNTIME_DATABASE_URL=%s\nMIGRATION_DATABASE_URL=%s\n' "$(url sc_noinherit nipw)" "$(url sc_migrator migpw)" >"$W/roles-noinherit.env"
expect_fail "M4 runtime with NOINHERIT membership in a table owner refused" "owns no table" tools --env-file "$W/roles-noinherit.env" "$TOOLS" role-check
printf 'RUNTIME_DATABASE_URL=%s\nMIGRATION_DATABASE_URL=%s\n' "$(url sc_srr srrpw)" "$(url sc_migrator migpw)" >"$W/roles-srr.env"
expect_fail "M4 runtime allowed to SET session_replication_role refused" "session_replication_role" tools --env-file "$W/roles-srr.env" "$TOOLS" role-check
psql_owner <<'SQL'
DROP TABLE public.sc_probe;
REVOKE USAGE ON SCHEMA public, auth FROM sc_noinherit, sc_srr;
REVOKE SET ON PARAMETER session_replication_role FROM sc_srr;
DROP ROLE sc_noinherit; DROP ROLE sc_srr; DROP ROLE sc_tableowner;
SQL
printf 'RUNTIME_DATABASE_URL=%s\nROLE_CHECK_MIGRATION=1\n' "$(url sc_runtime runpw)" >"$W/roles-nomig.env"
expect_fail "M1 migration requested without a migration credential refused" "MIGRATION_DATABASE_URL is not set" tools --env-file "$W/roles-nomig.env" "$TOOLS" role-check

echo "== H1: no database password on any command line"
# psql's own argv, read by a \! child from /proc/<psql>/cmdline, with the URL
# exactly as the tools build it. Real libpq must still connect (passfile).
psql_owner -c "ALTER ROLE sc_runtime PASSWORD 'run@pw'" >/dev/null
h1="$(tools -e U="$(url sc_runtime 'run%40pw')" --entrypoint bash "$TOOLS" -c '
  die() { echo "die: $*"; exit 1; }
  eval "$(sed -n "/^pg_url() {\$/,/^}\$/p" /usr/local/bin/sc-backup-tool)"
  u="$(pg_url "$U" t)" || exit 1
  psql "$u" -XAtq -c "\\! tr \"\\0\" \" \" </proc/\$PPID/cmdline" 2>&1' 2>&1)"
psql_owner -c "ALTER ROLE sc_runtime PASSWORD 'runpw'" >/dev/null
grep -q 'passfile=' <<<"$h1" && ! grep -q 'run@pw\|run%40pw' <<<"$h1" && ok "H1 psql argv carries a passfile, not the password" || ko "H1 argv" "$h1"

echo "== signed backup in one snapshot"
ssh-keygen -q -t ed25519 -N '' -C sazejchytre-backup-staging -f "$W/sign" >/dev/null
printf 'sazejchytre-backup-staging namespaces="sazejchytre-backup" %s\n' "$(cut -d' ' -f1,2 "$W/sign.pub")" >"$W/allowed"
ssh-keygen -q -t ed25519 -N '' -C attacker -f "$W/attacker" >/dev/null
printf 'sazejchytre-backup-staging namespaces="sazejchytre-backup" %s\n' "$(cut -d' ' -f1,2 "$W/attacker.pub")" >"$W/allowed-attacker"
docker run --rm --entrypoint age-keygen "$TOOLS" 2>/dev/null >"$W/age.key"
AGE_PUB="$(grep -o 'age1[0-9a-z]*' "$W/age.key" | head -n 1)"

# Test remote (B7): the only way the tools image accepts a local directory.
ACCT=0123456789abcdef0123456789abcdef
BUCKET=sc-staging-backups
MARK=TESTMARK-credential-value-must-never-be-printed
common() { printf 'R2_BACKUP_ACCOUNT_ID=%s\nR2_BACKUP_JURISDICTION=eu\nR2_BACKUP_BUCKET=%s\nSC_BACKUP_TEST_REMOTE=1\nRCLONE_CONFIG_BACKUP_TYPE=local\nSC_BACKUP_TEST_ROOT=/remote\n' "$ACCT" "$BUCKET"; }
writer_pair() { printf 'R2_BACKUP_ACCESS_KEY_ID=writer-id-%s\nR2_BACKUP_SECRET_ACCESS_KEY=writer-secret-%s\n' "$MARK" "$MARK"; }
reader_pair() { printf 'R2_BACKUP_READ_ACCESS_KEY_ID=reader-id-%s\nR2_BACKUP_READ_SECRET_ACCESS_KEY=reader-secret-%s\n' "$MARK" "$MARK"; }
{ common; writer_pair; printf 'BACKUP_DATABASE_URL=%s\nAGE_RECIPIENT=%s\nBACKUP_PREFIX=staging\nBACKUP_SIGNING_KEY_STDIN=1\n' "$(url backup_ro bkpw)" "$AGE_PUB"; } >"$W/backup.env"
{ common; reader_pair; } >"$W/reader.env"
{ common; writer_pair; } >"$W/writer-only.env"
backup() { docker run --rm -i --network "$NET" -v "$VOL:/remote" --env-file "$W/backup.env" --read-only --tmpfs /tmp:rw,size=32m --cap-drop ALL "$TOOLS" backup <"$1"; }
tc() { docker run --rm -v "$VOL:/remote" --read-only --tmpfs /tmp:rw,size=16m --tmpfs /work:rw,size=64m,uid=65534,gid=65534 --cap-drop ALL "$@"; }
expect_pass "signed backup written (writer credentials)" backup "$W/sign"
BASE="/remote/$BUCKET/staging"
fetch() { # the newest backup files into $W/<stamp>.*
  local stamp
  stamp="$(docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c "ls $BASE | sed -n 's/\.dump\.age\$//p' | sort | tail -n 1")"
  docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c "cd $BASE && tar -cf - $stamp.*" | tar -C "$W" -xf -
  printf '%s' "$stamp"
}
S1="$(fetch)"
grep -q '^table=public.payload_migrations ' "$W/$S1.manifest" && grep -q '^trigger=public.tips:tips_immutable_after_publication:O$' "$W/$S1.manifest" &&
  ok "manifest carries inventory (tables with counts, enabled triggers)" || ko "manifest inventory" "$(head -n 20 "$W/$S1.manifest")"
[[ -s "$W/$S1.manifest.sig" ]] && ok "manifest signature uploaded" || ko "manifest signature missing"

RV() { bash "$REPO/deploy/backup/restore-verify.sh" --environment staging --identity "$W/age.key" --tools-image "$TOOLS" "$@"; }
args=(--archive "$W/$S1.dump.age" --manifest "$W/$S1.manifest" --signature "$W/$S1.manifest.sig")
HEAD="$(sed -n 's/^migration_head=//p' "$W/$S1.manifest")"

echo "== restore-verify (B14: F9 controls unchanged)"
expect_pass "signed, complete backup restores and matches its inventory" RV "${args[@]}" --signers "$W/allowed" --expected-migration-head "$HEAD"
expect_fail "missing signature refused" "signed manifest is required" RV --archive "$W/$S1.dump.age" --manifest "$W/$S1.manifest" --signers "$W/allowed"
expect_fail "manifest verified against another signer refused" "does not verify" RV "${args[@]}" --signers "$W/allowed-attacker"
expect_fail "unexpected migration head refused" "migration head" RV "${args[@]}" --signers "$W/allowed" --expected-migration-head 20990101_000000_other
cp "$W/$S1.dump.age" "$W/tampered.dump.age"; printf 'x' | dd of="$W/tampered.dump.age" bs=1 seek=200 conv=notrunc 2>/dev/null
expect_fail "tampered archive refused" "checksum does not match" RV --archive "$W/tampered.dump.age" --manifest "$W/$S1.manifest" --signature "$W/$S1.manifest.sig" --signers "$W/allowed"
sed 's/^\(table=public.payload_migrations \)\([0-9]*\)$/\199/' "$W/$S1.manifest" >"$W/edited.manifest"
expect_fail "edited inventory (unsigned) refused by the inventory comparison" "differs from the backup's inventory" \
  RV --archive "$W/$S1.dump.age" --manifest "$W/edited.manifest" --allow-unsigned
expect_fail "edited manifest with the original signature refused" "does not verify" \
  RV --archive "$W/$S1.dump.age" --manifest "$W/edited.manifest" --signature "$W/$S1.manifest.sig" --signers "$W/allowed"
expect_pass "attacker-style backup written (signed with the attacker's key)" backup "$W/attacker"
S2="$(fetch)"
expect_fail "forged backup signed by another key refused" "does not verify" \
  RV --archive "$W/$S2.dump.age" --manifest "$W/$S2.manifest" --signature "$W/$S2.manifest.sig" --signers "$W/allowed"

echo "== B11: restore downloads with the reader credentials only"
mkdir -p "$W/wrap"; REAL_DOCKER="$(command -v docker)"; export REAL_DOCKER LOG="$W/docker-calls.log"
cat >"$W/wrap/docker" <<'WRAP'
#!/usr/bin/env bash
{ printf 'ARGS'; printf ' %q' "$@"; echo; prev=""; for a in "$@"; do [[ "$prev" == --env-file ]] && { echo "ENVFILE $a"; cat "$a"; }; prev="$a"; done; } >>"$LOG"
exec "$REAL_DOCKER" "$@"
WRAP
chmod +x "$W/wrap/docker"
out="$(PATH="$W/wrap:$PATH" RESTORE_TEST_VOLUME="$VOL" RV --fetch "staging/$S1" --reader-env "$W/reader.env" --signers "$W/allowed" --expected-migration-head "$HEAD" 2>&1)"
grep -q 'restore-check ok' <<<"$out" && grep -q 'fetched staging/' <<<"$out" && ok "fetch with the reader pair, then verified restore" || ko "restore via fetch" "$out"
grep -q 'reader-id-' "$LOG" && ok "B11 control: the call log captures env files" || ko "B11 control" "$(head -n 5 "$LOG")"
grep -Eq 'R2_BACKUP_ACCESS_KEY_ID|R2_BACKUP_SECRET_ACCESS_KEY|writer-(id|secret)-' "$LOG" && ko "B11 writer credentials reached a container" || ok "B11 no container received writer credentials"
expect_fail "B11 reader env containing the writer pair refused" "contains the writer credentials" \
  env RESTORE_TEST_VOLUME="$VOL" bash "$REPO/deploy/backup/restore-verify.sh" --environment staging --identity "$W/age.key" --tools-image "$TOOLS" \
  --fetch "staging/$S1" --reader-env "$W/backup.env" --signers "$W/allowed"
expect_fail "test remote in a reader env refused without an explicit test volume" "rclone or test settings" \
  RV --fetch "staging/$S1" --reader-env "$W/reader.env" --signers "$W/allowed"

echo "== integrity triggers"
psql_owner -c 'ALTER TABLE public.tips DISABLE TRIGGER tips_immutable_after_publication'
expect_pass "backup of a database with a disabled trigger written" backup "$W/sign"
S3="$(fetch)"
expect_fail "disabled integrity trigger refused at restore" "missing or not enabled|trigger is disabled" \
  RV --archive "$W/$S3.dump.age" --manifest "$W/$S3.manifest" --signature "$W/$S3.manifest.sig" --signers "$W/allowed"
psql_owner -c 'ALTER TABLE public.tips ENABLE TRIGGER tips_immutable_after_publication'

echo "== backup-ref-check: signature, real SHA-256, provider time"
SIGNERS64="$(base64 -w0 <"$W/allowed")"
refcheck() { tc --env-file "$W/reader.env" -e BACKUP_REF="$1" -e MAX_BACKUP_AGE_MINUTES="${2:-120}" -e BACKUP_ALLOWED_SIGNERS="${3:-$SIGNERS64}" "$TOOLS" backup-ref-check; }
expect_pass "signed recent backup reference accepted (reader)" refcheck "staging/$S1"
expect_fail "backup reference signed by another key refused" "does not verify" refcheck "staging/$S2"
expect_fail "unknown backup reference refused" "manifest not found" refcheck "staging/20200101T000000Z"
out="$(tc --env-file "$W/reader.env" -e BACKUP_REF="staging/$S1" -e BACKUP_ALLOWED_SIGNERS="$SIGNERS64" -e VERIFIER_PREV_RECORD_SHA256=abc123 "$TOOLS" verify-archive 2>&1)"
rec="$(sed -n 's/^record \(.*\) record_sha256=[0-9a-f]*$/\1/p' <<<"$out")"; rsha="$(sed -n 's/.* record_sha256=\([0-9a-f]*\)$/\1/p' <<<"$out")"
[[ -n "$rec" && "$(printf '%s' "$rec" | sha256sum | cut -d' ' -f1)" == "$rsha" ]] && grep -q 'prev=abc123' <<<"$rec" &&
  grep -q "sha256=$(sha256sum "$W/$S1.dump.age" | cut -d' ' -f1)" <<<"$rec" && ok "verify-archive: recomputed SHA-256 and hash-chained record" || ko "verify-archive record" "$out"
# Same size, different bytes: only a real SHA-256 notices (size check alone would pass).
docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c "cp $BASE/$S1.dump.age /tmp/a && printf 'x' | dd of=/tmp/a bs=1 seek=300 conv=notrunc 2>/dev/null && cat /tmp/a > $BASE/$S1.dump.age" >/dev/null
expect_fail "archive altered in the bucket (same size) refused by its real SHA-256" "SHA-256 differs" refcheck "staging/$S1"
docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c "touch -d '2020-01-01 00:00:00' $BASE/$S3.manifest" >/dev/null
expect_fail "provider time disagreeing with the declared time refused" "provider time of the manifest disagrees" refcheck "staging/$S3"

echo "== B1-B6, B9, B10, B12, B15: remote configuration"
B15="$W/b15.log"; : >"$B15"
rc() { tc "$@" "$TOOLS" remote-config "${ROLE:-reader}" 2>&1 | tee -a "$B15"; return "${PIPESTATUS[0]}"; }
cfg_ok() { local name="$1" pat="$2"; shift 2; local out; if out="$(rc "$@")" && grep -Eq "$pat" <<<"$out"; then ok "$name"; else ko "$name" "$out"; fi; }
cfg_fail() { local name="$1" pat="$2"; shift 2; local out; if out="$(rc "$@")"; then ko "$name (unexpectedly accepted)" "$out"; elif grep -Eq "$pat" <<<"$out"; then ok "$name"; else ko "$name (wrong reason)" "$out"; fi; }
P=(-e BACKUP_PREFIX=staging)
cfg_ok "B1 jurisdiction eu: endpoint with .eu." "endpoint=https://$ACCT\.eu\.r2\.cloudflarestorage\.com " --env-file "$W/reader.env" "${P[@]}"
cfg_ok "B2 jurisdiction default: endpoint without .eu." "endpoint=https://$ACCT\.r2\.cloudflarestorage\.com " --env-file "$W/reader.env" -e R2_BACKUP_JURISDICTION=default "${P[@]}"
for j in fedramp EU " eu" "eu " ""; do cfg_fail "B3 jurisdiction '$j' refused" "R2_BACKUP_JURISDICTION must be" --env-file "$W/reader.env" -e "R2_BACKUP_JURISDICTION=$j" "${P[@]}"; done
grep -v '^R2_BACKUP_JURISDICTION=' "$W/reader.env" >"$W/nojur.env"
cfg_fail "B3 missing jurisdiction refused" "R2_BACKUP_JURISDICTION must be" --env-file "$W/nojur.env" "${P[@]}"
for a in 0123456789ABCDEF0123456789ABCDEF 0123456789abcdef0123456789abcde 0123456789abcdef0123456789abcdef0 ci "0123456789abcdef0123456789abcde." \
  "0123456789abcdef0123456789abcd/x" "0123456789abcdef0123456789abcd@x" "0123456789abcdef0123456789abcd:x" "0123456789abcdef 123456789abcdef"; do
  cfg_fail "B4 account id '$a' refused" "R2_BACKUP_ACCOUNT_ID must be" --env-file "$W/reader.env" -e "R2_BACKUP_ACCOUNT_ID=$a" "${P[@]}"
done
cfg_fail "B5 RCLONE_CONFIG_BACKUP_TYPE=s3 refused even with the test switch" "must be RCLONE_CONFIG_BACKUP_TYPE=local" --env-file "$W/reader.env" -e RCLONE_CONFIG_BACKUP_TYPE=s3 "${P[@]}"
cfg_fail "B5 foreign rclone setting refused" "foreign rclone configuration" --env-file "$W/reader.env" -e RCLONE_CONFIG_BACKUP_ENDPOINT=https://elsewhere.invalid "${P[@]}"
cfg_fail "B5 RCLONE_CONFIG path refused" "foreign rclone configuration" --env-file "$W/reader.env" -e RCLONE_CONFIG=/tmp/x "${P[@]}"
grep -v '^SC_BACKUP_TEST_REMOTE=' "$W/reader.env" >"$W/notest.env"
cfg_fail "B6 local remote without SC_BACKUP_TEST_REMOTE refused" "foreign rclone configuration" --env-file "$W/notest.env" "${P[@]}"
cfg_fail "B6 SC_BACKUP_TEST_REMOTE other than 1 refused" "may only be 1" --env-file "$W/reader.env" -e SC_BACKUP_TEST_REMOTE=true "${P[@]}"
for root in /etc /remote/../etc /remote/x/../../etc /; do
  cfg_fail "B7 test root '$root' outside /remote refused" "must be a path under /remote" --env-file "$W/reader.env" -e "SC_BACKUP_TEST_ROOT=$root" "${P[@]}"
done
for inj in PGOPTIONS=-csession_replication_role=replica PGSSLMODE=disable PGHOST=elsewhere.invalid PGSYSCONFDIR=/tmp/evil \
  PGLOCALEDIR=/tmp/evil SSL_CERT_FILE=/tmp/evil.pem HTTPS_PROXY=http://proxy.invalid:3128 AWS_ENDPOINT_URL=https://elsewhere.invalid; do
  cfg_fail "injection guard: ${inj%%=*} refused" "configuration injection" --env-file "$W/reader.env" -e "$inj" "${P[@]}"
done
# __dump runs only as the child of backup in the same container (nonce in its
# private /tmp); called directly it is refused, whatever it is given.
expect_fail "__dump called directly refused" "internal to backup" \
  tc --env-file "$W/reader.env" -e PGSYSCONFDIR=/tmp/evil "$TOOLS" __dump
expect_fail "__dump called directly with a guessed nonce refused" "internal to backup" \
  tc --env-file "$W/reader.env" -e SC_DUMP_NONCE=00112233445566778899aabbccddeeff "$TOOLS" __dump
cfg_fail "B12 bucket of another environment refused" "does not belong to the staging environment" --env-file "$W/reader.env" -e R2_BACKUP_BUCKET=sc-production-backups "${P[@]}"
cfg_fail "B12 invalid bucket name refused" "not a valid bucket name" --env-file "$W/reader.env" -e R2_BACKUP_BUCKET=SC_Staging_Backups "${P[@]}"
cfg_fail "B9 reader role without the reader pair (writer only) refused" "reader credentials" --env-file "$W/writer-only.env" "${P[@]}"
ROLE=writer cfg_fail "B10 writer role without the writer pair refused" "writer credentials" --env-file "$W/reader.env" "${P[@]}"
expect_fail "B9 backup-ref-check with only the writer pair refused" "reader credentials" \
  tc --env-file "$W/writer-only.env" -e BACKUP_REF="staging/$S2" -e MAX_BACKUP_AGE_MINUTES=120 -e BACKUP_ALLOWED_SIGNERS="$SIGNERS64" "$TOOLS" backup-ref-check
expect_fail "B9 list-incomplete with only the writer pair refused" "reader credentials" tc --env-file "$W/writer-only.env" "${P[@]}" "$TOOLS" list-incomplete
{ common; reader_pair; printf 'BACKUP_DATABASE_URL=%s\nAGE_RECIPIENT=%s\nBACKUP_PREFIX=staging\n' "$(url backup_ro bkpw)" "$AGE_PUB"; } >"$W/backup-reader-only.env"
expect_fail "B10 backup with only the reader pair refused" "writer credentials" \
  docker run --rm --network "$NET" -v "$VOL:/remote" --env-file "$W/backup-reader-only.env" --read-only --tmpfs /tmp:rw,size=32m --cap-drop ALL "$TOOLS" backup
grep -q "$MARK" "$B15" && ko "B15 a credential value appeared in an error message" "$(grep "$MARK" "$B15" | head -n 3)" || ok "B15 no credential value in any configuration message"

echo "== B13: incomplete objects"
docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c "printf 'secret-content-x' > $BASE/20200101T000000Z.dump.age"
out="$(tc --env-file "$W/reader.env" "${P[@]}" "$TOOLS" list-incomplete 2>&1)"; code=$?
[[ $code -ne 0 ]] && grep -q 'incomplete: staging/20200101T000000Z.dump.age' <<<"$out" && ! grep -q 'secret-content' <<<"$out" &&
  ok "B13 incomplete archive: non-zero exit ($code), key listed, no content" || ko "B13 list-incomplete" "exit=$code $out"

echo "== image environment"
envkeys="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$TOOLS" | cut -d= -f1)"
grep -Eq '^(RCLONE_|SC_BACKUP_TEST_)' <<<"$envkeys" && ko "tools image defines rclone or test settings" "$envkeys" || ok "tools image defines no rclone or test settings"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
