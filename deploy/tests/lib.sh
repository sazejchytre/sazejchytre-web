# Shared by run.sh, hardening.sh and mutation.sh (sourced, with $REPO set):
# a disposable environment directory, the stubs, published releases, asserts.
# shellcheck shell=bash
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
E="$T/env"
export FAKE="$T/fake"
export PATH="$T/stubs:$PATH"
mkdir -p "$T/stubs" "$T/home" && cp "$REPO"/deploy/tests/stubs/* "$T/stubs/"
# The scripts run with a clean environment, so the stubs cannot find their
# state through a variable: its path is written into them.
sed -i -e "s#\${FAKE:[?][^}]*}#$FAKE#g" -e "s#\${FAKE:-[^}]*}#$FAKE#g" "$T/stubs"/*
chmod 755 "$T/stubs"/*
# What is tested: the candidate, or (mutation.sh) another copy of deploy/.
SRC="${SRC:-$REPO/deploy}"
TEST_TOKEN=github_pat_TESTONLY0123456789abcdef
PASS=0 FAIL=0
IDENT="https://github.com/sazejchytre/sazejchytre-web/.github/workflows/image.yml@refs/heads/rebuild/v2"
REPO_IMG=ghcr.io/sazejchytre/sazejchytre-web
TOOLS_IMG=ghcr.io/sazejchytre/sazejchytre-backup
SECRET_MARK=sk_test_SECRETVALUE_must_never_be_printed

sha_of() { printf '%s' "$1" | sha256sum | cut -c1-40; }
hex_of() { printf '%s' "$1" | sha256sum | cut -c1-64; }

# The scripts' trusted constants are code, not configuration: the copy under
# test gets the stub directory written into exactly those lines, and the test
# run stops if a line is not there. No variable can do the same in production.
patch_constant() { # patch_constant <file> <sed pattern of the line> <new line>
  [[ "$(grep -c "$2" "$1")" == 1 ]] || { echo "test harness: expected one line $2 in $1" >&2; exit 99; }
  sed -i "s#$2.*#$3#" "$1"
}
patch_scripts() {
  if grep -q '^TRUSTED_PATH=' $E/deploy.sh; then
    patch_constant $E/deploy.sh '^TRUSTED_PATH=' "TRUSTED_PATH=\"$T/stubs:/usr/sbin:/usr/bin:/sbin:/bin\""
    patch_constant $E/deploy.sh '^TRUSTED_UIDS=' "TRUSTED_UIDS=\"0 $(/usr/bin/id -u)\""
    patch_constant $E/deploy.sh '^TRUSTED_ROOT=' "TRUSTED_ROOT=\"$T\""
    patch_constant $E/deploy.sh '^USER_HOME=' "USER_HOME=\"$T/home\""
    patch_constant $E/backup/backup.sh '^TRUSTED_PATH=' "TRUSTED_PATH=\"$T/stubs:/usr/sbin:/usr/bin:/sbin:/bin\""
    patch_constant $E/backup/backup.sh '^USER_HOME=' "USER_HOME=\"$T/home\""
    patch_constant $E/cron/run-job.sh '^PATH="/usr/sbin' "PATH=\"$T/stubs:/usr/sbin:/usr/bin:/sbin:/bin\""
  else
    # An older implementation (mutation.sh): it finds the stubs through PATH.
    # Only its 15-minute lock wait is shortened; nothing else changes.
    sed -i -e 's/flock -w 900 9/flock -w 8 9/' -e 's/lock_exclusive 900/lock_exclusive 8/' $E/deploy.sh
  fi
}

new_env() { # new_env <staging|production>
  rm -rf "$E" "$FAKE"; mkdir -p "$E" "$FAKE"/att "$FAKE"/runs "$FAKE"/approvals "$FAKE"/tags "$FAKE"/registry "$FAKE"/compare
  export ENVN="$1"
  cp "$SRC/deploy.sh" "$SRC/compose.yml" $E/
  [[ -f "$SRC/start-gate.sh" ]] && cp "$SRC/start-gate.sh" $E/
  [[ -f "$SRC/admin-placeholders.env" ]] && cp "$SRC/admin-placeholders.env" $E/
  mkdir -p $E/cron $E/backup
  cp "$SRC/cron/run-job.sh" $E/cron/; cp "$SRC/backup/backup.sh" $E/backup/
  chmod 700 $E/deploy.sh $E/cron/run-job.sh $E/backup/backup.sh
  patch_scripts
  rm -rf "$T/home"; mkdir -p "$T/home"
  printf '%s\n' "$TEST_TOKEN" >$E/gh-token; chmod 600 $E/gh-token
  printf '%s' "$TEST_TOKEN" >$FAKE/expected_token
  sed -e 's/^MIN_FREE_DISK_MB=.*//' -e 's/^HEALTH_TIMEOUT_SECONDS=.*/HEALTH_TIMEOUT_SECONDS=9/' \
    "$SRC/environments/$1.conf" >$E/deploy.conf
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
PAYLOAD_SECRET=test-payload-secret-0123456789abcdef0123456789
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

# A completed recovery: the reconciliation verifier and the owner's sign-off.
REPORT="$(hex_of report)"
verifier_says() { # verifier_says <exit code> <printf format of the last line>; $1..$4 as it was called
  cat >$E/verifier <<EOF
#!/bin/sh
while [ \$# -gt 0 ]; do case "\$1" in
  --environment) e="\$2" ;; --release) r="\$2" ;; --freeze-id) f="\$2" ;; --signoff) s="\$2" ;;
esac; shift; [ \$# -eq 0 ] || shift; done
echo "comparing"
id="\$(sed -n 's/^restore_id=//p' "\$s")"; rep="\$(sed -n 's/^reconciliation_report_sha256=//p' "\$s")"
$2
exit $1
EOF
  chmod 700 $E/verifier
}
VERIFIED='echo "RECOVERY-VERIFIED environment=$e release=$r freeze_id=$f restore_id=$id report_sha256=$rep"'
recovery_ready() { # a verifier, so that resume can work
  verifier_says 0 "$VERIFIED"
  sed -i "s|^RECOVERY_RECONCILIATION_VERIFIER=.*|RECOVERY_RECONCILIATION_VERIFIER=$E/verifier|" $E/deploy.conf
}
freeze_now() { sed -n 's/^freeze_id=//p' $E/MAINTENANCE 2>/dev/null; }
signoff() { # signoff <release sha>: for the freeze in force; what the verifier accepts
  printf 'restore_id=r1\nowner=test\nenvironment=%s\nrelease=%s-%s\nfreeze_id=%s\nreconciliation_report_sha256=%s\nreconciliation_report=r1\n' \
    "$ENVN" "$1" "$ENVN" "$(freeze_now)" "$REPORT" >$E/signoff
}
