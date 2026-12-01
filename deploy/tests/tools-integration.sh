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
docker run --rm -v "$VOL:/remote" --entrypoint sh "$PG" -c 'mkdir -p /remote/bucket && chown -R 65534:65534 /remote' >/dev/null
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

echo "== signed backup in one snapshot"
ssh-keygen -q -t ed25519 -N '' -C sazejchytre-backup-staging -f "$W/sign" >/dev/null
printf 'sazejchytre-backup-staging namespaces="sazejchytre-backup" %s\n' "$(cut -d' ' -f1,2 "$W/sign.pub")" >"$W/allowed"
ssh-keygen -q -t ed25519 -N '' -C attacker -f "$W/attacker" >/dev/null
printf 'sazejchytre-backup-staging namespaces="sazejchytre-backup" %s\n' "$(cut -d' ' -f1,2 "$W/attacker.pub")" >"$W/allowed-attacker"
docker run --rm --entrypoint age-keygen "$TOOLS" 2>/dev/null >"$W/age.key"
AGE_PUB="$(grep -o 'age1[0-9a-z]*' "$W/age.key" | head -n 1)"
printf 'BACKUP_DATABASE_URL=%s\nAGE_RECIPIENT=%s\nR2_BACKUP_BUCKET=/remote/bucket\nBACKUP_PREFIX=staging\nRCLONE_CONFIG_BACKUP_TYPE=local\nBACKUP_SIGNING_KEY_STDIN=1\n' \
  "$(url backup_ro bkpw)" "$AGE_PUB" >"$W/backup.env"
backup() { docker run --rm -i --network "$NET" -v "$VOL:/remote" --env-file "$W/backup.env" --read-only --tmpfs /tmp:rw,size=32m --cap-drop ALL "$TOOLS" backup <"$1"; }
expect_pass "signed backup written" backup "$W/sign"
fetch() { # fetch the newest backup files into $W/<name>.*
  local stamp
  stamp="$(docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c 'ls /remote/bucket/staging | sed -n "s/\.dump\.age$//p" | sort | tail -n 1')"
  docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c "cd /remote/bucket/staging && tar -cf - $stamp.*" | tar -C "$W" -xf -
  printf '%s' "$stamp"
}
S1="$(fetch)"
grep -q '^table=public.payload_migrations ' "$W/$S1.manifest" && grep -q '^trigger=public.tips:tips_immutable_after_publication:O$' "$W/$S1.manifest" &&
  ok "manifest carries inventory (tables with counts, enabled triggers)" || ko "manifest inventory" "$(head -n 20 "$W/$S1.manifest")"
[[ -s "$W/$S1.manifest.sig" ]] && ok "manifest signature uploaded" || ko "manifest signature missing"

RV() { bash "$REPO/deploy/backup/restore-verify.sh" --environment staging --identity "$W/age.key" --tools-image "$TOOLS" "$@"; }
args=(--archive "$W/$S1.dump.age" --manifest "$W/$S1.manifest" --signature "$W/$S1.manifest.sig")
HEAD="$(sed -n 's/^migration_head=//p' "$W/$S1.manifest")"

echo "== restore-verify"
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

# Forged backup: an attacker with bucket access and the public age key makes
# its own archive and manifest and signs with its own key.
expect_pass "attacker-style backup written (signed with the attacker's key)" backup "$W/attacker"
S2="$(fetch)"
expect_fail "forged backup signed by another key refused" "does not verify" \
  RV --archive "$W/$S2.dump.age" --manifest "$W/$S2.manifest" --signature "$W/$S2.manifest.sig" --signers "$W/allowed"

echo "== integrity triggers"
psql_owner -c 'ALTER TABLE public.tips DISABLE TRIGGER tips_immutable_after_publication'
expect_pass "backup of a database with a disabled trigger written" backup "$W/sign"
S3="$(fetch)"
expect_fail "disabled integrity trigger refused at restore" "missing or not enabled|trigger is disabled" \
  RV --archive "$W/$S3.dump.age" --manifest "$W/$S3.manifest" --signature "$W/$S3.manifest.sig" --signers "$W/allowed"
psql_owner -c 'ALTER TABLE public.tips ENABLE TRIGGER tips_immutable_after_publication'

echo "== backup-ref-check and incomplete objects"
ref_env() { printf 'R2_BACKUP_BUCKET=/remote/bucket\nRCLONE_CONFIG_BACKUP_TYPE=local\nBACKUP_REF=%s\nMAX_BACKUP_AGE_MINUTES=%s\nBACKUP_ALLOWED_SIGNERS=%s\n' "$1" "$2" "$(base64 -w0 <"$3")" >"$W/ref.env"; }
refcheck() { docker run --rm -v "$VOL:/remote" --env-file "$W/ref.env" --read-only --tmpfs /tmp:rw,size=16m --cap-drop ALL "$TOOLS" backup-ref-check; }
ref_env "staging/$S1" 120 "$W/allowed"; expect_pass "signed recent backup reference accepted" refcheck
ref_env "staging/$S2" 120 "$W/allowed"; expect_fail "backup reference signed by another key refused" "does not verify" refcheck
ref_env "staging/20200101T000000Z" 120 "$W/allowed"; expect_fail "unknown backup reference refused" "manifest not found" refcheck
docker run --rm -v "$VOL:/remote" --entrypoint sh "$TOOLS" -c 'printf x > /remote/bucket/staging/20200101T000000Z.dump.age'
out="$(docker run --rm -v "$VOL:/remote" -e R2_BACKUP_BUCKET=/remote/bucket -e BACKUP_PREFIX=staging -e RCLONE_CONFIG_BACKUP_TYPE=local --read-only --tmpfs /tmp:rw,size=16m "$TOOLS" list-incomplete 2>&1)"
grep -q 'incomplete: staging/20200101T000000Z.dump.age' <<<"$out" && ok "archive without a signed manifest listed as incomplete" || ko "list-incomplete" "$out"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
