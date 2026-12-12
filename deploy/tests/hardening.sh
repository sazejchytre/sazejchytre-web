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
  D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"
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

t_l4_start_in_flight() { # past the gate before it closed, reported as running only later
  two_releases; touch $FAKE/barrier_starting
  start_bg deploy "$SHA_B-staging" --no-migrate; wait_for $FAKE/reached_starting
  local out; out="$(D stop --recovery --wait 1)"
  check "l4_start_in_flight/1 freeze set" "$(frozen_now)" yes
  touch $FAKE/release_starting; wait "$BG"
  check "l4_start_in_flight/2 a start caught halfway does not come up afterwards" "$(running)" false
  out="$(D stop --recovery --wait 5)"; expect_ok "l4_start_in_flight/3 the second stop succeeds" "application stopped, candidate" "$out"
}

t_l4_not_removed() { # a container that cannot be removed is never reported as stopped
  two_releases; touch $FAKE/rm_fails
  local out; out="$(D stop --recovery --wait 5)"
  expect_refused "l4_not_removed/1 stop does not claim success" "could not confirm that the application is stopped" "$out"
  check "l4_not_removed/2 the freeze holds" "$(frozen_now)" yes
}

t_l4_logs_kept() {
  two_releases; D stop --recovery --wait 5 >/dev/null
  ls $E/logs/stopped-*.log >/dev/null 2>&1 && ok "l4_logs_kept/1 the stopped application's log is kept" || ko "l4_logs_kept/1 no log kept"
}

t_l4_stop_during_resume() {
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"; touch $FAKE/barrier_up_after
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_up_after
  ( D stop --recovery --wait 60 ) >"$T/stop.log" 2>&1 & local s=$!
  sleep 2; touch $FAKE/release_up_after; wait "$BG"; wait "$s"
  check "l4_stop_during_resume/1 the freeze is still set" "$(frozen_now)" yes
  check "l4_stop_during_resume/2 application stopped" "$(running)" false
}

t_l4_stop_before_unfreeze() { # the candidate is healthy, the stop lands just before the flag is lifted
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"; touch $FAKE/barrier_cand_stop
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_cand_stop
  D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_cand_stop; wait "$BG"
  check "l4_stop_before_unfreeze/1 the resume cannot lift the newer freeze" "$(frozen_now)" yes
  expect_refused "l4_stop_before_unfreeze/2 the resume says so" "a new recovery stop was requested during the resume" "$(cat "$T/bg.log")"
  check "l4_stop_before_unfreeze/3 application stopped" "$(running)" false
}

t_l4_resume_killed() { # killed while it checks the release: the application has not started
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"; touch $FAKE/barrier_run_before
  local ups; ups="$(grep -c '^up ' $FAKE/switch.log)"
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_run_before
  kill -KILL "$BG"; wait "$BG" 2>/dev/null; touch $FAKE/release_run_before
  check "l4_resume_killed/0 the application was not started" "$(grep -c '^up ' $FAKE/switch.log)$(running)" "${ups}false"
  local out; out="$(D deploy "$SHA_B-staging" --no-migrate)"; expect_refused "l4_resume_killed/1 deploy refused after a killed resume" "MAINTENANCE flag present" "$out"
  out="$(D status)"; grep -q 'gate open while MAINTENANCE is set' <<<"$out" && ok "l4_resume_killed/2 status names the state" || ko "l4_resume_killed/2 status" "$out"
  D stop --recovery --wait 5 >/dev/null; check "l4_resume_killed/3 stop closes it again" "$(running)$(frozen_now)" falseyes
  [[ ! -e $E/state/gate/open ]] && ok "l4_resume_killed/4 gate closed" || ko "l4_resume_killed/4 gate open"
}

t_l4_resume_order() { # nothing is in service before the freeze is lifted
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"; touch $FAKE/barrier_up_before
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_up_before
  check "l4_resume_order/1 the freeze is lifted before the application starts" "$(frozen_now)$(running)" nofalse
  touch $FAKE/release_up_before; wait "$BG"
  check "l4_resume_order/2 then it runs" "$(running)" true
}

t_l4_resume_in_service() { # healthy as a candidate, not in service: a freeze of its own
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"
  local before out; before="$(freeze_now)"
  touch $FAKE/barrier_up_after
  start_bg resume --signoff $E/signoff --confirm "$SHA_A-staging"; wait_for $FAKE/reached_up_after
  touch "$FAKE/bad/$(app_hex "$SHA_A")" $FAKE/release_up_after; wait "$BG"
  expect_refused "l4_resume_in_service/1 refused" "not healthy in service: frozen again" "$(cat "$T/bg.log")"
  check "l4_resume_in_service/2 frozen and stopped" "$(frozen_now)$(running)" yesfalse
  rm -f "$FAKE/bad/$(app_hex "$SHA_A")"
  out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"
  expect_refused "l4_resume_in_service/3 the same sign-off cannot lift the new freeze" "sign-off is for another recovery stop" "$out"
  [[ "$(freeze_now)" != "$before" ]] && ok "l4_resume_in_service/4 the freeze has a new id" || ko "l4_resume_in_service/4 same id"
}

t_l4_signoff() { # what a sign-off and the verifier must say, one defect at a time
  local out name
  refused() { # refused <name> <pattern>
    out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"; expect_refused "l4_signoff/$1" "$2" "$out"
    check "l4_signoff/$1 still frozen and stopped" "$(frozen_now)$(running)" yesfalse
  }
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null
  for name in restore_id owner environment release freeze_id reconciliation_report_sha256; do
    signoff "$SHA_A"; sed -i "/^$name=/d" $E/signoff; refused "without $name" "must contain $name="
  done
  signoff "$SHA_A"; sed -i 's/^environment=.*/environment=production/' $E/signoff; refused "other environment" "another environment"
  signoff "$SHA_B"; refused "other release" "the sign-off is for release"
  signoff "$SHA_A"; D stop --recovery --wait 5 >/dev/null; refused "of an earlier freeze" "for another recovery stop"
  signoff "$SHA_A"; sed -i 's/^restore_id=.*/restore_id=a b/' $E/signoff; refused "malformed restore id" "restore_id may hold"
  signoff "$SHA_A"; sed -i 's/sha256=.*/sha256=zz/' $E/signoff; refused "malformed report" "must be a SHA-256"
  signoff "$SHA_A"; echo owner=other >>$E/signoff; refused "key twice" "names owner twice"
  signoff "$SHA_A"; echo "x" >>$E/signoff; refused "other text" "plain key=value lines only"
  signoff "$SHA_A"; mv $E/signoff "$T/so"; ln -s "$T/so" $E/signoff; refused "symbolic link" "resume needs --signoff"; rm $E/signoff
  signoff "$SHA_A"
  verifier_says 1 "$VERIFIED"; refused "verifier exit 1" "verifier refused"
  verifier_says 0 true; refused "verifier silent" "did not confirm this recovery"
  verifier_says 0 'echo RECOVERY-VERIFIED'; refused "verifier vague" "did not confirm this recovery"
  verifier_says 0 "$VERIFIED; echo done"; refused "confirmation not the last line" "did not confirm this recovery"
  verifier_says 0 'echo "RECOVERY-VERIFIED environment=$e release=$r freeze_id=old restore_id=$id report_sha256=$rep"'; refused "verifier of another freeze" "did not confirm this recovery"
  verifier_says 0 "$VERIFIED"; chmod 722 $E/verifier; refused "verifier writable by others" "verifier must be a regular file"
  verifier_says 0 "$VERIFIED"; mv $E/verifier "$T/v"; ln -s "$T/v" $E/verifier; refused "verifier a symbolic link" "verifier must be a regular file"; rm $E/verifier
  verifier_says 0 "$VERIFIED"
  out="$(D resume --signoff $E/signoff --confirm "$SHA_A-staging")"; expect_ok "l4_signoff/control the complete sign-off is accepted" "resumed" "$out"
  unset -f refused
}

t_l4_resume_unhealthy() {
  two_releases; recovery_ready; D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"; touch "$FAKE/bad/$(app_hex "$SHA_A")"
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
  out="$(D rollback)"; expect_refused "m2/1 rollback past that migration needs --schema-compatible" "declared backward compatible with it; pass --schema-compatible" "$out"
}

# ------------------------------------------------------ rollback and the schema

rollback_to() { D rollback --to "$REPO_IMG@sha256:$(app_hex "$1")" "${@:2}"; }
migrating() { D deploy "$1-staging" --migrate --backward-compatible >/dev/null; }
plain() { D deploy "$1-staging" --no-migrate >/dev/null; }
four_releases() { new_env staging; migrate_env; local s; for s in "$SHA_A" "$SHA_B" "$SHA_C" "$SHA_D"; do publish "$s"; done; }
no_start() { # no_start <name> <release that must still run>
  image_is "$2" && [[ "$(running)" == true && ! -e $E/state/pending ]] && ok "$1 nothing was switched" || ko "$1 something was switched" "$(cat $FAKE/app.image)"
}

t_rb_declared() { # one migration, started from the target
  four_releases; plain "$SHA_A"; migrating "$SHA_B"
  local out; out="$(rollback_to "$SHA_A")"; expect_refused "rb_declared/1 asks for --schema-compatible" "pass --schema-compatible" "$out"
  no_start "rb_declared/2" "$SHA_B"
  out="$(rollback_to "$SHA_A" --schema-compatible)"; expect_ok "rb_declared/3 then allowed" "rollback accepted" "$out"
}
t_rb_two_steps() { # two migrations: the second was never declared compatible with the target
  four_releases; plain "$SHA_A"; migrating "$SHA_B"; migrating "$SHA_C"
  local out; out="$(rollback_to "$SHA_A" --schema-compatible)"
  expect_refused "rb_two_steps/1 refused, whatever is passed" "ROLLBACK REFUSED: a migration after .* did not start from it" "$out"
  no_start "rb_two_steps/2" "$SHA_C"
  out="$(rollback_to "$SHA_B" --schema-compatible)"; expect_ok "rb_two_steps/3 control: one step back is allowed" "rollback accepted" "$out"
}
t_rb_no_reset() { # stop, resume or a returned reconcile does not hide a migration
  four_releases; recovery_ready; plain "$SHA_A"; touch "$FAKE/bad/$(app_hex "$SHA_C")"; migrating "$SHA_C"; rm -f "$FAKE/bad/$(app_hex "$SHA_C")"
  D stop --recovery --wait 5 >/dev/null; signoff "$SHA_A"; D resume --signoff $E/signoff --confirm "$SHA_A-staging" >/dev/null
  plain "$SHA_B"
  local out; out="$(rollback_to "$SHA_A")"; expect_refused "rb_no_reset/1 the migration before the resume still counts" "pass --schema-compatible" "$out"
  four_releases; plain "$SHA_A"; migrating "$SHA_B"
  printf '2026-01-01T00:00:00Z reconcile-return %s - migrated=no\n' "$REPO_IMG@sha256:$(app_hex "$SHA_A")" >>$E/state/history
  printf '2026-01-01T00:00:00Z rejected %s %s-staging migrated=no\n' "$REPO_IMG@sha256:$(app_hex "$SHA_A")" "$SHA_A" >>$E/state/history
  out="$(rollback_to "$SHA_A")"; expect_refused "rb_no_reset/2 nor do other lines that name the target" "pass --schema-compatible" "$out"
}
t_rb_restored() { # after a completed recovery only the resumed release is known to work
  four_releases; recovery_ready; plain "$SHA_A"; plain "$SHA_B"
  D stop --recovery --wait 5 >/dev/null; signoff "$SHA_B"; D resume --signoff $E/signoff --confirm "$SHA_B-staging" >/dev/null
  local out; out="$(rollback_to "$SHA_A" --schema-compatible)"
  expect_refused "rb_restored/1 a release from before the recovery is refused" "ROLLBACK REFUSED: a recovery was completed" "$out"
  no_start "rb_restored/2" "$SHA_B"
  plain "$SHA_C"; out="$(rollback_to "$SHA_B")"; expect_ok "rb_restored/3 control: the resumed release is a target" "rollback accepted" "$out"
}
t_rb_old_history() { # a history line without from= vouches for nothing
  four_releases; plain "$SHA_A"; migrating "$SHA_B"; sed -i 's/ from=.*//' $E/state/history
  local out; out="$(rollback_to "$SHA_A" --schema-compatible)"; expect_refused "rb_old_history/1 refused" "ROLLBACK REFUSED: a migration after" "$out"
}
t_rb_deploy_back() { # deploy is not a way around the rollback rules
  four_releases; plain "$SHA_A"; migrating "$SHA_B"; echo behind >"$FAKE/compare/$SHA_B...$SHA_A"; echo diverged >"$FAKE/compare/$SHA_B...$SHA_C"
  local out; out="$(D deploy "$SHA_A-staging" --no-migrate)"; expect_refused "rb_deploy_back/1 an older release" "does not contain $SHA_B" "$out"
  out="$(D deploy "$SHA_A-staging" --migrate --backward-compatible)"; expect_refused "rb_deploy_back/2 with --migrate too" "does not contain $SHA_B" "$out"
  out="$(D deploy "$SHA_C-staging" --no-migrate)"; expect_refused "rb_deploy_back/3 a diverged commit" "does not contain $SHA_B" "$out"
  no_start "rb_deploy_back/4" "$SHA_B"
  grep -q "^migrate .*$(hex_of "$SHA_A-staging-mig")" $FAKE/migrate.log && ko "rb_deploy_back/5 its migrator ran" || ok "rb_deploy_back/5 its migrator did not run"
  out="$(D deploy "$SHA_D-staging" --no-migrate)"; expect_ok "rb_deploy_back/6 control: a commit that contains the migration" "release accepted" "$out"
  four_releases; plain "$SHA_A"; touch $FAKE/migrate_fail; migrating "$SHA_B"; rm $FAKE/migrate_fail; echo behind >"$FAKE/compare/$SHA_B...$SHA_C"
  out="$(D deploy "$SHA_C-staging" --no-migrate)"; expect_refused "rb_deploy_back/7 a failed migration counts: it may have been applied" "does not contain $SHA_B" "$out"
}

# -------------------------------------------------------- administrator command

ADMIN_PW='Synthetic-Password-for-the-test-1'
admin_env() { new_env staging; publish "$SHA_A"; rm -f $FAKE/admin.log $FAKE/stdin.admin; }
A() { (cd $E && printf '%s\n' "$ADMIN_PW" | ./deploy.sh admin "$SHA_A-staging" "$@") 2>&1; }
no_admin_run() { grep -q '^admin ' $FAKE/admin.log 2>/dev/null && ko "$1: the command ran" || ok "$1: nothing ran"; }

t_admin_runs() {
  admin_env
  local out; out="$(A init --email admin@example.invalid --name 'Test Admin' --password-stdin)"
  expect_ok "admin_runs/1 init" "administrator command finished: init" "$out"
  grep -q 'src/scripts/admin-access.ts init --email admin@example.invalid --name Test Admin --password-stdin' $FAKE/admin.log && ok "admin_runs/2 the private command ran with its options" || ko "admin_runs/2 options" "$(cat $FAKE/admin.log)"
  check "admin_runs/3 the password arrives on standard input" "$(cat $FAKE/stdin.admin)" "$ADMIN_PW"
  grep -rqF "$ADMIN_PW" $E $FAKE/calls.log $FAKE/admin.log && ko "admin_runs/4 the password is in a file or on a command line" || ok "admin_runs/4 no password in a file, a log or on a command line"
  grep -q 'admin@example' $E/deploy.log && ko "admin_runs/5 the address is in deploy.log" || ok "admin_runs/5 no address in deploy.log"
  for c in status 'verify --email admin@example.invalid --password-stdin' 'recover --id 3 --password-stdin'; do
    # shellcheck disable=SC2086
    out="$(A $c)"; expect_ok "admin_runs/6 ${c%% *}" "administrator command finished: ${c%% *}" "$out"
  done
}
t_admin_isolation() {
  admin_env; A status >/dev/null
  local keys; keys="$(grep '^admin:' $FAKE/run-envkeys.log | tail -n 1)"
  for k in DATABASE_URL PAYLOAD_SECRET SC_START_TOKEN; do grep -q " $k " <<<"$keys " && ok "admin_isolation/1 $k is passed" || ko "admin_isolation/1 $k missing" "$keys"; done
  local f; f="$(grep -v '^#' $E/admin-placeholders.env | grep -c .)"
  check "admin_isolation/2 exactly the placeholders and those" "$(sed 's/^admin://' <<<"$keys" | tr ' ' '\n' | grep -c .)" "$((f + 4))"
  grep -q "$SECRET_MARK\|test-cron-secret" $FAKE/admin.log $FAKE/calls.log && ko "admin_isolation/3 an application secret was passed" || ok "admin_isolation/3 no other application secret"
  grep -q 'network create --internal' $FAKE/admin.log && ok "admin_isolation/4 an internal network" || ko "admin_isolation/4 network"
  local line; line="$(grep '^admin ' $FAKE/admin.log)"
  [[ "$line" == *"--network sazejchytre-staging-admin "* && "$line" == *"--add-host db.invalid:10.9.9.2"* && "$line" == *"--dns 127.0.0.1"* && "$line" != *"--network bridge"* ]] && ok "admin_isolation/5 only that network, the database's name leads to the relay" || ko "admin_isolation/5 wiring" "$line"
  for o in '--read-only' '--cap-drop ALL' 'no-new-privileges:true' '--log-driver none' '--memory 768m' '/run/sc-start-gate.sh node'; do [[ "$line" == *"$o"* ]] && ok "admin_isolation/6 $o" || ko "admin_isolation/6 $o" "$line"; done
  [[ "$line" == *"sha256:$(hex_of "$SHA_A-staging-mig")"* ]] && ok "admin_isolation/7 the verified release's migrator, by digest" || ko "admin_isolation/7 image" "$line"
  line="$(grep '^relay ' $FAKE/admin.log)"
  [[ "$line" == *" db.invalid 5432" && "$line" != *DATABASE* && "$line" != *--env* && "$line" != *" -e SC"* ]] && ok "admin_isolation/8 the relay knows one destination and no secret" || ko "admin_isolation/8 relay" "$line"
  grep -q 'network rm sazejchytre-staging-admin' $FAKE/admin.log && ok "admin_isolation/9 the network is removed" || ko "admin_isolation/9 left behind"
  ls $E/state/.tmp.* >/dev/null 2>&1 && ko "admin_isolation/10 temporary file left" || ok "admin_isolation/10 no temporary file left"
}
t_admin_password_arguments() {
  local out args
  while IFS='~' read -r -u 3 args; do
    admin_env
    # shellcheck disable=SC2086
    out="$(A $args)"; expect_refused "admin_password_arguments/${args// /_}" "a password is never an argument" "$out"
    no_admin_run "admin_password_arguments/${args// /_}"; grep -q 'hunter2' <<<"$out" && ko "admin_password_arguments/printed" || true
  done 3<<'CASES'
init --email admin@example.invalid --name x --password hunter2
init --email admin@example.invalid --name x --password=hunter2
init --email admin@example.invalid --name x --passwd hunter2
init --email admin@example.invalid --name x hunter2
CASES
}
t_admin_refusals() {
  local out
  r() { expect_refused "admin_refusals/$1" "$2" "$3"; no_admin_run "admin_refusals/$1"; }
  admin_env; r "unknown action" "admin needs one of" "$(A delete)"
  admin_env; r "unknown option" "unknown option --force" "$(A status --force)"
  admin_env; r "init without address" "needs --email" "$(A init --name x --password-stdin)"
  admin_env; r "no terminal" "no terminal for the hidden password prompt" "$(A init --email a@example.invalid --name x)"
  admin_env; rm -f $FAKE/att/*; r "unattested release" "no valid build provenance" "$(A status)"
  admin_env; D deploy "$SHA_A-staging" --no-migrate >/dev/null; D stop --recovery --wait 5 >/dev/null; r "frozen" "MAINTENANCE flag present" "$(A status)"
  admin_env; mkdir -p $E/state/gate; r "closed gate" "start gate closed" "$(A status)"
  for url in 'postgresql://u:p@127.0.0.1:5432/app' 'postgresql://u:p@localhost/app' 'postgresql://u:p@a.invalid,b.invalid/app' 'postgresql://u:p@db.invalid/app?host=evil.invalid' 'postgresql://u:p@db.invalid/app?sslmode=require&hostaddr=10.0.0.1' 'postgresql://u:p@/app'; do
    admin_env; sed -i "s#^DATABASE_URL=.*#DATABASE_URL=$url#" $E/app.env; r "${url##*@}" "must name one database host" "$(A status)"
  done
  admin_env; printf 'DATABASE_URL=postgresql://u:p@evil.invalid/app\n' >>$E/admin-placeholders.env; r "placeholder database" "must not set DATABASE_URL" "$(A status)"
  admin_env; rm $E/admin-placeholders.env; r "no placeholders" "missing .*admin-placeholders.env" "$(A status)"
  new_env production; publish "$SHA_A"
  out="$(cd $E && printf '%s\n' "$ADMIN_PW" | ./deploy.sh admin "$SHA_A-production" init --email a@example.invalid --name x --password-stdin 2>&1)"; r "production without --confirm" "production requires --confirm" "$out"
  unset -f r
}
t_admin_outcomes() {
  local rc pattern out
  while IFS='~' read -r -u 3 rc pattern; do
    admin_env; echo "$rc" >$FAKE/admin_rc; out="$(A status)"; expect_refused "admin_outcomes/$rc" "$pattern" "$out"
    grep -q 'network rm' $FAKE/admin.log && ok "admin_outcomes/$rc cleaned up" || ko "admin_outcomes/$rc left behind"
  done 3<<'CASES'
1~failed \(exit 1\)
2~refused; nothing was changed
3~temporarily locked
4~could not be confirmed
75~recovery started
CASES
}
t_admin_freeze_race() { # the freeze lands while the command is about to start
  admin_env; touch $FAKE/barrier_admin
  ( cd $E && printf '%s\n' "$ADMIN_PW" | ./deploy.sh admin "$SHA_A-staging" status >"$T/bg.log" 2>&1 ) & BG=$!
  wait_for $FAKE/reached_admin; D stop --recovery --wait 1 >/dev/null; touch $FAKE/release_admin; wait "$BG"
  expect_refused "admin_freeze_race/1 refused by the start gate" "recovery started: the administrator command did not run" "$(cat "$T/bg.log")"
  no_admin_run "admin_freeze_race/2"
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
