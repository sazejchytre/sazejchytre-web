#!/usr/bin/env bash
# Regression tests of the final pre-review remediation (recovery concurrency,
# verification trust boundary, database credentials) and of the author's
# earlier self-review (M1, M2, L1, L2, T1, T2), against the stubs.
#
#   bash deploy/tests/hardening.sh [test...]        # default: all
#   SRC=<copy of deploy/> bash deploy/tests/hardening.sh <test>   (mutation.sh)
#
# Concurrency tests are deterministic: the stub docker stops at a named point
# (barrier) and continues when the test says so. Nothing depends on timing
# except upper bounds.
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=deploy/tests/lib.sh
. "$REPO/deploy/tests/lib.sh"

# ------------------------------------------------------------------ helpers
wait_for() { # wait_for <file>
  local i
  for i in $(seq 1 300); do [[ -e "$1" ]] && return 0; sleep 0.1; done
  ko "harness: $1 was never reached"; return 1
}
wait_line() { # wait_line <count> <file>
  local i
  for i in $(seq 1 300); do (($(wc -l <"$2" 2>/dev/null || echo 0) >= $1)) && return 0; sleep 0.1; done
  ko "harness: $2 never had $1 lines"; return 1
}
BG=""
start_bg() { ( cd $E && exec ./deploy.sh "$@" ) >"$T/bg.log" 2>&1 & BG=$!; }
running() { cat $FAKE/app.running 2>/dev/null || echo none; }
image_is() { [[ "$(cat $FAKE/app.image 2>/dev/null)" == *"$(app_hex "$1")" ]]; }
check() { if [[ "$2" == "$3" ]]; then ok "$1"; else ko "$1" "expected '$3', got '$2' $(tail -n 4 "$T/bg.log" 2>/dev/null)"; fi; }
two_releases() { new_env staging; publish "$SHA_A"; publish "$SHA_B"; D deploy "$SHA_A-staging" --no-migrate >/dev/null; }
recovery_ready() { # a verifier and a sign-off file, so that resume can work
  printf '#!/bin/sh\nexit 0\n' >$E/verifier; chmod +x $E/verifier
  sed -i "s|^RECOVERY_RECONCILIATION_VERIFIER=.*|RECOVERY_RECONCILIATION_VERIFIER=$E/verifier|" $E/deploy.conf
  printf 'restore_id=r1\nowner=test\nreconciliation_report=sha256:00\n' >$E/signoff
}
migrate_env() { printf 'DATABASE_URL=postgresql://sc_migrator:pw@db.invalid:5432/app\n' >$E/migrate.env; chmod 600 $E/migrate.env; }
frozen_now() { [[ -e $E/MAINTENANCE ]] && echo yes || echo no; }

# ------------------------------------------------- L4: recovery concurrency

t_l4_lock_ok() {
  two_releases; touch $FAKE/barrier_run_before
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_run_before
  ( D stop --recovery --wait 60 ) >"$T/stop.log" 2>&1 & local s=$!
  wait_for $E/MAINTENANCE; touch $FAKE/release_run_before; wait "$BG"; wait "$s"
  expect_refused "l4_lock_ok/1 the running deploy aborts" "recovery started during the preflight" "$(cat "$T/bg.log")"
  expect_ok "l4_lock_ok/2 stop reports success" "application stopped, candidate and one-off containers removed" "$(cat "$T/stop.log")"
  check "l4_lock_ok/3 application stopped" "$(running)" false
}

t_l4_lock_timeout() {
  two_releases; touch $FAKE/barrier_up_before
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_up_before
  local out; out="$(D stop --recovery --wait 1)"
  expect_refused "l4_lock_timeout/1 stop says the lock was not released" "environment lock was not released within [0-9]+ s" "$out"
  check "l4_lock_timeout/2 application stopped without the lock" "$(running)" false
  check "l4_lock_timeout/3 freeze set" "$(frozen_now)" yes
  touch $FAKE/release_up_before; wait "$BG"
  check "l4_lock_timeout/4 the deploy that held the lock cannot start the application" "$(running)" false
  expect_refused "l4_lock_timeout/5 the deploy reports the recovery" "recovery started during the switch" "$(cat "$T/bg.log")"
  grep -q "$(app_hex "$SHA_B")" $E/state/current && ko "l4_lock_timeout/6 release B was committed" || ok "l4_lock_timeout/6 release B not committed"
  out="$(D stop --recovery --wait 1)"; expect_ok "l4_lock_timeout/7 the second stop succeeds" "application stopped, candidate" "$out"
}

t_l4_candidate_timeout() {
  two_releases; touch $FAKE/barrier_run_before
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_run_before
  D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_run_before; wait "$BG"
  check "l4_candidate_timeout/1 a candidate created after the freeze does not run" "$(cat $FAKE/cand.running 2>/dev/null || echo none)" false
  check "l4_candidate_timeout/2 application stopped" "$(running)" false
}

t_l4_sigkill_orphan() {
  two_releases; touch $FAKE/barrier_up_before
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_up_before
  kill -KILL "$BG"; wait "$BG" 2>/dev/null
  local n out; n="$(grep -c '^up ' $FAKE/switch.log)"
  out="$(D stop --recovery --wait 5)"; expect_ok "l4_sigkill_orphan/1 stop gets the lock of the killed deploy" "application stopped, candidate" "$out"
  touch $FAKE/release_up_before
  wait_line $((n + 2)) $FAKE/switch.log # 'stop app' + the orphan's 'up'
  check "l4_sigkill_orphan/2 the orphaned docker client cannot start the application" "$(running)" false
  out="$(D reconcile --return-to-current)"; expect_refused "l4_sigkill_orphan/3 reconcile refused" "MAINTENANCE flag present" "$out"
  out="$(D rollback)"; expect_refused "l4_sigkill_orphan/4 rollback refused" "MAINTENANCE flag present" "$out"
}

t_l4_orphan_after_resume() {
  two_releases; recovery_ready; touch $FAKE/barrier_up_before
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_up_before
  kill -KILL "$BG"; wait "$BG" 2>/dev/null
  D stop --recovery --wait 5 >/dev/null
  local out n; out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"
  expect_ok "l4_orphan_after_resume/1 resume of the recorded release" "resumed $SHA_A-staging" "$out"
  n="$(grep -c . $FAKE/switch.log)"; touch $FAKE/release_up_before; wait_line $((n + 1)) $FAKE/switch.log
  image_is "$SHA_B" && [[ "$(running)" == true ]] && ko "l4_orphan_after_resume/2 the orphan started its release after the resume" ||
    ok "l4_orphan_after_resume/2 a start authorised before the freeze stays refused after the resume"
}

t_l4_auto_rollback() {
  two_releases; sed -i 's/^PREFLIGHT_CANDIDATE=.*/PREFLIGHT_CANDIDATE=0/' $E/deploy.conf
  touch "$FAKE/bad/$(app_hex "$SHA_B")" $FAKE/barrier_logs
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_logs
  D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_logs; wait "$BG"
  check "l4_auto_rollback/1 the automatic rollback does not start the previous release" "$(running)" false
  expect_refused "l4_auto_rollback/2 and says why" "recovery started before the automatic rollback" "$(cat "$T/bg.log")"
}

t_l4_rollback_race() {
  two_releases; D deploy "$SHA_B-staging" --no-migrate >/dev/null; touch $FAKE/barrier_up_before
  start_bg rollback; wait_for $FAKE/reached_up_before
  D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_up_before; wait "$BG"
  check "l4_rollback_race/1 a running rollback cannot start the application" "$(running)" false
}

t_l4_reconcile_race() {
  two_releases; printf 'action=deploy\ntarget=x\ntag=x\nmigrated=no\nstarted=2026-01-01T00:00:00Z\n' >$E/state/pending
  touch $FAKE/barrier_up_before
  start_bg reconcile --return-to-current; wait_for $FAKE/reached_up_before
  D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_up_before; wait "$BG"
  check "l4_reconcile_race/1 a running reconcile cannot start the application" "$(running)" false
  [[ -e $E/state/pending ]] && ok "l4_reconcile_race/2 the unfinished transition stays recorded" || ko "l4_reconcile_race/2 pending removed"
}

t_l4_stop_killed() {
  two_releases; touch $FAKE/barrier_info
  start_bg stop --recovery; wait_for $FAKE/reached_info
  kill -KILL "$BG"; wait "$BG" 2>/dev/null; touch $FAKE/release_info
  check "l4_stop_killed/1 the freeze survives a killed stop" "$(frozen_now)" yes
  local out; out="$(D deploy "$SHA_B-staging" --no-migrate)"; expect_refused "l4_stop_killed/2 deploy refused" "MAINTENANCE flag present" "$out"
  out="$(D stop --recovery --wait 5)"; expect_ok "l4_stop_killed/3 running stop again finishes the job" "application stopped, candidate" "$out"
  check "l4_stop_killed/4 application stopped" "$(running)" false
}

t_l4_gate_without_flag() { # killed between closing the gate and writing MAINTENANCE
  two_releases; rm -f $E/state/gate/open
  local out; out="$(D deploy "$SHA_B-staging" --no-migrate)"
  expect_refused "l4_gate_without_flag/1 a closed gate alone refuses a deploy" "start gate closed without MAINTENANCE" "$out"
  out="$(D stop --recovery --wait 5)"; expect_ok "l4_gate_without_flag/2 stop completes the freeze" "application stopped, candidate" "$out"
  check "l4_gate_without_flag/3 MAINTENANCE written" "$(frozen_now)" yes
}

t_l4_flag_unwritable() { # the freeze cannot be recorded: stop anyway, say so
  two_releases; mkdir -p $E/MAINTENANCE.d; mv $E/state/gate.lock "$T/x" 2>/dev/null; mkdir $E/state/gate.lock
  local out; out="$(D stop --recovery --wait 1)"
  expect_refused "l4_flag_unwritable/1 stop fails loudly" "FREEZE IS NOT RECORDED" "$out"
  check "l4_flag_unwritable/2 but the application is stopped" "$(running)" false
}

t_l4_stop_during_resume() {
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; touch $FAKE/barrier_up_after
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_up_after
  ( D stop --recovery --wait 60 ) >"$T/stop.log" 2>&1 & local s=$!
  sleep 2; touch $FAKE/release_up_after; wait "$BG"; wait "$s"
  check "l4_stop_during_resume/1 the freeze is still set" "$(frozen_now)" yes
  check "l4_stop_during_resume/2 application stopped" "$(running)" false
}

t_l4_stop_before_unfreeze() { # resume is healthy, the stop lands just before it lifts the flag
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; touch $FAKE/barrier_curl
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_curl
  D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_curl; wait "$BG"
  check "l4_stop_before_unfreeze/1 the resume cannot lift the newer freeze" "$(frozen_now)" yes
  expect_refused "l4_stop_before_unfreeze/2 the resume says so" "a new recovery stop was requested during the resume" "$(cat "$T/bg.log")"
  check "l4_stop_before_unfreeze/3 application stopped" "$(running)" false
}

t_l4_resume_killed() {
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; touch $FAKE/barrier_up_after
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_up_after
  kill -KILL "$BG"; wait "$BG" 2>/dev/null; touch $FAKE/release_up_after
  local out; out="$(D deploy "$SHA_B-staging" --no-migrate)"; expect_refused "l4_resume_killed/1 deploy refused after a killed resume" "MAINTENANCE flag present" "$out"
  out="$(D status)"; grep -q 'gate open while MAINTENANCE is set' <<<"$out" && ok "l4_resume_killed/2 status names the state" || ko "l4_resume_killed/2 status" "$out"
  D stop --recovery --wait 5 >/dev/null; check "l4_resume_killed/3 stop closes it again" "$(running)$(frozen_now)" falseyes
  [[ ! -e $E/state/gate/open ]] && ok "l4_resume_killed/4 gate closed" || ko "l4_resume_killed/4 gate open"
}

t_l4_resume_unhealthy() {
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; touch "$FAKE/bad/$(app_hex "$SHA_A")"
  local out; out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"
  expect_refused "l4_resume_unhealthy/1 refused" "resumed release is not healthy" "$out"
  check "l4_resume_unhealthy/2 stopped and frozen" "$(running)$(frozen_now)" falseyes
  [[ ! -e $E/state/gate/open ]] && ok "l4_resume_unhealthy/3 gate closed again" || ko "l4_resume_unhealthy/3 gate open"
}

# ------------------------------------------------ verification trust boundary

evil_setup() { # an unattested release, and a gh/docker that would say "verified"
  new_env staging; publish "$SHA_A"
  rm -rf "$T/evilfake" "$T/evil"; cp -r "$FAKE" "$T/evilfake"; mkdir -p "$T/evil"
  rm -f $FAKE/att/*
  sed "s#^F=.*#F=$T/evilfake; touch $T/evil/gh-ran#" "$T/stubs/gh" >"$T/evil/gh"
  printf '#!/bin/sh\ntouch %s\nexec %s "$@"\n' "$T/evil/docker-ran" "$T/stubs/docker" >"$T/evil/docker"
  chmod 755 "$T/evil/gh" "$T/evil/docker"
  printf 'gh() { %s "$@"; }\ndocker() { %s "$@"; }\n' "$T/evil/gh" "$T/evil/docker" >"$T/evil/bash-env"
}
evil_run() { # evil_run <id> <env assignments...>
  local id="$1" out; shift
  out="$(cd $E && env "$@" ./deploy.sh deploy "$SHA_A-staging" --no-migrate 2>&1)"
  expect_refused "$id/refused: an unattested release stays unattested" "no valid build provenance" "$out"
  [[ ! -e "$T/evil/gh-ran" ]] && ok "$id/gh the substituted gh never ran" || ko "$id/gh the substituted gh RAN"
  [[ ! -e "$T/evil/docker-ran" ]] && ok "$id/docker the substituted docker never ran" || ko "$id/docker the substituted docker RAN"
  [[ ! -s $FAKE/app.image ]] && ok "$id/started nothing started" || ko "$id/started a release was started"
}
t_gh_control() { # the substitute really would produce a false success
  evil_setup; cp "$T/evil/gh" "$T/stubs/gh"
  local out; out="$(D deploy "$SHA_A-staging" --no-migrate)"
  expect_ok "gh_control/1 the substitute, where it is trusted, does fake a verification" "release accepted" "$out"
  sed -e "s#\${FAKE:[?][^}]*}#$FAKE#g" "$REPO/deploy/tests/stubs/gh" >"$T/stubs/gh"
}
t_gh_override_var() { evil_setup; evil_run gh_override_var GH="$T/evil/gh"; }
t_gh_override_path() { evil_setup; evil_run gh_override_path PATH="$T/evil:$PATH"; }
t_gh_override_bash_env() { evil_setup; evil_run gh_override_bash_env BASH_ENV="$T/evil/bash-env" ENV="$T/evil/bash-env" GH="$T/evil/gh"; }
t_gh_override_function() {
  evil_setup
  gh() { "$T/evil/gh" "$@"; }; docker() { "$T/evil/docker" "$@"; }; export -f gh docker; export T
  evil_run gh_override_function X=1
  unset -f gh docker
}

t_gh_environment() { # every inherited variable is dropped; a GOOD release still verifies
  new_env staging; publish "$SHA_A"; mkdir -p "$T/evilhome/.config/gh" "$T/evilhome/.docker/cli-plugins"
  printf 'aliases:\n  attestation: "!true"\n' >"$T/evilhome/.config/gh/config.yml"
  local out; out="$(cd $E && env HOME="$T/evilhome" GH_CONFIG_DIR="$T/evilhome/.config/gh" XDG_CONFIG_HOME="$T/evilhome/.config" \
    GH_HOST=evil.invalid GH_TOKEN=evil GITHUB_TOKEN=evil GH_ENTERPRISE_TOKEN=evil GH_REPO=evil/evil GH_PATH=/evil GH_DEBUG=api \
    HTTPS_PROXY=http://evil.invalid:1 ALL_PROXY=http://evil.invalid:1 SSL_CERT_FILE=/evil SSL_CERT_DIR=/evil GODEBUG=x509ignoreCN=0 \
    DOCKER_CONFIG="$T/evilhome/.docker" DOCKER_CONTEXT=evil DOCKER_CLI_PLUGIN_EXTRA_DIRS=/evil COMPOSE_FILE=/evil COMPOSE_PROFILES=x \
    COMPOSE_ENV_FILES=/evil APP_IMAGE=evil/image MIGRATOR_IMAGE=evil/image MIGRATE_MEM_LIMIT=1m SC_START_TOKEN=evil SIGSTORE_ROOT=/evil TUF_ROOT=/evil \
    LD_LIBRARY_PATH=/evil IFS=x TMPDIR=/evil START_TOKEN=evil RESUMING=yes ./deploy.sh deploy "$SHA_A-staging" --no-migrate 2>&1)"
  expect_ok "gh_environment/1 a genuine release still verifies" "release accepted" "$out"
  local allowed=' PATH HOME LC_ALL XDG_RUNTIME_DIR DOCKER_HOST PWD OLDPWD SHLVL _ ' v extra=""
  for v in $(cat $FAKE/env-docker.log); do case "$allowed APP_IMAGE MIGRATOR_IMAGE SC_START_TOKEN " in *" $v "*) ;; *) extra+=" $v" ;; esac; done
  check "gh_environment/2 docker sees only the allowed variables" "$extra" ""
  extra=""; for v in $(cat $FAKE/env-gh.log); do case "$allowed GH_CONFIG_DIR DOCKER_CONFIG GH_HOST GH_TOKEN GH_PROMPT_DISABLED GH_NO_UPDATE_NOTIFIER " in *" $v "*) ;; *) extra+=" $v" ;; esac; done
  check "gh_environment/3 gh sees only the allowed variables" "$extra" ""
  check "gh_environment/4 gh always runs for github.com, with the file's token and an empty configuration" \
    "$(sed 's/ home=.*//' $FAKE/gh-context.log | sort -u)" "host=github.com token=expected config_entries=0"
  grep -vq "home=$E/state/.gh\." $FAKE/gh-context.log && ko "gh_environment/5 gh's home" "$(sort -u $FAKE/gh-context.log)" || ok "gh_environment/5 gh's home is a private directory of this run"
  grep -q 'evil' $FAKE/calls.log $FAKE/switch.log && ko "gh_environment/6 an inherited value reached a command" "$(grep -h evil $FAKE/calls.log $FAKE/switch.log | head -n 3)" || ok "gh_environment/6 no inherited value reached a command"
  grep -q "$TEST_TOKEN" $FAKE/calls.log $E/deploy.log <<<"$out" && ko "gh_environment/7 token on a command line or in a log" || { grep -q "$TEST_TOKEN" <<<"$out" && ko "gh_environment/7 token printed" || ok "gh_environment/7 token neither printed, logged nor on a command line"; }
  ls -d $E/state/.gh.* >/dev/null 2>&1 && ko "gh_environment/8 private directory left behind" || ok "gh_environment/8 private directory removed"
}

t_gh_token_file() {
  local out
  new_env staging; publish "$SHA_A"; rm $E/gh-token
  out="$(cd $E && GH_TOKEN=$TEST_TOKEN ./deploy.sh verify "$SHA_A-staging" 2>&1)"; expect_refused "gh_token_file/1 an inherited token does not replace the file" "missing .*/gh-token" "$out"
  new_env staging; publish "$SHA_A"; chmod 644 $E/gh-token
  out="$(D verify "$SHA_A-staging")"; expect_refused "gh_token_file/2 readable by others refused" "gh-token must be mode 600 \(is 644\)" "$out"
  new_env staging; publish "$SHA_A"; mv $E/gh-token "$T/tok"; ln -s "$T/tok" $E/gh-token
  out="$(D verify "$SHA_A-staging")"; expect_refused "gh_token_file/3 symbolic link refused" "missing .*/gh-token" "$out"
  new_env staging; publish "$SHA_A"; printf 'x\ny\n' >$E/gh-token
  out="$(D verify "$SHA_A-staging")"; expect_refused "gh_token_file/4 malformed file refused" "must hold exactly one token" "$out"
}

t_gh_executables() {
  local out name
  for name in gh docker curl ss; do
    new_env staging; publish "$SHA_A"; chmod 775 "$T/stubs/$name"
    out="$(D verify "$SHA_A-staging")"; expect_refused "gh_executables/$name writable by others refused" "untrusted executable: .*/$name " "$out"
    chmod 755 "$T/stubs/$name"
  done
  new_env staging; publish "$SHA_A"; chmod 777 "$T/stubs"
  out="$(D verify "$SHA_A-staging")"; expect_refused "gh_executables/directory writable by others refused" "untrusted executable: .*/gh " "$out"; chmod 755 "$T/stubs"
  new_env staging; publish "$SHA_A"; mkdir -p "$T/home/.docker/cli-plugins"; touch "$T/home/.docker/cli-plugins/docker-compose"
  out="$(D verify "$SHA_A-staging")"; expect_refused "gh_executables/plugin per-user Compose plugin refused" "per-user Docker CLI plugins" "$out"
  new_env staging; publish "$SHA_A"; mkdir -p "$T/home/.docker"; printf '{"cliPluginsExtraDirs":["/evil"]}' >"$T/home/.docker/config.json"
  out="$(D verify "$SHA_A-staging")"; expect_refused "gh_executables/plugindir extra plugin directories refused" "per-user Docker CLI plugins" "$out"
  new_env staging; publish "$SHA_A"; out="$(D verify "$SHA_A-staging")"; expect_ok "gh_executables/control clean set accepted" "release verified" "$out"
}

t_path_jobs() { # backup.sh and run-job.sh do not take programs from the caller either
  evil_setup; rm -rf $FAKE/att; cp -r "$T/evilfake/att" $FAKE/att
  D deploy "$SHA_A-staging" --no-migrate >/dev/null; backup_env
  (cd $E && env PATH="$T/evil:$PATH" BASH_ENV="$T/evil/bash-env" ./backup/backup.sh $E) >/dev/null 2>&1
  [[ ! -e "$T/evil/docker-ran" ]] && ok "path_jobs/backup the caller's docker was not used" || ko "path_jobs/backup the caller's docker RAN"
  grep -q 'backup ok' $E/logs/backup.log && ok "path_jobs/backup-control the backup itself ran" || ko "path_jobs/backup-control no backup" "$(tail -n 2 $E/logs/backup.log)"
  printf '#!/bin/sh\ntouch %s\ncat >/dev/null\nprintf 200\n' "$T/evil/curl-ran" >"$T/evil/curl"; chmod 755 "$T/evil/curl"
  (cd $E && env PATH="$T/evil:$PATH" BASH_ENV="$T/evil/bash-env" ./cron/run-job.sh $E sweep-lockouts) >/dev/null 2>&1
  [[ ! -e "$T/evil/curl-ran" ]] && ok "path_jobs/job the caller's curl (it would get the bearer) was not used" || ko "path_jobs/job the caller's curl ran"
}

# ------------------------------------------------------- database credentials

backup_env() {
  printf 'BACKUP_IMAGE=%s\nBACKUP_DATABASE_URL=postgresql://backup_ro:BKPW@db.invalid/app\nAGE_RECIPIENT=age1x\nR2_BACKUP_ACCOUNT_ID=0123456789abcdef0123456789abcdef\nR2_BACKUP_JURISDICTION=eu\nR2_BACKUP_BUCKET=sc-staging-backups\nR2_BACKUP_ACCESS_KEY_ID=writer-id\nR2_BACKUP_SECRET_ACCESS_KEY=writer-secret\nPATH=/evil\nLD_PRELOAD=/evil.so\n' \
    "$(sed -n 's/^tools=//p' $E/state/current-release)" >$E/backup.env; chmod 600 $E/backup.env
}
t_cred_role_check() {
  new_env staging; publish "$SHA_A"; migrate_env
  D deploy "$SHA_A-staging" --migrate --backward-compatible >/dev/null
  grep '^role-check:' $FAKE/run-envkeys.log | grep -q 'DATABASE_URL' && ko "cred_role_check/1 a database URL in the container's environment" "$(grep '^role-check:' $FAKE/run-envkeys.log)" || ok "cred_role_check/1 no database URL in the container's environment"
  grep -q ':pw@' $FAKE/calls.log && ko "cred_role_check/2 password on a docker command line" || ok "cred_role_check/2 no password on a docker command line"
  check "cred_role_check/3 both URLs arrive on standard input" "$(sed 's/=.*//' $FAKE/stdin.role-check 2>/dev/null | tr '\n' ' ')" "RUNTIME_DATABASE_URL MIGRATION_DATABASE_URL -- "
  ls $E/state/.tmp.* >/dev/null 2>&1 && ko "cred_role_check/4 temporary file left" || ok "cred_role_check/4 no temporary credential file left"
}
t_cred_backup() {
  new_env staging; publish "$SHA_A"; D deploy "$SHA_A-staging" --no-migrate >/dev/null; backup_env
  printf 'TEST-SIGNING-KEY\n' >$E/backup-signing.key; chmod 600 $E/backup-signing.key
  (cd $E && ./backup/backup.sh $E) >/dev/null 2>&1
  check "cred_backup/1 exactly the allowed settings reach the container" "$(grep '^backup:' $FAKE/run-envkeys.log | tail -n 1 | sed 's/^backup://' | tr ' ' '\n' | grep . | sort | tr '\n' ' ')" \
    "AGE_RECIPIENT BACKUP_PREFIX BACKUP_SIGNING_KEY_STDIN R2_BACKUP_ACCESS_KEY_ID R2_BACKUP_ACCOUNT_ID R2_BACKUP_BUCKET R2_BACKUP_JURISDICTION R2_BACKUP_SECRET_ACCESS_KEY "
  check "cred_backup/2 database URL, then the signing key, on standard input" "$(cat $FAKE/stdin.backup 2>/dev/null | tr '\n' '|')" "BACKUP_DATABASE_URL=postgresql://backup_ro:BKPW@db.invalid/app|--|TEST-SIGNING-KEY|"
  grep -q 'BKPW\|writer-secret\|TEST-SIGNING-KEY' $FAKE/calls.log $E/logs/backup.log && ko "cred_backup/3 a secret on a command line or in the log" || ok "cred_backup/3 no secret on a command line or in the log"
  ls $E/state/.backup-env.* >/dev/null 2>&1 && ko "cred_backup/4 temporary file left" || ok "cred_backup/4 temporary file removed"
}

# ------------------------------------------- earlier self-review (2026-12-02)

t_m1() {
  local out
  new_env staging; publish "$SHA_A"; printf 'OTHER=x\n' >$E/migrate.env; chmod 600 $E/migrate.env
  out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "m1/1 migrate.env without DATABASE_URL refused" "migrate.env has no DATABASE_URL" "$out"
  grep -q '^migrate ' $FAKE/migrate.log 2>/dev/null && ko "m1/2 a migration ran" || ok "m1/2 no migration ran"
  printf 'DATABASE_URL=postgresql://sc_runtime:pw@db.invalid:5432/app?sslmode=require\n' >$E/migrate.env
  out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "m1/3 the runtime credential as migration credential refused" "migrate.env DATABASE_URL equals the runtime credential" "$out"
  migrate_env; D deploy "$SHA_A-staging" --migrate --backward-compatible >/dev/null
  grep -q 'role-check --migration-required' $FAKE/calls.log && ok "m1/4 role check told that the migration credential is mandatory" || ko "m1/4 flag missing"
}
t_m2() {
  new_env staging; publish "$SHA_A"; publish "$SHA_B"; publish "$SHA_C"; migrate_env
  D deploy "$SHA_A-staging" --no-migrate >/dev/null; touch "$FAKE/bad/$(app_hex "$SHA_C")"
  local out; out="$(D deploy "$SHA_C-staging" --migrate --backward-compatible)"; expect_refused "m2/setup migrating release rejected at the candidate" "release rejected before the switch" "$out"
  rm -f "$FAKE/bad/$(app_hex "$SHA_C")"; D deploy "$SHA_B-staging" --no-migrate >/dev/null
  out="$(D rollback)"; expect_refused "m2/1 rollback past that migration needs --schema-compatible" "a release after $SHA_A-staging ran migrations" "$out"
}
t_l1() {
  local out holder
  new_env staging; publish "$SHA_A"; migrate_env; D deploy "$SHA_A-staging" --no-migrate >/dev/null; D stop --recovery --wait 5 >/dev/null
  out="$(D migrate-status "$SHA_A-staging")"; expect_refused "l1/1 migrate-status refused during a freeze" "MAINTENANCE flag present" "$out"
  new_env staging; publish "$SHA_A"; migrate_env; mkdir -p $E/state
  ( exec 9>$E/state/ops.lock; flock 9; touch "$T/held"; sleep 8 ) & holder=$!
  wait_for "$T/held"; out="$(D migrate-status "$SHA_A-staging")"; wait "$holder"; rm -f "$T/held"
  expect_refused "l1/2 migrate-status refused while the lock is held" "another operation holds the environment lock" "$out"
}
t_l2() {
  local out c k
  while IFS='~' read -r -u 3 c k; do
    new_env staging; publish "$SHA_A"; sed -i "/^${c%%=*}=/d" $E/deploy.conf; printf '%s\n' "$c" >>$E/deploy.conf
    out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "l2/${c%%=*} $(printf '%q' "$c") refused" "$k" "$out"
  done 3<<'CASES'
APP_PORT=12001x~APP_PORT must be a whole number
KEEP_RELEASES=two~KEEP_RELEASES must be a whole number
APP_CPUS=1.0;x~APP_CPUS must be a decimal number
APP_MEM_LIMIT=768mb~APP_MEM_LIMIT must look like 768m
APP_HEALTH_INTERVAL=30~APP_HEALTH_INTERVAL must look like 30s
CASES
}
t_t1() {
  local live out
  for live in STRIPE_SECRET_KEY=sk_live_TESTFAKE STRIPE_RESTRICTED_KEY=rk_live_TESTFAKE; do
    new_env staging; publish "$SHA_A"; sed -i 's/^STRIPE_SECRET_KEY=/STRIPE_WEBHOOK_SECRET=/' $E/app.env; printf '%s\n' "$live" >>$E/app.env
    out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "t1/${live%%=*} live value refused" "staging resolves a LIVE Stripe secret key" "$out"
  done
  new_env staging; publish "$SHA_A"; migrate_env; printf 'STRIPE_SECRET_KEY=sk_live_TESTFAKE\n' >>$E/migrate.env
  out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "t1/migrate.env live value refused" "staging resolves a LIVE Stripe secret key" "$out"
}
t_t2() { # a stray candidate and a one-off container that only stop can remove
  two_releases; touch $FAKE/oneoff/candidate $FAKE/oneoff/sc-migrate-run-1
  D stop --recovery --wait 5 >/dev/null
  [[ ! -e $FAKE/oneoff/candidate && ! -e $FAKE/oneoff/sc-migrate-run-1 ]] && ok "t2/1 stop removes stray one-off containers" || ko "t2/1 left behind" "$(ls $FAKE/oneoff)"
}

# ------------------------------------------------------------------------ run
if (($# == 0)); then set -- $(declare -F | sed -n 's/^declare -f t_//p'); fi
for t in "$@"; do
  echo "== $t"
  "t_$t"
done
printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
