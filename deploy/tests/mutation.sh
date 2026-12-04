#!/usr/bin/env bash
# Do the tests in hardening.sh detect the defects they are named after?
#
#   bash deploy/tests/mutation.sh          # needs the git history and perl
#
# Every case runs one test against a COPY of deploy/ that has the defect:
#   old <commit>   the earlier implementation, unchanged (except that its
#                  15-minute lock wait is shortened, see lib.sh)
#   mut            this commit with one protection removed
# and passes only if the NAMED assertion fails there (not just any). That the
# same test passes on the candidate is shown by hardening.sh. The candidate
# itself is never modified. This is a list of chosen defects, not complete
# mutation coverage.
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
M="$(mktemp -d)"
trap 'rm -rf "$M"' EXIT
DETECTED=0 MISSED=0

run_case() { # run_case <name> <dir> <test> <assertion>
  local out
  out="$(SRC="$2" bash "$REPO/deploy/tests/hardening.sh" "$3" 2>&1)"
  if { grep -Fq "FAIL  $4 " <<<"$out" || grep -Fxq "FAIL  $4" <<<"$out"; } && ! grep -q 'FAIL  harness\|test harness:' <<<"$out"; then
    DETECTED=$((DETECTED + 1)); printf 'DETECTS  %-44s %s\n' "$1" "$4"
  else
    MISSED=$((MISSED + 1)); printf 'MISSES   %-44s %s\n' "$1" "$4"; grep -E 'PASS|FAIL|harness' <<<"$out" | head -n 12 | sed 's/^/           /'
  fi
}
old() { # old <commit> <test> <assertion>
  local dir="$M/old-$1"
  if [[ ! -d "$dir" ]]; then
    mkdir -p "$dir" && git -C "$REPO" archive "$1" deploy | tar -C "$dir" -xf - || { echo "cannot read $1 (shallow clone?)"; MISSED=$((MISSED + 1)); return; }
  fi
  run_case "old $1: $2" "$dir/deploy" "$2" "$3"
}
mut() { # mut <name> <file> <perl expression> <test> <assertion>
  local dir="$M/mut"
  rm -rf "$dir"; cp -r "$REPO/deploy" "$dir"
  perl -0pi -e "$3" "$dir/$2"
  if cmp -s "$dir/$2" "$REPO/deploy/$2"; then MISSED=$((MISSED + 1)); echo "MISSES   mut $1: the mutation changed nothing"; return; fi
  bash -n "$dir/deploy.sh" || { MISSED=$((MISSED + 1)); echo "MISSES   mut $1: syntax"; return; }
  run_case "mut $1" "$dir" "$4" "$5"
}

echo "== recovery concurrency: the implementation before this remediation"
old 0db22fd l4_lock_timeout l4_lock_timeout/4
old 0db22fd l4_candidate_timeout l4_candidate_timeout/1
old 0db22fd l4_sigkill_orphan l4_sigkill_orphan/2
old 0db22fd l4_orphan_after_resume l4_orphan_after_resume/2
old 0db22fd l4_auto_rollback l4_auto_rollback/1
old 0db22fd l4_rollback_race l4_rollback_race/1
old 0db22fd l4_reconcile_race l4_reconcile_race/1
old 0db22fd l4_stop_during_resume l4_stop_during_resume/1
echo "== recovery concurrency: one protection removed"
mut "gate always open" start-gate.sh 's/^if \[ -z.*?^fi$//ms' l4_lock_timeout l4_lock_timeout/4
mut "gate always open" start-gate.sh 's/^if \[ -z.*?^fi$//ms' l4_sigkill_orphan l4_sigkill_orphan/2
mut "same token for ever" deploy.sh 's/^random_id\(\) \{.*\}$/random_id() { echo constant; }/m' l4_orphan_after_resume l4_orphan_after_resume/2
mut "resume ignores a newer stop" deploy.sh 's/(gate_unfreeze\(\) \{\n).*?\n/$1/' l4_stop_before_unfreeze l4_stop_before_unfreeze/1
mut "only running containers are stopped" deploy.sh 's/  all="\$\(app_containers -a\)" \|\| return 1/  all="\$(app_containers)" || return 1/' l4_start_in_flight l4_start_in_flight/2
mut "an unremoved container is ignored" deploy.sh 's/    d inspect --format .\{\{\.Id\}\}. "\$id" >\/dev\/null 2>&1 && return 1\n/    true\n/; s/    running="\$\(app_containers\)" \|\| return 1\n    if \[\[ -z "\$running" \]\]/    running=""\n    if [[ -z "\$running" ]]/' l4_not_removed l4_not_removed/1
mut "application started before the freeze is lifted" deploy.sh 's/  preflight "\$current" \|\| \{/  APP_IMAGE="\$current" compose up -d --no-deps app; preflight "\$current" || {/' l4_resume_killed l4_resume_killed/0
mut "sign-off not bound to the freeze" deploy.sh 's/  \[\[ "\$\(env_value freeze_id "\$signed"\)" == "\$fid" \]\] \|\| die.*?\n//' l4_resume_in_service l4_resume_in_service/3
mut "verifier answer ignored" deploy.sh 's/  \[\[ "\$\(tail -n 1 <<<"\$answer"\)" == "\$expected" \]\] \|\|\n.*?\n//' l4_signoff "l4_signoff/verifier silent"
mut "verifier ownership ignored" deploy.sh 's/(trusted_verifier\(\) \{\n)/$1  return 0\n/' l4_signoff "l4_signoff/verifier writable by others"
mut "stop does not stop" deploy.sh 's/(stop_app_now\(\) \{\n)/$1  return 0\n/' l4_lock_timeout l4_lock_timeout/2
mut "stop waits before stopping" deploy.sh 's/  stop_app_now \|\| stopped=failed\n\n  # 3/\n  # 3/' l4_lock_timeout l4_lock_timeout/2
mut "failed resume leaves the gate open" deploy.sh 's/with_gate_lock gate_reclose \|\| true/true/' l4_resume_unhealthy l4_resume_unhealthy/3
mut "closed gate alone is not a freeze" deploy.sh 's/ \|\| \[\[ -d "\$GATE_DIR" && ! -s "\$GATE_DIR\/open" \]\]; \}/; }/' l4_gate_without_flag l4_gate_without_flag/1
mut "unrecorded freeze reported as success" deploy.sh 's/  \[\[ \$freeze == ok \]\] \|\| die "the application was stopped but.*?\n//' l4_flag_unwritable l4_flag_unwritable/1

echo "== verification trust boundary: the implementation before this remediation"
old 0db22fd gh_override_var gh_override_var/refused:
old 0db22fd gh_override_path gh_override_path/refused:
old 0db22fd gh_override_bash_env gh_override_bash_env/refused:
old 0db22fd gh_override_function gh_override_function/docker
old 0db22fd gh_environment gh_environment/3
old 0db22fd path_jobs path_jobs/backup
old 0db22fd path_jobs path_jobs/job
echo "== verification trust boundary: one protection removed"
mut "environment not cleaned" deploy.sh 's/^  clean_environment "\$@"\n//m' gh_environment gh_environment/2
mut "gh overridable again" deploy.sh 's/^  clean_environment "\$@"\n//m; s/    exec gh "\$@"/    exec "\${GH:-gh}" "\$@"/' gh_override_var gh_override_var/refused:
mut "PATH inherited" deploy.sh 's/^  clean_environment "\$@"\n//m; s/^PATH="\$TRUSTED_PATH"\n//m' gh_override_path gh_override_path/docker
mut "gh uses the user's configuration" deploy.sh 's/GH_CONFIG_DIR="\$GH_PRIVATE_HOME\/config"/GH_CONFIG_DIR="\$DIR"/' gh_environment gh_environment/4
mut "executables not checked" deploy.sh 's/(check_executables\(\) \{\n)/$1  return 0\n/' gh_executables gh_executables/gh
mut "plugins not checked" deploy.sh 's/  # A per-user Compose plugin.*?\n  fi\n//s' gh_executables gh_executables/plugin
mut "token file mode not checked" deploy.sh 's/  \[\[ "\$mode" == 600 \|\| "\$mode" == 400 \]\] \|\| die "\$GH_TOKEN_FILE.*?\n//' gh_token_file gh_token_file/2

echo "== database credentials"
old 0db22fd cred_role_check cred_role_check/1
old 0db22fd cred_backup cred_backup/1

echo "== earlier self-review: the implementation before it"
old f32c62d m1 m1/1
old f32c62d m1 m1/3
echo "== rollback and the schema"
old 7cd6871 rb_two_steps rb_two_steps/1
old 7cd6871 rb_no_reset rb_no_reset/1
old 7cd6871 rb_no_reset rb_no_reset/2
old 7cd6871 rb_restored rb_restored/1
old 7cd6871 rb_deploy_back rb_deploy_back/1
old 7cd6871 l4_start_in_flight l4_start_in_flight/2
mut "migration source not recorded" deploy.sh 's/ from=%s\\n/\\n/' rb_declared rb_declared/3
mut "migration source ignored" deploy.sh 's/if \(\$6 != "from=" t\) bad = 1; //' rb_two_steps rb_two_steps/1
mut "recovery ignored" deploy.sh 's/    \$2 == "resume" && \$3 != t \{ rec = 1 \}\n//' rb_restored rb_restored/1
mut "deploy may go back" deploy.sh 's/ && ! contains_commit "\$last_migration" "\$\{tag%%-\*\}"; then/ \&\& false; then/' rb_deploy_back rb_deploy_back/1
echo "== administrator command"
mut "application secrets passed" deploy.sh 's/    cat "\$ADMIN_PLACEHOLDERS"\n/    cat "\$APP_ENV"\n/' admin_isolation admin_isolation/2
mut "network with a route out" deploy.sh 's/network create --internal /network create /' admin_isolation admin_isolation/4
mut "another host through the URL" deploy.sh 's/  \[\[ ! "\$url" =~ \[\?\\&\].*?\n//' admin_refusals "admin_refusals/db.invalid/app?host=evil.invalid"
mut "runs during a freeze" deploy.sh 's/  assert_not_frozen "administrator access during.*?\n//; s/  assert_not_frozen "recovery started before the administrator.*?\n//; s/(gate_begin\(\) \{\n)/$1  START_TOKEN=x; return 0\n/' admin_refusals admin_refusals/frozen
echo "== earlier self-review, continued"
old f32c62d l1 l1/1
old f32c62d l1 l1/2
old f32c62d l2 l2/KEEP_RELEASES
old f32c62d l2 l2/APP_CPUS
old f32c62d l2 l2/APP_HEALTH_INTERVAL
echo "== earlier self-review: one protection removed"
mut "live keys not checked" deploy.sh 's/^  check_effective_config\n//m' t1 t1/STRIPE_SECRET_KEY
mut "live keys not checked" deploy.sh 's/^  check_effective_config\n//m' t1 t1/migrate.env
mut "one-off containers left" deploy.sh 's/^  remove_ephemeral_containers\n//m' t2 t2/1

printf '\n%d detected, %d missed\n' "$DETECTED" "$MISSED"
((MISSED == 0))
