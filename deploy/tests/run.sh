#!/usr/bin/env bash
# Regression tests for deploy/deploy.sh, deploy/cron/run-job.sh and
# deploy/backup/backup.sh against stub docker/gh/ss/curl (deploy/tests/stubs).
#
#   bash deploy/tests/run.sh            # needs Docker; runs in debian:trixie-slim
#   bash deploy/tests/run.sh --inside   # inside any Linux with bash + util-linux
#
# Each test names the review finding it reproduces. A test passes only when
# the original failure is now refused (or the correct state results).
set -uo pipefail

if [[ "${1:-}" != --inside ]]; then
  repo="$(cd "$(dirname "$0")/../.." && (pwd -W 2>/dev/null || pwd))"
  MSYS_NO_PATHCONV=1 exec docker run --rm --network none -v "$repo:/repo:ro" \
    debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 \
    bash -c "REPO=/repo bash /repo/deploy/tests/run.sh --inside"
fi

REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
E="$T/env"
export FAKE="$T/fake"
export PATH="$T/stubs:$PATH"
mkdir -p "$T/stubs" && cp "$REPO"/deploy/tests/stubs/* "$T/stubs/" && chmod +x "$T/stubs"/*
export GH="$T/stubs/gh"
PASS=0 FAIL=0
IDENT="https://github.com/sazejchytre/sazejchytre-web/.github/workflows/image.yml@refs/heads/rebuild/v2"
REPO_IMG=ghcr.io/sazejchytre/sazejchytre-web
TOOLS_IMG=ghcr.io/sazejchytre/sazejchytre-backup
SECRET_MARK=sk_test_SECRETVALUE_must_never_be_printed

sha_of() { printf '%s' "$1" | sha256sum | cut -c1-40; }
hex_of() { printf '%s' "$1" | sha256sum | cut -c1-64; }

new_env() { # new_env <staging|production>
  rm -rf "$E" "$FAKE"; mkdir -p "$E" "$FAKE"/att "$FAKE"/runs "$FAKE"/approvals "$FAKE"/tags "$FAKE"/registry
  export ENVN="$1"
  cp "$REPO/deploy/deploy.sh" "$REPO/deploy/compose.yml" $E/
  mkdir -p $E/cron $E/backup
  cp "$REPO/deploy/cron/run-job.sh" $E/cron/; cp "$REPO/deploy/backup/backup.sh" $E/backup/
  sed -e 's/^MIN_FREE_DISK_MB=.*//' -e 's/^HEALTH_TIMEOUT_SECONDS=.*/HEALTH_TIMEOUT_SECONDS=9/' \
    "$REPO/deploy/environments/$1.conf" >$E/deploy.conf
  printf 'MIN_FREE_DISK_MB=1\n' >>$E/deploy.conf
  # Rootless isolation as on the server: own user, own socket, dir mode 700.
  sed -i "s/^DEPLOY_USER=.*/DEPLOY_USER=$(id -un)/" $E/deploy.conf
  chmod 700 $E
  export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
  cat >$E/app.env <<EOF
NEXT_PUBLIC_SERVER_URL=https://$1.example.invalid
STRIPE_SECRET_KEY=$SECRET_MARK
DATABASE_URL=postgresql://sc_runtime:pw@db.invalid:5432/app?sslmode=require
CRON_SECRET=test-cron-secret-0123456789abcdef0123456789
EOF
  chmod 600 $E/app.env
}

# publish <sha> [kind-overrides...]: what a trusted image.yml run would leave
# behind: three digests, provenance for each, one signed release record, a
# successful CI run and publishing run (+ production approval). The first
# release of an environment uses runs 1000/2000 (the F1/F2 tests edit them);
# every further release gets its own run ids.
publish() {
  local sha="$1" env="${2:-$ENVN}" app mig tools ci=1000 run=2000 n
  if [[ -e "$FAKE/runs/1000" ]]; then
    n="$(find "$FAKE/runs" -type f | wc -l)"
    ci=$((1000 + n)); run=$((2000 + n))
  fi
  app="$(hex_of "$sha-$env-app")"; mig="$(hex_of "$sha-$env-mig")"; tools="$(hex_of "$sha-$env-tools")"
  echo "sha256:$app" >"$FAKE/tags/$sha-$env"
  for h in "$app" "$mig" "$tools"; do
    echo "$env" >"$FAKE/registry/$h.env"; echo "https://$env.example.invalid" >"$FAKE/registry/$h.url"
    printf 'identity=%s\nref=refs/heads/rebuild/v2\nsha=%s\nout=https://slsa.dev/provenance/v1\n' "$IDENT" "$sha" >"$FAKE/att/$h.prov"
  done
  printf 'identity=%s\nref=refs/heads/rebuild/v2\nsha=%s\nout=%s\t%s\tsha256:%s\tsha256:%s\tsha256:%s\t%s\t%s\n' \
    "$IDENT" "$sha" "$env" "$sha" "$app" "$mig" "$tools" "$ci" "$run" >"$FAKE/att/$app.release"
  printf '.github/workflows/ci.yml\t%s\tcompleted\tsuccess\n' "$sha" >"$FAKE/runs/$ci"
  local event=push; [[ "$env" == production ]] && event=workflow_dispatch
  printf '.github/workflows/image.yml\t%s\trebuild/v2\t%s\tcompleted\tsuccess\n' "$sha" "$event" >"$FAKE/runs/$run"
  echo true >"$FAKE/approvals/$run"
}
app_hex() { hex_of "$1-$ENVN-app"; }

D() { (cd $E && ./deploy.sh "$@") 2>&1; }
ok() { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
ko() { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; printf '      %s\n' "${2:-}" | head -n 20; }
expect_refused() { # expect_refused <name> <pattern> <output>
  if grep -q 'ERROR' <<<"$3" && grep -Eq "$2" <<<"$3"; then ok "$1"; else ko "$1" "$3"; fi
}
expect_ok() { # expect_ok <name> <pattern> <output>
  if ! grep -q 'ERROR' <<<"$3" && grep -Eq "$2" <<<"$3"; then ok "$1"; else ko "$1" "$3"; fi
}
no_secret() { grep -q "$SECRET_MARK\|sk_live_TESTFAKE" <<<"$2" && ko "$1: secret value printed" || ok "$1: no secret value in output"; }

SHA_A="$(sha_of A)"; SHA_B="$(sha_of B)"; SHA_C="$(sha_of C)"; SHA_D="$(sha_of D)"

echo "== F1 provenance"
new_env staging; publish "$SHA_A"
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_ok "F1 baseline: attested, CI-passed release accepted" "release accepted" "$out"
no_secret "F1 baseline" "$out"

new_env staging; publish "$SHA_A"; rm -f $FAKE/att/*.release $FAKE/att/*.prov
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F1 forged: correctly labelled image without attestation refused" "no valid build provenance" "$out"

new_env staging; publish "$SHA_A"; sed -i 's#@refs/heads/rebuild/v2#@refs/heads/attacker#; s#^ref=.*#ref=refs/heads/attacker#' $FAKE/att/*
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F1 attestation signed by image.yml on another branch refused" "no valid build provenance" "$out"

new_env staging; publish "$SHA_A"; sed -i "s#^sha=.*#sha=$SHA_B#" $FAKE/att/*
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F1 attestation for another commit refused" "no valid build provenance" "$out"

new_env staging; publish "$SHA_A"; sed -i 's#out=staging#out=production#' "$FAKE/att/$(app_hex "$SHA_A").release"
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F1 release record for another environment refused" "release record is for environment" "$out"

new_env staging; publish "$SHA_A"; rm -f "$FAKE/att/$(hex_of "$SHA_A-staging-tools").prov"
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F1 tools image without provenance refused" "provenance for the tools image" "$out"

new_env staging; publish "$SHA_A"; echo "sha256:$(hex_of other)" >"$FAKE/tags/$SHA_A-staging"; cp "$FAKE/registry/$(app_hex "$SHA_A").env" "$FAKE/registry/$(hex_of other).env"
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F1/F7 mutated tag pointing at an unattested digest refused" "no valid build provenance" "$out"

new_env production; publish "$SHA_A"; echo false >$FAKE/approvals/2000; printf 'DATABASE_URL=x\n' >/dev/null
out="$(D deploy "$SHA_A-production" --no-migrate --confirm "$SHA_A-production")"; expect_refused "F1 production release without recorded approval refused" "no recorded approval" "$out"
echo true >$FAKE/approvals/2000
out="$(D deploy "$SHA_A-production" --no-migrate --confirm "$SHA_A-production")"; expect_ok "F1 production release with approval accepted" "release accepted" "$out"

new_env production; publish "$SHA_A"; sed -i 's#workflow_dispatch#push#' $FAKE/runs/2000
out="$(D deploy "$SHA_A-production" --no-migrate --confirm "$SHA_A-production")"; expect_refused "F1 production image not from a manual dispatch refused" "manual dispatch" "$out"

echo "== F2 CI gate"
for state in "completed\\tfailure" "in_progress\\tnone" "completed\\tcancelled" "completed\\tskipped"; do
  new_env staging; publish "$SHA_A"; printf '.github/workflows/ci.yml\\t%s\\t%s\n' "$SHA_A" "$state" >$FAKE/runs/1000
  out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F2 CI run $(printf '%b' "$state" | tr '\t' '/') refused" "CI run 1000 is not" "$out"
done
new_env staging; publish "$SHA_A"; rm -f $FAKE/runs/1000
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F2 missing CI run refused" "cannot read CI run" "$out"
new_env staging; publish "$SHA_A"; printf '.github/workflows/other.yml\\t%s\\tcompleted\\tsuccess\n' "$SHA_A" >$FAKE/runs/1000
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F2 successful run of another workflow refused" "CI run 1000 is not" "$out"
new_env staging; publish "$SHA_A"; printf '.github/workflows/ci.yml\\t%s\\tcompleted\\tsuccess\n' "$SHA_B" >$FAKE/runs/1000
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F2 CI success for another commit refused" "CI run 1000 is not" "$out"

echo "== F3 database roles and recovery artefact"
new_env staging; publish "$SHA_A"
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "F3 --migrate without migrate.env refused (no runtime fallback)" "needs .*migrate.env" "$out"
grep -q '^migrate ' $FAKE/migrate.log 2>/dev/null && ko "F3 no migration may run" || ok "F3 no migration ran"
printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app?sslmode=require\n' >$E/migrate.env; chmod 600 $E/migrate.env
out="$(D deploy "$SHA_A-staging" --migrate)"; expect_refused "F3/F5 --migrate without --backward-compatible refused" "backward-compatible" "$out"
touch $FAKE/roles_fail
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "F3 role check failure stops before any migration" "role check failed" "$out"
grep -q '^migrate ' $FAKE/migrate.log 2>/dev/null && ko "F3 migration ran despite role failure" || ok "F3 no migration ran after role failure"
rm -f $FAKE/roles_fail
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_ok "F3 separated roles: migration and release accepted" "migrations applied and verified" "$out"
grep -q -- "--env-file $E/state/.tmp" $FAKE/calls.log && ok "F3 role check received credentials via a temporary env file, not argv" || ko "F3 role check argv"
ls $E/state/.tmp.* >/dev/null 2>&1 && ko "F3 temporary credential file left behind" || ok "F3 temporary credential files removed"

new_env production; publish "$SHA_A"; printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env
out="$(D deploy "$SHA_A-production" --migrate --backward-compatible --confirm "$SHA_A-production")"; expect_refused "F3 production migration without --backup-ref refused" "backup-ref" "$out"
out="$(D deploy "$SHA_A-production" --migrate --backward-compatible --backup-ref anything --confirm "$SHA_A-production")"; expect_refused "F3 arbitrary --backup-ref string refused" "backup-ref must be" "$out"
out="$(D deploy "$SHA_A-production" --migrate --backward-compatible --backup-ref production/20261201T010000Z --confirm "$SHA_A-production")"; expect_refused "F3 backup reference without backup signing configured refused" "backup-reader.env|allowed-signers" "$out"
ACCT=0123456789abcdef0123456789abcdef
reader_env() { printf 'R2_BACKUP_ACCOUNT_ID=%s\nR2_BACKUP_JURISDICTION=eu\nR2_BACKUP_BUCKET=sc-production-backups\nR2_BACKUP_READ_ACCESS_KEY_ID=reader-id\nR2_BACKUP_READ_SECRET_ACCESS_KEY=reader-secret\n' "$ACCT" >$E/backup-reader.env; chmod 600 $E/backup-reader.env; }
echo 'k ssh-ed25519 AAAA' >$E/backup-allowed-signers
for extra in 'R2_BACKUP_ACCESS_KEY_ID=writer-id' 'R2_BACKUP_SECRET_ACCESS_KEY=writer-secret' 'RCLONE_CONFIG_BACKUP_TYPE=local' 'SC_BACKUP_TEST_REMOTE=1'; do
  reader_env; printf '%s\n' "$extra" >>$E/backup-reader.env
  out="$(D deploy "$SHA_A-production" --migrate --backward-compatible --backup-ref production/20261201T010000Z --confirm "$SHA_A-production")"
  expect_refused "B9/B8 backup-reader.env with ${extra%%=*} refused" "may hold only the reader credentials" "$out"
done
reader_env
out="$(D deploy "$SHA_A-production" --migrate --backward-compatible --backup-ref production/20261201T010000Z --confirm "$SHA_A-production")"; expect_refused "F3 unverifiable backup reference refused" "not a verified, recent backup" "$out"
touch $FAKE/backupref_ok
out="$(D deploy "$SHA_A-production" --migrate --backward-compatible --backup-ref production/20261201T010000Z --confirm "$SHA_A-production")"; expect_ok "F3 verified backup reference accepted" "release accepted" "$out"
keys="$(grep '^backup-ref-check:' $FAKE/run-envkeys.log | tail -n 1)"
grep -q 'R2_BACKUP_READ_ACCESS_KEY_ID' <<<"$keys" && ! grep -Eq 'R2_BACKUP_ACCESS_KEY_ID|R2_BACKUP_SECRET_ACCESS_KEY|RCLONE_|SC_BACKUP_TEST_' <<<"$keys" &&
  ok "B9 deploy passes only the reader pair to backup-ref-check" || ko "B9 backup-ref-check environment" "$keys"

echo "== P3 migration status assertion"
new_env staging; publish "$SHA_A"; printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env
printf 'WARN: No email adapter provided.\n| Ran | Name | Batch |\n| Yes | 20261015_201500_tip_immutability_triggers | 1 |\n| No | 20261201_000000_pending_example |  |\n' >$FAKE/migrate_status
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "P3 migrate exit 0 with pending migrations afterwards refused" "pending or unreadable" "$out"
[[ -s $FAKE/app.image ]] && ko "P3 release must not start" || ok "P3 release not started"

echo "== F4 recovery freeze"
new_env staging; publish "$SHA_A"; publish "$SHA_B"
D deploy "$SHA_A-staging" --no-migrate >/dev/null
touch $FAKE/pause_run
( D deploy "$SHA_B-staging" --no-migrate >$T/f4.log ) & pid=$!
sleep 4
stop_out="$(D stop --recovery)"
wait "$pid"; rm -f $FAKE/pause_run
dep="$(cat $T/f4.log)"
expect_refused "F4 (S6) deploy racing stop --recovery aborts" "recovery started" "$dep"
[[ -e $E/MAINTENANCE && "$(cat $FAKE/app.running)" == false ]] && ok "F4 freeze holds: flag set, app stopped" || ko "F4 freeze state" "$stop_out"
grep -q "up .*$(app_hex "$SHA_B")" $FAKE/switch.log && ko "F4 B must never have been switched to" || ok "F4 B never switched to"
# T2: not the deploy's own cleanup. A stray candidate and a one-off container
# exist, the log is emptied, and only stop --recovery can remove them.
touch $FAKE/oneoff/candidate $FAKE/oneoff/sc-migrate-run-1; : >$FAKE/removed.log
D stop --recovery >/dev/null
[[ ! -e $FAKE/oneoff/candidate && ! -e $FAKE/oneoff/sc-migrate-run-1 ]] && grep -q 'candidate' $FAKE/removed.log &&
  ok "F4 stop removes a stray candidate and one-off containers" || ko "F4 candidate/one-off not removed by stop" "$(cat $FAKE/removed.log 2>/dev/null)"
out="$(D deploy "$SHA_B-staging" --no-migrate)"; expect_refused "F4 deploy refused while frozen" "MAINTENANCE" "$out"
out="$(D rollback)"; expect_refused "F4 rollback refused while frozen" "MAINTENANCE" "$out"
out="$(D resume --confirm "$SHA_A-staging")"; expect_refused "F4 (S5) resume without SC-027 verifier fails closed" "SC-027" "$out"
[[ -e $E/MAINTENANCE ]] && ok "F4 freeze kept after refused resume" || ko "F4 freeze lost"
printf '#!/bin/sh\nexit 0\n' >$E/verifier; chmod +x $E/verifier; sed -i "s|^RECOVERY_RECONCILIATION_VERIFIER=.*|RECOVERY_RECONCILIATION_VERIFIER=$E/verifier|" $E/deploy.conf
printf 'restore_id=r1\nowner=test\nreconciliation_report=sha256:00\n' >$E/signoff
touch "$FAKE/bad/$(app_hex "$SHA_A")"
out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"; expect_refused "F4 (S5) resume of an unhealthy release refused" "not healthy" "$out"
[[ -e $E/MAINTENANCE && "$(cat $FAKE/app.running)" == false ]] && ok "F4 failed resume leaves the system frozen and stopped" || ko "F4 failed resume state"
out="$(cd $E && bash cron/run-job.sh $E sweep-lockouts; tail -n 1 logs/jobs.log)"; grep -q 'MAINTENANCE' <<<"$out" && ok "F4 job skipped while frozen" || ko "F4 job ran while frozen" "$out"
printf 'BACKUP_IMAGE=%s@sha256:%s\n' "$TOOLS_IMG" "$(hex_of x)" >$E/backup.env; chmod 600 $E/backup.env
out="$(cd $E && bash backup/backup.sh $E; tail -n 1 logs/backup.log)"; grep -q 'MAINTENANCE' <<<"$out" && ok "F4 backup skipped while frozen" || ko "F4 backup ran while frozen" "$out"
rm -f $FAKE/bad/*
out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"; expect_ok "F4 resume with verifier, sign-off and healthy release lifts the freeze" "resumed" "$out"
[[ ! -e $E/MAINTENANCE ]] && ok "F4 freeze lifted only after health" || ko "F4 flag still present"

echo "== F4/P3 jobs and deploy coordination"
new_env staging; publish "$SHA_A"; D deploy "$SHA_A-staging" --no-migrate >/dev/null
( exec 9>$E/state/ops.lock; flock 9; sleep 4 ) & holder=$!; sleep 1
out="$(cd $E && bash cron/run-job.sh $E sweep-lockouts; tail -n 1 logs/jobs.log)"; wait "$holder"
grep -q 'skipped: deploy or recovery' <<<"$out" && ok "P3 job skipped while a deploy holds the environment lock" || ko "P3 job/deploy coordination" "$out"
out="$(cd $E && bash cron/run-job.sh $E sweep-lockouts; tail -n 1 logs/jobs.log)"
grep -q ' ok' <<<"$out" && ok "P3 job runs when idle" || ko "P3 job run" "$out"
[[ -s $E/state/job-sweep-lockouts-last-ok ]] && ok "P3 job records last success for monitoring" || ko "P3 last-ok missing"
grep -q "test-cron-secret" $FAKE/calls.log && ko "F6 cron secret on a command line" || ok "F6 cron secret never on a command line"

echo "== F5 interrupted deployment"
new_env staging; publish "$SHA_A"; publish "$SHA_B"; publish "$SHA_C"; publish "$SHA_D"
for s in "$SHA_A" "$SHA_B" "$SHA_C"; do D deploy "$s-staging" --no-migrate >/dev/null; done
touch $FAKE/pause_up
( cd $E && exec ./deploy.sh deploy "$SHA_D-staging" --no-migrate >$T/f5.log 2>&1 ) & pid=$!
for _ in $(seq 1 40); do grep -q "$(app_hex "$SHA_D")" $FAKE/app.image 2>/dev/null && break; sleep 0.5; done
kill -KILL "$pid"; wait "$pid" 2>/dev/null; rm -f $FAKE/pause_up
[[ -e $E/state/pending ]] && ok "F5 pending transition recorded before the switch survives SIGKILL" || ko "F5 no pending record"
out="$(D rollback)"; expect_refused "F5 (S4) rollback refused on top of an unfinished transition" "unfinished deploy" "$out"
grep -q 'holds the environment lock' <<<"$out" && ko "F5 orphaned child still holds the lock" || ok "F5 lock not inherited by the orphaned child"
out="$(D deploy "$SHA_B-staging" --no-migrate)"; expect_refused "F5 new deploy refused until reconciled" "unfinished deploy" "$out"
out="$(D reconcile --return-to-current)"; expect_ok "F5 reconcile returns to the last accepted release" "running the recorded release" "$out"
[[ "$(cat $FAKE/app.image)" == "$REPO_IMG@sha256:$(app_hex "$SHA_C")" ]] && ok "F5 running C again (the last good release)" || ko "F5 wrong image after reconcile" "$(cat $FAKE/app.image)"
out="$(D rollback)"; expect_ok "F5 rollback after reconcile" "rollback accepted" "$out"
[[ "$(cat $FAKE/app.image)" == "$REPO_IMG@sha256:$(app_hex "$SHA_B")" ]] && ok "F5 rollback went to B, the release before C" || ko "F5 rollback target" "$(cat $FAKE/app.image)"

new_env staging; publish "$SHA_A"; publish "$SHA_B"
D deploy "$SHA_A-staging" --no-migrate >/dev/null
echo "$REPO_IMG@sha256:$(hex_of rogue)" >$FAKE/app.image
out="$(D deploy "$SHA_B-staging" --no-migrate)"; expect_refused "F5 running digest differing from the record refused" "runs .* but the recorded release" "$out"

new_env staging; publish "$SHA_A"; publish "$SHA_B"
printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env
D deploy "$SHA_A-staging" --no-migrate >/dev/null; D deploy "$SHA_B-staging" --migrate --backward-compatible >/dev/null
out="$(D rollback)"; expect_refused "F5 rollback over a migrating release needs --schema-compatible" "schema-compatible" "$out"
out="$(D rollback --schema-compatible)"; expect_ok "F5 rollback with explicit schema compatibility" "rollback accepted" "$out"

echo "== Self-review M1/M2/L1/L2: migration credential, unrecorded migrations, locks, inherited config"
new_env staging; publish "$SHA_A"; printf 'OTHER=x\n' >$E/migrate.env; chmod 600 $E/migrate.env
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "M1 migrate.env without DATABASE_URL refused (no runtime fallback)" "migrate.env has no DATABASE_URL" "$out"
grep -q '^migrate ' $FAKE/migrate.log 2>/dev/null && ko "M1 no migration may run" || ok "M1 no migration ran"
printf 'DATABASE_URL=postgresql://sc_runtime:pw@db.invalid:5432/app?sslmode=require\n' >$E/migrate.env
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "M1 migrate.env with the runtime credential refused" "equals the runtime credential" "$out"
printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env
D deploy "$SHA_A-staging" --migrate --backward-compatible >/dev/null
keys="$(grep '^role-check:' $FAKE/run-envkeys.log | tail -n 1)"
grep -q 'ROLE_CHECK_MIGRATION' <<<"$keys" && ok "M1 role check told that the migration credential is mandatory" || ko "M1 role check flag" "$keys"

new_env staging; publish "$SHA_A"; publish "$SHA_B"; publish "$SHA_C"
printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env
D deploy "$SHA_A-staging" --no-migrate >/dev/null
touch "$FAKE/bad/$(app_hex "$SHA_C")"
out="$(D deploy "$SHA_C-staging" --migrate --backward-compatible)"; expect_refused "M2 setup: migrating release rejected at the candidate check" "rejected before the switch" "$out"
rm -f "$FAKE/bad/$(app_hex "$SHA_C")"
D deploy "$SHA_B-staging" --no-migrate >/dev/null
out="$(D rollback)"; expect_refused "M2 rollback past a migration whose release was rejected needs --schema-compatible" "schema-compatible" "$out"

new_env staging; publish "$SHA_A"; printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env
D deploy "$SHA_A-staging" --no-migrate >/dev/null; D stop --recovery >/dev/null
out="$(D migrate-status "$SHA_A-staging")"; expect_refused "L1 migrate-status refused during a recovery freeze" "MAINTENANCE" "$out"
new_env staging; publish "$SHA_A"; printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env
mkdir -p $E/state; ( exec 9>$E/state/ops.lock; flock 9; sleep 8 ) & holder=$!; sleep 1
out="$(D migrate-status "$SHA_A-staging")"; wait "$holder"
expect_refused "L1 migrate-status refused while another operation holds the lock" "holds the environment lock" "$out"

for badconf in 'APP_PORT=12001x' 'KEEP_RELEASES=$(id)' 'APP_CPUS=1.0;x' 'APP_MEM_LIMIT=768mb' 'APP_HEALTH_INTERVAL=30'; do
  new_env staging; publish "$SHA_A"; k="${badconf%%=*}"; sed -i "/^$k=/d" $E/deploy.conf; printf '%s\n' "$badconf" >>$E/deploy.conf
  out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "L2 deploy.conf $(printf '%q' "$badconf") refused" "must|not a plain" "$out"
done

echo "== F6 environment file grammar and effective configuration"
for bad in 'export STRIPE_SECRET_KEY=sk_live_TESTFAKE' 'STRIPE_SECRET_KEY: sk_live_TESTFAKE' 'STRIPE_SECRET_KEY="sk_live_TESTFAKE"' \
  'STRIPE_SECRET_KEY = sk_live_TESTFAKE' 'STRIPE_SECRET_KEY=sk_test_x #c' 'STRIPE_SECRET_KEY=$OTHER' 'STRIPE_SECRET_KEY=sk_test_x ' \
  'STRIPE_SECRET_KEY=sk_live_TESTFAKE'; do
  for cmd in deploy rollback; do
    new_env staging; publish "$SHA_A"; publish "$SHA_B"; D deploy "$SHA_A-staging" --no-migrate >/dev/null; D deploy "$SHA_B-staging" --no-migrate >/dev/null
    # T1: the base app.env's own STRIPE_SECRET_KEY moves to another key, so
    # each case is refused for ITS reason, not as a duplicate.
    sed -i 's/^STRIPE_SECRET_KEY=/STRIPE_WEBHOOK_SECRET=/' $E/app.env
    printf '%s\n' "$bad" >>$E/app.env
    if [[ "$cmd" == deploy ]]; then out="$(D deploy "$SHA_A-staging" --no-migrate)"; else out="$(D rollback)"; fi
    expect_refused "F6 $cmd refuses: $(printf '%q' "$bad")" "not a plain|LIVE|comment" "$out"
    no_secret "F6 $cmd $(printf '%q' "$bad")" "$out"
  done
done
for live in 'STRIPE_SECRET_KEY=sk_live_TESTFAKE' 'STRIPE_RESTRICTED_KEY=rk_live_TESTFAKE'; do
  new_env staging; publish "$SHA_A"; sed -i 's/^STRIPE_SECRET_KEY=/STRIPE_WEBHOOK_SECRET=/' $E/app.env; printf '%s\n' "$live" >>$E/app.env
  out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "T1 staging ${live%%=*} live value refused by the effective-config check" "LIVE Stripe secret" "$out"
done
new_env staging; publish "$SHA_A"
printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\nSTRIPE_SECRET_KEY=sk_live_TESTFAKE\n' >$E/migrate.env; chmod 600 $E/migrate.env
out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "T1 staging live key in migrate.env refused" "LIVE Stripe secret" "$out"
new_env staging; publish "$SHA_A"; printf 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_live_TESTFAKE\n' >>$E/app.env
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F6 staging live publishable key refused" "LIVE Stripe publishable" "$out"
new_env staging; publish "$SHA_A"; printf 'ACCOUNTING_PROVIDER=FAKTUROID\n' >>$E/app.env
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F6 staging live accounting refused" "ACCOUNTING_PROVIDER=FAKE" "$out"
new_env staging; publish "$SHA_A"; printf 'MIGRATION_DATABASE_URL=postgresql://x\n' >>$E/app.env
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F3/F6 migration credential inside app.env refused" "must not contain a migration" "$out"
new_env staging; publish "$SHA_A"; chmod 644 $E/app.env
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "F6 app.env readable by others refused" "mode 600" "$out"

echo "== P3 environment and engine"
new_env staging; publish "$SHA_A"; echo 27.5.1 >$FAKE/engine
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "P3 Docker Engine older than 28 refused" "older than 28" "$out"
new_env staging; publish "$SHA_A"; echo v2.20.0 >$FAKE/composev
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "P3 Compose older than 2.24 refused" "older than 2.24" "$out"
new_env staging; publish "$SHA_A"; echo "" >"$FAKE/registry/$(app_hex "$SHA_A").url"
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "P3 empty public-server-url label refused" "public-server-url" "$out"
new_env staging; publish "$SHA_A"; touch $FAKE/port_busy
out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "P3 port held by another process refused" "in use by something other" "$out"


echo "== B8 host backup.sh: no test or rclone settings, not even inherited"
new_env staging; publish "$SHA_A"; D deploy "$SHA_A-staging" --no-migrate >/dev/null
TOOLS_DIGEST="$(sed -n 's/^tools=//p' $E/state/current-release)"
good_backup_env() { printf 'BACKUP_IMAGE=%s\nR2_BACKUP_ACCOUNT_ID=0123456789abcdef0123456789abcdef\nR2_BACKUP_JURISDICTION=eu\nR2_BACKUP_BUCKET=sc-staging-backups\nR2_BACKUP_ACCESS_KEY_ID=writer-id\nR2_BACKUP_SECRET_ACCESS_KEY=writer-secret\n' "$TOOLS_DIGEST" >$E/backup.env; chmod 600 $E/backup.env; }
runs() { grep -c '^backup:' $FAKE/run-envkeys.log 2>/dev/null || true; }
for extra in 'RCLONE_CONFIG_BACKUP_TYPE=local' 'SC_BACKUP_TEST_REMOTE=1' 'SC_BACKUP_TEST_ROOT=/remote' 'export RCLONE_CONFIG=/tmp/x' 'R2_BACKUP_READ_ACCESS_KEY_ID=reader-id'; do
  good_backup_env; printf '%s\n' "$extra" >>$E/backup.env; before="$(runs)"
  out="$(cd $E && bash backup/backup.sh $E; tail -n 1 logs/backup.log)"
  [[ "$(runs)" == "$before" ]] && grep -q 'FAILED' <<<"$out" && ok "B8 backup.env with '${extra%%=*}' refused before any container" || ko "B8 backup.env ${extra%%=*}" "$out"
done
for inherited in 'SC_BACKUP_TEST_REMOTE=1' 'RCLONE_CONFIG_BACKUP_TYPE=local' 'SC_BACKUP_TEST_ROOT=/remote' 'RCLONE_CONFIG_BACKUP_ENDPOINT=https://elsewhere.invalid'; do
  good_backup_env; before="$(runs)"
  out="$(cd $E && env "$inherited" bash backup/backup.sh $E; tail -n 1 logs/backup.log)"
  [[ "$(runs)" == "$before" ]] && grep -q 'host environment' <<<"$out" && ok "B8 inherited host ${inherited%%=*} refused (production run cannot switch to the test remote)" || ko "B8 inherited ${inherited%%=*}" "$out"
done
good_backup_env; before="$(runs)"
out="$(cd $E && bash backup/backup.sh $E; tail -n 1 logs/backup.log)"
keys="$(grep '^backup:' $FAKE/run-envkeys.log | tail -n 1)"
[[ "$(runs)" != "$before" ]] && grep -q 'backup ok' <<<"$out" && ! grep -Eq 'RCLONE_|SC_BACKUP_TEST_|R2_BACKUP_READ_' <<<"$keys" &&
  ok "B8 control: a clean writer backup.env runs, container gets no test, rclone or reader settings" || ko "B8 control" "$out | $keys"



echo "== F8 host isolation (rootless architecture)"
iso() { # iso <name> <pattern> <setup...>: deploy must refuse
  local name="$1" pat="$2"; shift 2
  new_env staging; publish "$SHA_A"; "$@"
  local out; out="$(D deploy "$SHA_A-staging" --no-migrate)"
  expect_refused "F8 $name refused" "$pat" "$out"
  [[ ! -s $FAKE/app.image ]] && ok "F8 $name: nothing started" || ko "F8 $name: a container was started"
}
iso "rootful daemon" "not rootless" touch $FAKE/rootful
iso "rootless daemon without cgroup delegation" "cgroup v2 delegation" touch $FAKE/no_delegation
iso "DOCKER_HOST on the rootful socket" "rootless socket" export DOCKER_HOST=unix:///var/run/docker.sock
iso "unset DOCKER_HOST" "rootless socket" unset DOCKER_HOST
iso "another environment's user" "belongs to the Unix user" sed -i 's/^DEPLOY_USER=.*/DEPLOY_USER=sc-other/' $E/deploy.conf
iso "member of the rootful docker group" "rootful 'docker' group" touch $FAKE/in_docker_group
iso "running as root" "refusing to run as root" touch $FAKE/as_root
iso "environment directory readable by others" "mode 700" chmod 750 $E
new_env staging; publish "$SHA_A"; D deploy "$SHA_A-staging" --no-migrate >/dev/null; touch $FAKE/rootful
out="$(D stop --recovery)"
[[ -e $E/MAINTENANCE ]] && grep -q 'not rootless' <<<"$out" && ok "F8 stop --recovery on a broken host: refused, but the freeze is already set" || ko "F8 stop on broken host" "$out"
new_env staging; publish "$SHA_A"; D deploy "$SHA_A-staging" --no-migrate >/dev/null
printf 'BACKUP_IMAGE=%s\n' "$(sed -n 's/^tools=//p' $E/state/current-release)" >$E/backup.env; chmod 600 $E/backup.env
for knob in rootful in_docker_group as_root; do
  rm -f $FAKE/rootful $FAKE/in_docker_group $FAKE/as_root; touch "$FAKE/$knob"; before="$(grep -c '^backup:' $FAKE/run-envkeys.log 2>/dev/null || true)"
  out="$(cd $E && bash backup/backup.sh $E; tail -n 1 logs/backup.log)"
  [[ "$(grep -c '^backup:' $FAKE/run-envkeys.log 2>/dev/null || true)" == "$before" ]] && grep -q 'host isolation' <<<"$out" &&
    ok "F8 backup.sh refuses ($knob) before any container" || ko "F8 backup.sh $knob" "$out"
done
rm -f $FAKE/rootful $FAKE/in_docker_group $FAKE/as_root

echo "== F7/F9 backup image is the verified release's tools image"
new_env staging; publish "$SHA_A"; D deploy "$SHA_A-staging" --no-migrate >/dev/null
printf 'BACKUP_IMAGE=%s@sha256:%s\n' "$TOOLS_IMG" "$(hex_of replaced)" >$E/backup.env; chmod 600 $E/backup.env
out="$(cd $E && bash backup/backup.sh $E; tail -n 2 logs/backup.log)"
grep -q 'not the tools image of the deployed release' <<<"$out" && ok "F7 replaced backup image refused" || ko "F7 backup image replacement" "$out"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
