#!/bin/bash -p
# sazejchytre.cz — deploy, migrate, roll back one environment on the VPS.
#
# Lives in /srv/sazejchytre/<environment>/ next to compose.yml, deploy.conf
# and app.env (see deploy/README.md for the layout and the runbook).
#
#   ./deploy.sh verify <tag>
#   ./deploy.sh deploy <tag> --no-migrate [--confirm <tag>]
#   ./deploy.sh deploy <tag> --migrate --backward-compatible
#               [--backup-ref <environment>/<stamp>] [--confirm <tag>]
#   ./deploy.sh migrate-status <tag>
#   ./deploy.sh rollback [--to <repo@sha256:…>] [--schema-compatible] [--confirm <tag>]
#   ./deploy.sh reconcile (--return-to-current | --accept-pending)
#   ./deploy.sh status
#   ./deploy.sh stop --recovery [--wait <seconds>]
#   ./deploy.sh resume --signoff <file> --confirm <tag>
#   ./deploy.sh admin <tag> status
#   ./deploy.sh admin <tag> init --email <address> --name <name> [--password-stdin] [--confirm <tag>]
#   ./deploy.sh admin <tag> verify --email <address> [--password-stdin] [--confirm <tag>]
#   ./deploy.sh admin <tag> recover (--email <address> | --id <n> [--email <address>] [--name <name>])
#               [--password-stdin] [--confirm <tag>]
#
# <tag> is `<40-hex commit sha>-<environment>`. A tag is only a pointer: the
# release is the set of digests in a SIGNED RELEASE RECORD (GitHub artifact
# attestation) produced by .github/workflows/image.yml on a trusted ref. A
# release without a verifiable record, CI pass and (production) approval is
# refused. Only digests are recorded and rolled back to.
#
# Run it as ./deploy.sh (not `bash deploy.sh`): the first line starts bash
# without BASH_ENV and without functions inherited from the caller.
#
# What this script never does:
#   - build an image (D-004: no builds on the server);
#   - run a migration without --migrate, with the runtime credential, or any
#     "down" migration;
#   - roll the database back. A rollback changes the application image only.
#     Database recovery is Neon branching / restore / a verified backup, under
#     the D-025 recovery procedure, and is a human decision;
#   - lift a recovery freeze without verified reconciliation (SC-027).

set -Eeuo pipefail
umask 077

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="$DIR/deploy.conf"
APP_ENV="$DIR/app.env"
MIGRATE_ENV="$DIR/migrate.env"
ADMIN_PLACEHOLDERS="$DIR/admin-placeholders.env"
COMPOSE_FILE="$DIR/compose.yml"
STATE_DIR="$DIR/state"
LOG_FILE="$DIR/deploy.log"
MAINTENANCE_FLAG="$DIR/MAINTENANCE"
OPS_LOCK="$STATE_DIR/ops.lock"
GATE_DIR="$STATE_DIR/gate"
GATE_LOCK="$STATE_DIR/gate.lock"
GH_TOKEN_FILE="$DIR/gh-token"

# Trust anchors. Deliberately constants in this file, not in deploy.conf:
# changing what is trusted is a reviewed code change.
TRUSTED_REPO="sazejchytre/sazejchytre-web"
TRUSTED_WORKFLOW_PATH=".github/workflows/image.yml"
CI_WORKFLOW_PATH=".github/workflows/ci.yml"
OIDC_ISSUER="https://token.actions.githubusercontent.com"
RELEASE_PREDICATE="https://sazejchytre.cz/attestations/release/v1"
PROVENANCE_PREDICATE="https://slsa.dev/provenance/v1"
MIN_DOCKER_ENGINE="28.0.0"
MIN_COMPOSE="2.24.0"

TMP_FILES=()
TMP_DIRS=()
START_TOKEN=""
RESUMING=""
ADMIN_RUNNING=""

# ---------------------------------------------------------------------------
# trusted execution environment
#
# What is executed, and with which configuration, must not depend on the
# caller's shell. These are constants (changing them is a reviewed code
# change), never read from the environment:
TRUSTED_PATH="/usr/sbin:/usr/bin:/sbin:/bin"
TRUSTED_UIDS="0"
TRUSTED_ROOT="/"
PATH="$TRUSTED_PATH"
export PATH
USER_HOME="$(getent passwd "$(id -u)" | cut -d: -f6)"

# clean_environment <args...>: an ALLOWLIST, not a denylist. If this process
# was started with anything other than exactly five variables with the
# expected values, replace it with a copy that was. Read from
# /proc/self/environ (what the kernel was given), not from the shell's view,
# so nothing the shell ignores or hides is passed on. There is no "already
# clean" marker that a caller could set.
clean_environment() {
  local uid clean=1 entry n=0
  uid="$(id -u)"
  [[ -r "/proc/$$/environ" ]] || { echo "deploy.sh: cannot read its own environment" >&2; exit 1; }
  while IFS= read -r -d '' entry; do
    n=$((n + 1))
    case "$entry" in
      "PATH=$TRUSTED_PATH" | "HOME=$USER_HOME" | LC_ALL=C | "XDG_RUNTIME_DIR=/run/user/$uid" | DOCKER_HOST=*) ;;
      *) clean=0 ;;
    esac
  done <"/proc/$$/environ"
  [[ $clean == 1 && $n == 5 ]] && return 0
  exec /usr/bin/env -i "PATH=$TRUSTED_PATH" "HOME=$USER_HOME" LC_ALL=C "XDG_RUNTIME_DIR=/run/user/$uid" \
    "DOCKER_HOST=${DOCKER_HOST:-}" /bin/bash -p "$DIR/deploy.sh" "$@"
}

# ---------------------------------------------------------------------------
# helpers

log() {
  local line
  line="$(date -u +%Y-%m-%dT%H:%M:%SZ) [${DEPLOY_ENVIRONMENT:-?}] $*"
  printf '%s\n' "$line" >&2
  printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null || true
}

die() {
  log "ERROR: $*"
  exit 1
}

cleanup_tmp() {
  local f
  # An interrupted resume closes the gate again; SIGKILL cannot be caught
  # (the MAINTENANCE flag stays, see cmd_resume).
  if [[ -n "$RESUMING" ]]; then
    RESUMING=""
    with_gate_lock gate_reclose || true
    stop_app_now >/dev/null 2>&1 || true
  fi
  if [[ -n "$ADMIN_RUNNING" ]]; then
    ADMIN_RUNNING=""
    admin_network_down
  fi
  for f in "${TMP_FILES[@]:-}"; do [[ -n "$f" ]] && rm -f "$f"; done
  for f in "${TMP_DIRS[@]:-}"; do [[ -n "$f" ]] && rm -rf "$f"; done
  return 0
}
trap cleanup_tmp EXIT
trap 'log "interrupted (signal); state/pending, if present, records the unfinished transition"; exit 130' INT TERM HUP

usage() {
  sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 2
}

# Every external command runs with the ops-lock descriptor CLOSED, so a child
# that outlives this script (an orphaned `compose up`) cannot keep holding the
# lock after an interruption.
d() { docker "$@" 9>&-; }

# gh decides whether a release is genuine, so it runs in an environment built
# here from nothing: the fixed executable, an EMPTY private configuration
# directory and home (no aliases, extensions, saved hosts, proxies or cached
# trust material), github.com only, and the token from the environment's own
# file. The token is exported inside the subshell, never put on argv.
g() {
  (
    exec 9>&-
    export HOME="$GH_PRIVATE_HOME" GH_CONFIG_DIR="$GH_PRIVATE_HOME/config" DOCKER_CONFIG="$USER_HOME/.docker" \
      GH_HOST=github.com GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1
    GH_TOKEN="$(cat "$GH_TOKEN_FILE")"
    export GH_TOKEN
    exec gh "$@"
  )
}

GH_PRIVATE_HOME=""
gh_begin() {
  [[ -z "$GH_PRIVATE_HOME" ]] || return 0
  [[ -f "$GH_TOKEN_FILE" && ! -L "$GH_TOKEN_FILE" ]] || die "missing $GH_TOKEN_FILE (read-only GitHub token, mode 600)"
  local mode
  mode="$(stat -c '%a' "$GH_TOKEN_FILE")"
  [[ "$mode" == 600 || "$mode" == 400 ]] || die "$GH_TOKEN_FILE must be mode 600 (is $mode)"
  [[ "$(stat -c '%u' "$GH_TOKEN_FILE")" == "$(id -u)" ]] || die "$GH_TOKEN_FILE must be owned by the deploy user"
  [[ "$(cat "$GH_TOKEN_FILE")" =~ ^[A-Za-z0-9_]{20,255}$ ]] || die "$GH_TOKEN_FILE must hold exactly one token"
  GH_PRIVATE_HOME="$(mktemp -d "$STATE_DIR/.gh.XXXXXX")"
  TMP_DIRS+=("$GH_PRIVATE_HOME")
  mkdir "$GH_PRIVATE_HOME/config"
}

# trusted_path <absolute path>: it and every directory above it (up to
# TRUSTED_ROOT) belong to a trusted owner and are not writable by others.
trusted_path() {
  local p="$1" uid mode
  while :; do
    read -r uid mode < <(stat -L -c '%u %a' "$p" 2>/dev/null) || return 1
    [[ " $TRUSTED_UIDS " == *" $uid "* ]] || return 1
    (((8#$mode & 8#022) == 0)) || return 1
    [[ "$p" == "$TRUSTED_ROOT" || "$p" == / ]] && return 0
    p="$(dirname "$p")"
  done
}

# The executables a verification depends on, and what could replace them.
check_executables() {
  local name path real
  for name in gh docker flock curl ss; do
    path="$(type -P "$name" || true)"
    [[ -n "$path" ]] || die "required program not found in $TRUSTED_PATH: $name"
    real="$(readlink -f "$path")"
    [[ -f "$real" && -x "$real" ]] && trusted_path "$(dirname "$path")" && trusted_path "$real" ||
      die "untrusted executable: $path (it and its directories must belong to root and not be writable by others)"
  done
  # A per-user Compose plugin would be run instead of the system's.
  if [[ -n "$(ls -A "$USER_HOME/.docker/cli-plugins" 2>/dev/null || true)" ]] ||
    grep -q cliPluginsExtraDirs "$USER_HOME/.docker/config.json" 2>/dev/null; then
    die "per-user Docker CLI plugins in $USER_HOME/.docker replace the system's; remove them"
  fi
}

rotate_log() {
  local f="$1" max=$((5 * 1024 * 1024))
  [[ -f "$f" ]] || return 0
  if (($(stat -c %s "$f") > max)); then
    [[ -f "$f.2" ]] && mv -f "$f.2" "$f.3"
    [[ -f "$f.1" ]] && mv -f "$f.1" "$f.2"
    mv -f "$f" "$f.1"
  fi
}

# ---------------------------------------------------------------------------
# configuration files: ONE grammar for every reader
#
# app.env, migrate.env and deploy.conf are read by this script, by Compose
# (env_file) and by `docker run --env-file` (preflight). Their parsers differ
# on quotes, `export`, `KEY: value`, inline comments, `$` interpolation and
# surrounding whitespace. Anything outside the subset on which all three agree
# is refused, as are duplicate keys, so every reader sees the same values.

validate_env_file() {
  local file="$1" n=0 line key
  local -A seen=()
  [[ -f "$file" ]] || die "missing $file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    n=$((n + 1))
    [[ "$line" == *$'\r'* ]] && die "$file:$n: carriage return (use LF line endings)"
    [[ -z "$line" || "$line" =~ ^#.*$ ]] && continue
    if [[ ! "$line" =~ ^([A-Z][A-Z0-9_]*)=([^[:space:]\"\'\$\\#]([^\"\'\$\\]*[^[:space:]\"\'\$\\])?)?$ ]]; then
      die "$file:$n: not a plain KEY=value line (no export, quotes, '\$', backslash, spaces around '=' or at the ends, leading '#')"
    fi
    key="${BASH_REMATCH[1]}"
    [[ "$line" =~ [[:space:]]# ]] && die "$file:$n: '<space>#' would start a comment for Compose but not for docker run"
    [[ -n "${seen[$key]:-}" ]] && die "$file:$n: duplicate $key (first on line ${seen[$key]})"
    seen[$key]=$n
  done <"$file"
}

# Value of KEY from a file that passed validate_env_file. Never logged.
env_value() {
  local key="$1" file="$2"
  sed -n "s/^${key}=//p" "$file"
}

check_secret_file() {
  local file="$1" mode owner
  mode="$(stat -c '%a' "$file")"
  [[ "$mode" == 600 || "$mode" == 400 ]] || die "$file must be mode 600 (is $mode)"
  owner="$(stat -c '%u' "$file")"
  [[ "$owner" == "$(id -u)" ]] || die "$file must be owned by the deploy user"
  validate_env_file "$file"
}

load_conf() {
  [[ -f "$CONF" ]] || die "missing $CONF (copy deploy/environments/<env>.conf)"
  [[ -f "$COMPOSE_FILE" ]] || die "missing $COMPOSE_FILE"
  validate_env_file "$CONF"
  # Nothing is inherited from the calling shell (clean_environment): what
  # Compose interpolates comes from deploy.conf or this script only.
  local key
  for key in DEPLOY_ENVIRONMENT COMPOSE_PROJECT_NAME APP_PORT IMAGE_REPOSITORY \
    TOOLS_REPOSITORY APP_MEM_LIMIT APP_NODE_HEAP_MB APP_CPUS HEALTH_TIMEOUT_SECONDS \
    PREFLIGHT_CANDIDATE KEEP_RELEASES MIN_FREE_DISK_MB TRUSTED_SOURCE_REFS \
    MAX_BACKUP_AGE_MINUTES RECOVERY_RECONCILIATION_VERIFIER DEPLOY_USER; do
    printf -v "$key" '%s' "$(env_value "$key" "$CONF")"
  done
  # Values that reach shell arithmetic or resource limits (empty = default).
  local v
  for key in APP_PORT APP_NODE_HEAP_MB HEALTH_TIMEOUT_SECONDS PREFLIGHT_CANDIDATE KEEP_RELEASES \
    MIN_FREE_DISK_MB MAX_BACKUP_AGE_MINUTES APP_LOG_MAX_FILE; do
    v="$(env_value "$key" "$CONF")"
    [[ -z "$v" || "$v" =~ ^[0-9]{1,9}$ ]] || die "$key must be a whole number"
  done
  for key in APP_CPUS MIGRATE_CPUS; do
    v="$(env_value "$key" "$CONF")"
    [[ -z "$v" || "$v" =~ ^[0-9]{1,2}(\.[0-9]{1,2})?$ ]] || die "$key must be a decimal number such as 1.0"
  done
  for key in APP_MEM_LIMIT MIGRATE_MEM_LIMIT APP_LOG_MAX_SIZE; do
    v="$(env_value "$key" "$CONF")"
    [[ -z "$v" || "$v" =~ ^[0-9]{1,6}[kmg]$ ]] || die "$key must look like 768m"
  done
  v="$(env_value APP_HEALTH_INTERVAL "$CONF")"
  [[ -z "$v" || "$v" =~ ^[0-9]{1,4}[sm]$ ]] || die "APP_HEALTH_INTERVAL must look like 30s"
  [[ "$DEPLOY_ENVIRONMENT" =~ ^(staging|production)$ ]] ||
    die "DEPLOY_ENVIRONMENT must be staging or production"
  [[ "$APP_PORT" =~ ^[0-9]+$ ]] || die "APP_PORT must be a number"
  [[ -n "$COMPOSE_PROJECT_NAME" && -n "$IMAGE_REPOSITORY" ]] ||
    die "COMPOSE_PROJECT_NAME and IMAGE_REPOSITORY are required"
  TOOLS_REPOSITORY="${TOOLS_REPOSITORY:-ghcr.io/sazejchytre/sazejchytre-backup}"
  APP_CPUS="${APP_CPUS:-1.0}"
  HEALTH_TIMEOUT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-150}"
  PREFLIGHT_CANDIDATE="${PREFLIGHT_CANDIDATE:-1}"
  KEEP_RELEASES="${KEEP_RELEASES:-2}"
  MIN_FREE_DISK_MB="${MIN_FREE_DISK_MB:-3072}"
  TRUSTED_SOURCE_REFS="${TRUSTED_SOURCE_REFS:-refs/heads/rebuild/v2}"
  MAX_BACKUP_AGE_MINUTES="${MAX_BACKUP_AGE_MINUTES:-120}"
  mkdir -p "$STATE_DIR"
  rotate_log "$LOG_FILE"
}

# Effective configuration as Compose resolves it (env_file + environment +
# interpolation), checked without ever printing a value.
check_effective_config() {
  local cfg
  cfg="$(compose --profile migrate config --format json 2>/dev/null)" ||
    die "docker compose config failed (values not shown)"
  if [[ "$DEPLOY_ENVIRONMENT" == staging ]]; then
    grep -Eq '"(STRIPE_SECRET_KEY|STRIPE_RESTRICTED_KEY)": *"(sk|rk)_live_' <<<"$cfg" &&
      die "staging resolves a LIVE Stripe secret key (value not shown)"
    grep -Eq '"(STRIPE_PUBLISHABLE_KEY|NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY)": *"pk_live_' <<<"$cfg" &&
      die "staging resolves a LIVE Stripe publishable key (value not shown)"
    if grep -Eo '"ACCOUNTING_PROVIDER": *"[^"]*"' <<<"$cfg" | grep -Evq '"FAKE"$'; then
      die "staging must resolve ACCOUNTING_PROVIDER=FAKE (or leave it unset)"
    fi
  fi
  return 0
}

check_app_env() {
  # Isolation first: nothing is read or started on a host not set up for it.
  check_isolation
  check_executables
  [[ -f "$APP_ENV" ]] || die "missing $APP_ENV"
  check_secret_file "$APP_ENV"
  [[ -f "$MIGRATE_ENV" ]] && check_secret_file "$MIGRATE_ENV"
  # The runtime environment never holds a migration or observer credential.
  grep -Eq '^(MIGRATION_DATABASE_URL|OBSERVER_DATABASE_URL)=' "$APP_ENV" &&
    die "$APP_ENV must not contain a migration or observer credential (D-025 section 8)"
  check_effective_config
}

compose() {
  # Compose interpolates the whole file, so APP_IMAGE needs a value even for
  # a migration-only run before the first release exists.
  local app_image="${APP_IMAGE:-$(current_release || true)}"
  APP_IMAGE="${app_image:-no-release-yet}" \
    SC_START_TOKEN="${START_TOKEN:-none}" \
    MIGRATOR_IMAGE="${MIGRATOR_IMAGE:-migrator-not-set}" \
    d compose --project-directory "$DIR" -f "$COMPOSE_FILE" \
    --env-file "$CONF" "$@"
}

version_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" == "$2" ]]; }

check_engine() {
  local engine composev
  engine="$(d version --format '{{.Server.Version}}' 2>/dev/null || true)"
  [[ -n "$engine" ]] || die "cannot read the Docker Engine version"
  # < 28: a port published on 127.0.0.1 is reachable from hosts on the same
  # L2 segment; < 25: no healthcheck start_interval.
  version_ge "${engine%%[-+]*}" "$MIN_DOCKER_ENGINE" ||
    die "Docker Engine $engine is older than $MIN_DOCKER_ENGINE"
  composev="$(d compose version --short 2>/dev/null || true)"
  composev="${composev#v}"
  version_ge "${composev%%[-+]*}" "$MIN_COMPOSE" ||
    die "Docker Compose ${composev:-?} is older than $MIN_COMPOSE (env_file 'required' needs it)"
}

# Host isolation (F8, rootless architecture). Each environment runs under its
# OWN Unix user with its OWN rootless Docker daemon. Membership of the rootful
# `docker` group is root on the host, so it is refused, as is any daemon that
# does not report itself rootless. There is deliberately no rootful fallback:
# a host that is not set up this way cannot deploy (deploy/README.md, "Host
# isolation").
check_isolation() {
  local uid user groups expected sock info opts mem cpu pids cg mode
  uid="$(id -u)"
  user="$(id -un)"
  ((uid != 0)) || die "refusing to run as root"
  [[ -n "${DEPLOY_USER:-}" && "$user" == "$DEPLOY_USER" ]] ||
    die "this environment belongs to the Unix user '${DEPLOY_USER:-<unset>}', not '$user'"
  groups=" $(id -nG) "
  [[ "$groups" != *" docker "* ]] || die "user $user is in the rootful 'docker' group (root-equivalent); remove it"
  expected="unix:///run/user/${uid}/docker.sock"
  [[ "${DOCKER_HOST:-}" == "$expected" ]] || die "DOCKER_HOST must be this user's rootless socket ($expected)"
  sock="${expected#unix://}"
  if [[ -e "$sock" ]]; then
    [[ "$(stat -c %u "$sock")" == "$uid" ]] || die "the Docker socket $sock is not owned by $user"
  fi
  info="$(d info --format '{{range .SecurityOptions}}{{.}} {{end}}|{{.MemoryLimit}}|{{.CPUCfsQuota}}|{{.PidsLimit}}|{{.CgroupVersion}}' 2>/dev/null || true)"
  IFS='|' read -r opts mem cpu pids cg <<<"$info"
  [[ " $opts " == *" name=rootless "* ]] || die "the Docker daemon is not rootless"
  [[ "$mem" == true && "$cpu" == true && "$pids" == true && "$cg" == 2 ]] ||
    die "the rootless daemon lacks cgroup v2 delegation for memory, CPU and PIDs limits"
  mode="$(stat -c '%a' "$DIR")"
  [[ "$mode" == 700 && "$(stat -c %u "$DIR")" == "$uid" ]] ||
    die "$DIR must be owned by $user with mode 700 (other environments must not read it)"
}

validate_tag() {
  local tag="$1"
  [[ "$tag" =~ ^[0-9a-f]{40}-(staging|production)$ ]] ||
    die "tag must be <40-hex sha>-<environment>, got: $tag"
  [[ "$tag" == *"-$DEPLOY_ENVIRONMENT" ]] ||
    die "tag $tag was built for another environment than $DEPLOY_ENVIRONMENT"
}

require_confirmation() {
  local expected="$1" given="${2:-}"
  if [[ "$DEPLOY_ENVIRONMENT" == production && "$given" != "$expected" ]]; then
    die "production requires --confirm $expected"
  fi
}

check_disk() {
  local root avail
  root="$(d info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  avail="$(df -Pm "$root" | awk 'NR==2 {print $4}')"
  [[ "$avail" =~ ^[0-9]+$ ]] || die "cannot read free disk space for $root"
  ((avail >= MIN_FREE_DISK_MB)) ||
    die "only ${avail} MB free under $root, need ${MIN_FREE_DISK_MB} MB. Free space without touching other projects' images; see deploy/README.md, 'Capacity'."
  log "disk: ${avail} MB free under $root"
}

check_port() {
  command -v ss >/dev/null 2>&1 || die "ss (iproute2) is required for the port check"
  local holder own
  holder="$(ss -H -ltn "( sport = :${APP_PORT} )" 2>/dev/null || true)"
  [[ -z "$holder" ]] && return 0
  own="$(d ps --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}" \
    --filter label=com.docker.compose.service=app --format '{{.Ports}}' 2>/dev/null || true)"
  [[ "$own" == *"127.0.0.1:${APP_PORT}->"* ]] && return 0
  die "port ${APP_PORT} is in use by something other than ${COMPOSE_PROJECT_NAME}"
}

mem_available_mb() { awk '/^MemAvailable:/ {a=$2} /^MemFree:/ {f=$2} END {print int((a ? a : f) / 1024)}' /proc/meminfo; }

to_mb() {
  local v="${1,,}"
  case "$v" in
    *g) echo $((${v%g} * 1024)) ;;
    *m) echo "${v%m}" ;;
    *) die "unsupported memory value: $1" ;;
  esac
}

# ---------------------------------------------------------------------------
# ops lock and recovery freeze
#
# One lock per environment: exclusive for anything that changes the running
# release or the freeze, shared for scheduled jobs and backups (cron/run-job.sh,
# backup/backup.sh), which therefore never run during a deploy or a recovery
# stop. The MAINTENANCE flag is always (re)checked AFTER the lock is held and
# again before every transition.
#
# That lock alone cannot carry the freeze: whoever waits for it may time out,
# and an operation killed with SIGKILL frees it while its `docker compose`
# child still runs. So the freeze is enforced where the application starts:
#
#   state/gate/open   the start token. start-gate.sh, the first process of
#                     every container, compares it with the token the
#                     container was created with and exits when they differ.
#
#   freeze  = (1) delete the token  (2) write MAINTENANCE with a new freeze_id
#             (3) stop every running container of the application, repeatedly,
#             until none is left. Steps 1-2 hold gate.lock, which protects file
#             operations only and is never held across a docker call.
#   resume  = (1) write a TRIAL token, only if the freeze_id is the one the
#             sign-off was checked under (2) check the release as a candidate,
#             which publishes no port (3) replace the token and remove
#             MAINTENANCE, only if the freeze_id is STILL that one (4) start the
#             application. It never runs before (3), whatever is interrupted.
#
# Every start after (1) of a freeze finds no token, or a different one, and
# refuses by itself. Every start before it belongs to a container that exists
# by then, and (3) removes every one of those, running or not.

with_gate_lock() {
  (
    flock -w 10 8 || { log "ERROR: cannot take $GATE_LOCK"; exit 1; }
    exec 9>&-
    "$@"
  ) 8>"$GATE_LOCK"
}

random_id() { od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }
gate_token() { cat "$GATE_DIR/open" 2>/dev/null || true; }
freeze_id() { sed -n 's/^freeze_id=//p' "$MAINTENANCE_FLAG" 2>/dev/null | head -n 1; }

# Only for an environment that has never had a gate. An existing gate without
# a token is a freeze (also when MAINTENANCE could not be written any more).
gate_init() {
  [[ -e "$MAINTENANCE_FLAG" ]] && return 1
  [[ -e "$GATE_DIR" ]] && return 0
  local tmp
  tmp="$(mktemp -d "$STATE_DIR/.gate.XXXXXX")" || return 1
  random_id >"$tmp/open" && chmod 644 "$tmp/open" && chmod 755 "$tmp" && mv -T "$tmp" "$GATE_DIR"
}

gate_close() {
  local first
  rm -f "$GATE_DIR/open" || return 1
  [[ -d "$GATE_DIR" ]] || { mkdir "$GATE_DIR" && chmod 755 "$GATE_DIR"; } || return 1
  [[ ! -e "$GATE_DIR/open" ]] || return 1
  first="$(head -n 1 "$MAINTENANCE_FLAG" 2>/dev/null || true)"
  [[ -n "$first" ]] || first="stopped for recovery at $(date -u +%Y-%m-%dT%H:%M:%SZ) by $(id -un)"
  printf '%s\nfreeze_id=%s\n' "$first" "$(random_id)" | atomic_write "$MAINTENANCE_FLAG"
}

gate_reclose() { rm -f "$GATE_DIR/open"; }

# gate_open <freeze_id>: only for the freeze the sign-off was checked under.
gate_open() {
  [[ -n "$1" && "$(freeze_id)" == "$1" && -d "$GATE_DIR" ]] || return 1
  local tmp
  tmp="$(mktemp "$GATE_DIR/.open.XXXXXX")" || return 1
  random_id >"$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$GATE_DIR/open"
}

# gate_unfreeze <freeze_id> <token>: lift MAINTENANCE unless another
# stop --recovery arrived in the meantime. The trial token is replaced, so the
# candidate it admitted never starts again.
gate_unfreeze() {
  [[ -n "$1" && "$(freeze_id)" == "$1" && -n "$2" && "$(gate_token)" == "$2" ]] || return 1
  local tmp
  tmp="$(mktemp "$GATE_DIR/.open.XXXXXX")" || return 1
  random_id >"$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$GATE_DIR/open" || return 1
  rm -f "$MAINTENANCE_FLAG"
}

# The authorisation to start containers for this operation.
gate_begin() {
  with_gate_lock gate_init || die "MAINTENANCE flag present (recovery in progress): no start authorised"
  START_TOKEN="$(gate_token)"
  [[ -n "$START_TOKEN" ]] || die "the start gate is closed (an interrupted 'stop --recovery'): run './deploy.sh stop --recovery' again"
}

lock_exclusive() {
  exec 9>"$OPS_LOCK"
  flock -w "${1:-5}" 9 || die "another operation holds the environment lock"
}

frozen() { [[ -e "$MAINTENANCE_FLAG" ]] || [[ -d "$GATE_DIR" && ! -s "$GATE_DIR/open" ]]; }

assert_not_frozen() {
  frozen || return 0
  [[ -e "$MAINTENANCE_FLAG" ]] || die "start gate closed without MAINTENANCE (an interrupted 'stop --recovery'); run it again: ${1:-refusing}"
  die "MAINTENANCE flag present (recovery in progress): ${1:-refusing}"
}

# app_containers [-a]: ids of the containers that run application code (the
# service, the preflight candidate, the administrator command); with -a in any
# state. Fails when the daemon cannot be read: that is never "none".
app_containers() {
  local filter out
  for filter in com.docker.compose.service=app cz.sazejchytre.role=candidate cz.sazejchytre.role=admin; do
    out="$(d ps -q "$@" --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}" --filter "label=$filter")" || return 1
    [[ -z "$out" ]] || printf '%s\n' "$out"
  done
}

# Keep what a removed container logged (best effort, bounded).
save_container_log() {
  mkdir -p "$DIR/logs"
  timeout 10 docker logs --timestamps --tail 5000 "$1" >"$DIR/logs/stopped-$(date -u +%Y%m%dT%H%M%SZ)-${1:0:12}.log" 2>&1 9>&- || true
  find "$DIR/logs" -maxdepth 1 -name 'stopped-*.log' -printf '%T@ %p\n' 2>/dev/null | sort -rn | tail -n +21 | cut -d' ' -f2- | xargs -r -d '\n' rm -f || true
}

# Stop the application. Called with the gate closed, so:
#
#   - a container created from now on refuses by itself (start-gate.sh);
#   - a start that passed the gate before it closed belongs to a container that
#     already exists, whatever state Docker reports for it at this moment.
#
# Therefore EVERY container that exists now is removed, not only those that
# look like running. Removing waits for a start in progress (the daemon holds
# the container's lock through it) and then kills, so no start can be caught
# halfway, however slow the host is.
stop_app_now() {
  local all running id round left quiet=0
  all="$(app_containers -a)" || return 1
  running="$(app_containers)" || return 1
  # First what does not run yet: nothing may still be on its way up while the
  # running application is given its 30 seconds to finish requests.
  for id in $all; do
    grep -qx -F "$id" <<<"$running" && continue
    save_container_log "$id"
    d rm -f "$id" >/dev/null 2>&1 || log "container ${id:0:12} not removed, trying again"
  done
  # shellcheck disable=SC2086 -- container ids, one per word
  [[ -z "$running" ]] || d stop --time 30 $running >/dev/null 2>&1 || log "docker stop failed, removing"
  for round in $(seq 1 10); do
    left=""
    for id in $all; do
      d inspect --format '{{.Id}}' "$id" >/dev/null 2>&1 || continue
      ((round > 1)) || save_container_log "$id"
      d rm -f "$id" >/dev/null 2>&1 || true
      left+=" $id"
    done
    # An unreadable daemon also makes every inspect fail: ask it once more.
    if [[ -z "$left" ]]; then
      d ps -q >/dev/null 2>&1 || return 1
      break
    fi
    ((round == 1)) || sleep 1
  done
  for id in $all; do
    d inspect --format '{{.Id}}' "$id" >/dev/null 2>&1 && return 1
  done
  # Clients that keep creating containers only create refusing ones; report
  # success once none of them is seen running either.
  for round in $(seq 1 20); do
    running="$(app_containers)" || return 1
    if [[ -z "$running" ]]; then
      quiet=$((quiet + 1))
      ((quiet >= 2)) && return 0
      sleep 1
      continue
    fi
    quiet=0
    # shellcheck disable=SC2086
    d rm -f $running >/dev/null 2>&1 || log "stop attempt $round: not removed"
  done
  return 1
}

remove_ephemeral_containers() {
  # The preflight candidate and every one-off `compose run` (migrations)
  # of this project.
  local id
  d rm -f "${COMPOSE_PROJECT_NAME}-candidate" >/dev/null 2>&1 || true
  while read -r id; do
    [[ -n "$id" ]] && d rm -f "$id" >/dev/null 2>&1 || true
  done < <(d ps -aq --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}" \
    --filter "label=com.docker.compose.oneoff=True" 2>/dev/null || true)
}

# ---------------------------------------------------------------------------
# release state
#
# state/current          digest of the accepted runner image
# state/current-release  key=value record of the accepted release
# state/history          "<time> <action> <runner digest> <tag> migrated=<yes|no>"
#                        a migration also records "from=<release running then>"
# state/pending          the transition in progress (written BEFORE switching)

current_release() { [[ -s "$STATE_DIR/current" ]] && cat "$STATE_DIR/current"; }

atomic_write() {
  local target="$1" tmp
  tmp="$(mktemp "$target.XXXXXX")"
  cat >"$tmp"
  sync "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$target"
}

write_pending() {
  # write_pending <action> <target digest> <tag> <migrated> <release file>
  {
    printf 'action=%s\ntarget=%s\ntag=%s\nmigrated=%s\nfrom=%s\nstarted=%s\n' \
      "$1" "$2" "$3" "$4" "$(current_release || echo none)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    [[ -n "${5:-}" && -f "$5" ]] && sed 's/^/release./' "$5"
  } | atomic_write "$STATE_DIR/pending"
}

pending_value() { sed -n "s/^$1=//p" "$STATE_DIR/pending" 2>/dev/null | head -n 1; }

commit_release() {
  # commit_release <action> <digest> <tag> <migrated> <release file>
  printf '%s\n' "$2" | atomic_write "$STATE_DIR/current"
  [[ -n "${5:-}" && -f "$5" ]] && atomic_write "$STATE_DIR/current-release" <"$5"
  printf '%s %s %s %s migrated=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" "$4" >>"$STATE_DIR/history"
  sync "$STATE_DIR/history" 2>/dev/null || true
  rm -f "$STATE_DIR/pending"
}

container_id() { compose ps -q app 2>/dev/null | head -n 1; }

running_image() {
  local id
  id="$(container_id)"
  [[ -n "$id" ]] || return 0
  d inspect --format '{{.Config.Image}}' "$id" 2>/dev/null || true
}

# Refuse to act on top of an unfinished transition or on a container that
# does not run the recorded release.
assert_consistent() {
  if [[ -e "$STATE_DIR/pending" ]]; then
    die "unfinished $(pending_value action) to $(pending_value tag) recorded in state/pending; run './deploy.sh reconcile --return-to-current' or '--accept-pending' first"
  fi
  local running current
  running="$(running_image)"
  current="$(current_release || true)"
  if [[ -n "$running" && -n "$current" && "$running" != "$current" ]]; then
    die "the app container runs $running but the recorded release is $current; run './deploy.sh reconcile' first"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# provenance, CI and release authorisation (F1, F2)

trusted_identity() {
  # trusted_identity <ref>
  printf 'https://github.com/%s/%s@%s' "$TRUSTED_REPO" "$TRUSTED_WORKFLOW_PATH" "$1"
}

# verify_attestation <image@digest> <predicate type> <source sha> <jq>
# Succeeds only for an attestation signed by image.yml on one of the trusted
# refs of this repository, on a GitHub-hosted runner, for this source commit.
verify_attestation() {
  local subject="$1" predicate="$2" sha="$3" jq="$4" ref out
  for ref in $TRUSTED_SOURCE_REFS; do
    if out="$(g attestation verify "oci://$subject" \
      --repo "$TRUSTED_REPO" \
      --cert-identity "$(trusted_identity "$ref")" \
      --cert-oidc-issuer "$OIDC_ISSUER" \
      --source-ref "$ref" \
      --source-digest "$sha" \
      --predicate-type "$predicate" \
      --deny-self-hosted-runners \
      --format json --jq "$jq" 2>/dev/null)" && [[ -n "$out" ]]; then
      printf '%s\n' "$out"
      return 0
    fi
  done
  return 1
}

# Resolve a tag to a digest without trusting the tag for anything else.
resolve_digest() {
  local ref="$1" repo="$2" digest
  d pull --quiet "$ref" >/dev/null || die "pull failed: $ref"
  digest="$(d image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" |
    grep -m1 "^${repo}@sha256:[0-9a-f]\{64\}$" || true)"
  [[ -n "$digest" ]] || die "no registry digest for $ref"
  printf '%s' "$digest"
}

pull_digest() {
  d image inspect "$1" >/dev/null 2>&1 || d pull --quiet "$1" >/dev/null || die "pull failed: $1"
}

# verify_release <tag> <out file>: writes the verified release record.
verify_release() {
  gh_begin
  local tag="$1" out="$2" sha="${1%%-*}" app record n rec_env rec_sha rec_app rec_mig rec_tools rec_ci rec_run
  app="$(resolve_digest "$IMAGE_REPOSITORY:$tag" "$IMAGE_REPOSITORY")"
  log "verifying release $tag ($app)"

  verify_attestation "$app" "$PROVENANCE_PREDICATE" "$sha" '.[].verificationResult.statement.predicateType' >/dev/null ||
    die "no valid build provenance for $app from $TRUSTED_WORKFLOW_PATH on ${TRUSTED_SOURCE_REFS} at $sha"

  record="$(verify_attestation "$app" "$RELEASE_PREDICATE" "$sha" \
    '.[].verificationResult.statement.predicate | [.environment, .sourceCommit, .runner, .migrator, .tools, (.ciRunId|tostring), (.workflowRunId|tostring)] | @tsv')" ||
    die "no valid signed release record for $app"
  n="$(grep -c . <<<"$record")"
  [[ "$n" == 1 ]] || die "expected exactly one release record for $app, found $n"
  IFS=$'\t' read -r rec_env rec_sha rec_app rec_mig rec_tools rec_ci rec_run <<<"$record"
  [[ "$rec_env" == "$DEPLOY_ENVIRONMENT" ]] || die "release record is for environment '$rec_env'"
  [[ "$rec_sha" == "$sha" ]] || die "release record names commit $rec_sha, tag says $sha"
  [[ "$rec_app" == "${app#*@}" ]] || die "release record names runner $rec_app, registry gave ${app#*@}"
  [[ "$rec_mig" =~ ^sha256:[0-9a-f]{64}$ && "$rec_tools" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    die "release record lacks migrator or tools digests"
  [[ "$rec_ci" =~ ^[0-9]+$ && "$rec_run" =~ ^[0-9]+$ ]] || die "release record lacks run identifiers"

  local migrator="$IMAGE_REPOSITORY@$rec_mig" tools="$TOOLS_REPOSITORY@$rec_tools"
  verify_attestation "$migrator" "$PROVENANCE_PREDICATE" "$sha" '.[].verificationResult.statement.predicateType' >/dev/null ||
    die "no valid build provenance for the migrator $migrator"
  verify_attestation "$tools" "$PROVENANCE_PREDICATE" "$sha" '.[].verificationResult.statement.predicateType' >/dev/null ||
    die "no valid build provenance for the tools image $tools"

  # F2: the exact commit passed the trusted CI workflow (audit included).
  local ci
  ci="$(g api "repos/$TRUSTED_REPO/actions/runs/$rec_ci" --jq '[.path, .head_sha, .status, .conclusion] | @tsv' 2>/dev/null)" ||
    die "cannot read CI run $rec_ci"
  [[ "$ci" == "$CI_WORKFLOW_PATH"$'\t'"$sha"$'\t'completed$'\t'success ]] ||
    die "CI run $rec_ci is not a completed, successful $CI_WORKFLOW_PATH run for $sha"

  # The signing run itself: trusted workflow, trusted ref, this commit, success.
  local run run_path run_sha run_branch run_event run_status run_concl
  run="$(g api "repos/$TRUSTED_REPO/actions/runs/$rec_run" --jq '[.path, .head_sha, .head_branch, .event, .status, (.conclusion // "none")] | @tsv' 2>/dev/null)" ||
    die "cannot read publishing run $rec_run"
  IFS=$'\t' read -r run_path run_sha run_branch run_event run_status run_concl <<<"$run"
  [[ "$run_path" == "$TRUSTED_WORKFLOW_PATH" && "$run_sha" == "$sha" ]] ||
    die "publishing run $rec_run is not $TRUSTED_WORKFLOW_PATH at $sha"
  [[ " $TRUSTED_SOURCE_REFS " == *" refs/heads/$run_branch "* ]] ||
    die "publishing run $rec_run ran on '$run_branch', not a trusted ref"
  [[ "$run_status" == completed && "$run_concl" == success ]] ||
    die "publishing run $rec_run is $run_status/$run_concl, not completed/success"

  # Production: the owner's manual authorisation of the `production`
  # environment for that very run (GitHub records it; the workflow cannot
  # fabricate it). It is not an independent review (deploy/README.md).
  if [[ "$DEPLOY_ENVIRONMENT" == production ]]; then
    [[ "$run_event" == workflow_dispatch ]] || die "production images come only from a manual dispatch"
    local approved
    approved="$(g api "repos/$TRUSTED_REPO/actions/runs/$rec_run/approvals" \
      --jq '[.[] | select(.state == "approved") | .environments[].name] | map(ascii_downcase) | index("production") != null' 2>/dev/null || echo false)"
    [[ "$approved" == true ]] || die "publishing run $rec_run has no recorded owner authorisation for the production environment"
  fi

  pull_digest "$app"
  local env_label url_label expected_url
  env_label="$(d image inspect --format '{{index .Config.Labels "cz.sazejchytre.environment"}}' "$app")"
  [[ "$env_label" == "$DEPLOY_ENVIRONMENT" ]] || die "attested image is labelled environment=$env_label"
  url_label="$(d image inspect --format '{{index .Config.Labels "cz.sazejchytre.public-server-url"}}' "$app")"
  expected_url="$(env_value NEXT_PUBLIC_SERVER_URL "$APP_ENV")"
  [[ -n "$url_label" && "$url_label" == "$expected_url" ]] ||
    die "image public-server-url label does not match NEXT_PUBLIC_SERVER_URL in app.env"

  printf 'tag=%s\nsha=%s\nenvironment=%s\napp=%s\nmigrator=%s\ntools=%s\nci_run=%s\npublish_run=%s\nverified=%s\n' \
    "$tag" "$sha" "$rec_env" "$app" "$migrator" "$tools" "$rec_ci" "$rec_run" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$out"
  log "release verified: provenance, signed record, CI run $rec_ci, publishing run $rec_run${approved:+, owner authorisation}"
}

# contains_commit <base sha> <sha>: is the base commit part of the other's
# history? Asked of GitHub, for two commits of the protected branch.
contains_commit() {
  local status
  [[ "$1" == "$2" ]] && return 0
  gh_begin
  status="$(g api "repos/$TRUSTED_REPO/compare/$1...$2" --jq .status 2>/dev/null)" || return 1
  [[ "$status" == ahead || "$status" == identical ]]
}

# schema_verdict <runner digest>: may this ACCEPTED release run on the current
# schema? Reads state/history and prints one word:
#
#   same      nothing migrated since the release was last accepted here
#   declared  every migration since then started while exactly this release
#             was running, so it was declared backward compatible with it
#   unknown   a migration started from another release (or an older history
#             line does not say), so nothing vouches for this combination
#   restored  a recovery was completed since then: what was true of this
#             release and the database before it says nothing about now
#
# Only an accepted deploy, rollback or reconcile of the release counts as
# having run it on the schema. A stop, a resume, a rejected release or a
# returned reconcile never resets what came before it.
schema_verdict() {
  awk -v t="$1" '
    $2 ~ /^(deploy|rollback|reconcile)$/ && $3 == t { seen = 1; mig = bad = rec = 0; next }
    !seen { next }
    $2 == "resume" && $3 != t { rec = 1 }
    $5 == "migrated=yes" && $2 == "migrate" { mig = 1; if ($6 != "from=" t) bad = 1; next }
    # A migrating release whose own migrate line is missing (older history).
    $5 == "migrated=yes" && $2 == "deploy" { if (!mig) { mig = 1; bad = 1 } }
    END {
      if (!seen) print "unknown"
      else if (rec) print "restored"
      else if (bad) print "unknown"
      else if (mig) print "declared"
      else print "same"
    }' "$STATE_DIR/history" 2>/dev/null || echo unknown
}

release_value() { sed -n "s/^$1=//p" "$2" | head -n 1; }

# ---------------------------------------------------------------------------
# database roles (F3)

# run_tools <tools image> <env file or -> <args...>: the verified tools image,
# no published port, read-only, bounded. Its standard input is the caller's.
run_tools() {
  local image="$1" envfile="$2" env_args=()
  shift 2
  [[ "$envfile" == - ]] || env_args=(--env-file "$envfile")
  d run --rm -i "${env_args[@]}" --network bridge \
    --memory 256m --memory-swap 256m --cpus 0.5 --pids-limit 64 \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
    --cap-drop ALL --security-opt no-new-privileges:true --log-driver none \
    "$image" "$@"
}

# secret_tmp <variable>: a mode-600 file in state/, removed on exit. It
# assigns the variable directly: inside a command substitution the file
# would be registered in a subshell and left behind.
secret_tmp() {
  local f
  f="$(mktemp "$STATE_DIR/.tmp.XXXXXX")"
  TMP_FILES+=("$f")
  printf -v "$1" '%s' "$f"
}

check_roles() {
  # check_roles <tools image> <with-migration: yes|no>
  # The database URLs go to the container on STANDARD INPUT: never on a command
  # line, in the container's configuration (docker inspect) or in a file.
  local tools="$1" with_migration="$2" runtime_url migration_url="" command=(role-check)
  runtime_url="$(env_value DATABASE_URL "$APP_ENV")"
  [[ -n "$runtime_url" ]] || die "app.env has no DATABASE_URL"
  if [[ "$with_migration" == yes ]]; then
    # Never let a migration fall back to the runtime credential: migrate.env
    # must name its own, different DATABASE_URL, and the tools container is
    # told that a migration credential is mandatory.
    migration_url="$(env_value DATABASE_URL "$MIGRATE_ENV")"
    [[ -n "$migration_url" ]] || die "migrate.env has no DATABASE_URL (a migration never uses the runtime credential)"
    [[ "$migration_url" != "$runtime_url" ]] || die "migrate.env DATABASE_URL equals the runtime credential in app.env"
    command+=(--migration-required)
  fi
  {
    printf 'RUNTIME_DATABASE_URL=%s\n' "$runtime_url"
    [[ -z "$migration_url" ]] || printf 'MIGRATION_DATABASE_URL=%s\n' "$migration_url"
    printf -- '--\n'
  } | run_tools "$tools" - "${command[@]}" 2>&1 | sed 's/^/  roles| /' >&2 ||
    die "database role check failed (see above); nothing was changed"
}

check_backup_ref() {
  # check_backup_ref <tools image> <environment>/<stamp>
  # READER credentials only (backup-reader.env). The writer pair, rclone
  # settings and test switches never reach the tools container from here: only
  # an allowlist of keys is copied.
  local tools="$1" ref="$2" envfile key value rf="$DIR/backup-reader.env"
  [[ "$ref" =~ ^(staging|production)/[0-9]{8}T[0-9]{6}Z$ ]] ||
    die "--backup-ref must be <environment>/<UTC stamp> of a backup.sh manifest"
  [[ "${ref%%/*}" == "$DEPLOY_ENVIRONMENT" ]] || die "--backup-ref belongs to another environment"
  [[ -f "$rf" ]] || die "missing $rf (reader credentials, needed to verify the backup reference)"
  check_secret_file "$rf"
  grep -Eq '^(R2_BACKUP_ACCESS_KEY_ID|R2_BACKUP_SECRET_ACCESS_KEY|RCLONE_[A-Z0-9_]*|SC_BACKUP_TEST_[A-Z0-9_]*)=' "$rf" &&
    die "$rf may hold only the reader credentials (no writer pair, no rclone or test settings)"
  [[ -f "$DIR/backup-allowed-signers" ]] || die "missing $DIR/backup-allowed-signers (backup signing is not configured)"
  secret_tmp envfile
  for key in R2_BACKUP_ACCOUNT_ID R2_BACKUP_JURISDICTION R2_BACKUP_BUCKET R2_BACKUP_READ_ACCESS_KEY_ID R2_BACKUP_READ_SECRET_ACCESS_KEY; do
    value="$(env_value "$key" "$rf")"
    [[ -n "$value" ]] || die "$rf lacks $key"
    printf '%s=%s\n' "$key" "$value" >>"$envfile"
  done
  printf 'BACKUP_REF=%s\nMAX_BACKUP_AGE_MINUTES=%s\nBACKUP_ALLOWED_SIGNERS=%s\n' "$ref" "$MAX_BACKUP_AGE_MINUTES" \
    "$(base64 -w0 <"$DIR/backup-allowed-signers")" >>"$envfile"
  run_tools "$tools" "$envfile" backup-ref-check </dev/null 2>&1 | sed 's/^/  backup| /' >&2 ||
    die "--backup-ref $ref is not a verified, recent backup of $DEPLOY_ENVIRONMENT"
  rm -f "$envfile"
}

# ---------------------------------------------------------------------------
# health

wait_healthy() {
  local id="$1" timeout="$2" waited=0 status
  while ((waited < timeout)); do
    status="$(d inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo missing)"
    case "$status" in
      healthy) return 0 ;;
      missing) return 1 ;;
    esac
    [[ "$(d inspect --format '{{.State.Running}}' "$id" 2>/dev/null)" == true ]] || return 1
    (($(d inspect --format '{{.RestartCount}}' "$id" 2>/dev/null || echo 0) >= 2)) && return 1
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

probe_port() {
  command -v curl >/dev/null 2>&1 || die "curl is required for the loopback probe"
  local code
  code="$(curl -q --noproxy '*' -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:${APP_PORT}/healthz" 9>&- || true)"
  [[ "$code" == 200 ]] || { log "probe 127.0.0.1:${APP_PORT}/healthz answered ${code:-nothing}"; return 1; }
}

healthy_now() {
  local id
  id="$(container_id)"
  [[ -n "$id" ]] && wait_healthy "$id" "$HEALTH_TIMEOUT_SECONDS" && probe_port
}

preflight() {
  local image="$1" name="${COMPOSE_PROJECT_NAME}-candidate" need avail
  if [[ "$PREFLIGHT_CANDIDATE" != 1 && -z "$RESUMING" ]]; then
    log "preflight disabled (PREFLIGHT_CANDIDATE=0): old container stops before the new one starts"
    return 0
  fi
  # preflight runs as `preflight || die`, where set -e is off: every step that
  # can fail must say so itself, or the memory check would pass on empty values.
  need="$(to_mb "$APP_MEM_LIMIT")" || return 1
  avail="$(mem_available_mb)" || return 1
  [[ "$need" =~ ^[0-9]+$ && "$avail" =~ ^[0-9]+$ ]] || { log "ERROR: memory values unreadable"; return 1; }
  ((avail >= need + 256)) ||
    die "MemAvailable ${avail} MB < ${need} MB (candidate limit) + 256 MB margin. Not starting two containers."
  d rm -f "$name" >/dev/null 2>&1 || true
  log "preflight: starting candidate $image (MemAvailable ${avail} MB)"
  # Same env file as Compose: validate_env_file guarantees both parse it alike.
  d run -d --name "$name" \
    --env-file "$APP_ENV" \
    -e NODE_ENV=production -e PORT=3000 -e HOSTNAME=0.0.0.0 \
    -e SC_START_TOKEN="$START_TOKEN" \
    --mount "type=bind,source=$GATE_DIR,target=/run/sc-gate,readonly" \
    --mount "type=bind,source=$DIR/start-gate.sh,target=/run/sc-start-gate.sh,readonly" \
    --entrypoint /bin/sh \
    -e NODE_OPTIONS="--max-old-space-size=${APP_NODE_HEAP_MB}" \
    --memory "$APP_MEM_LIMIT" --memory-swap "$APP_MEM_LIMIT" --cpus "$APP_CPUS" \
    --pids-limit 256 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --tmpfs /app/.next/cache:rw,noexec,nosuid,size=32m,uid=1000,gid=1000 \
    --tmpfs /app/.next/server/route-cache:rw,noexec,nosuid,size=8m,uid=1000,gid=1000 \
    --cap-drop ALL --security-opt no-new-privileges:true --init \
    --health-interval 5s --health-start-period 90s --health-retries 3 \
    --log-driver json-file --log-opt max-size=5m --log-opt max-file=1 \
    --label "com.docker.compose.project=${COMPOSE_PROJECT_NAME}" \
    --label com.docker.compose.oneoff=True \
    --label cz.sazejchytre.role=candidate \
    "$image" /run/sc-start-gate.sh node server.js >/dev/null
  if wait_healthy "$name" "$HEALTH_TIMEOUT_SECONDS"; then
    log "preflight: candidate healthy"
    d stop --time 30 "$name" >/dev/null || true
    d rm "$name" >/dev/null || true
    return 0
  fi
  log "preflight: candidate NOT healthy; last log lines follow"
  d logs --tail 40 "$name" 2>&1 | sed 's/^/  candidate| /' >&2 || true
  d rm -f "$name" >/dev/null 2>&1 || true
  return 1
}

# Every start of the application outside a resume goes through here. The check
# gives an early, clear refusal; the start gate is what makes it certain.
switch_to() {
  assert_not_frozen "the application is not started"
  APP_IMAGE="$1" compose up -d --no-deps --remove-orphans app
}

prune_images() {
  # Only images LABELLED FOR THIS ENVIRONMENT; never another project's.
  local keep line
  keep="$(
    {
      current_release || true
      tac "$STATE_DIR/history" 2>/dev/null | awk '{print $3}' | awk '!seen[$0]++' | head -n "$((KEEP_RELEASES + 1))"
    } | sort -u
  )"
  while read -r line; do
    [[ -z "$line" ]] && continue
    if ! grep -qx -F "$line" <<<"$keep"; then
      d image rm "$line" >/dev/null 2>&1 && log "pruned $line" || true
    fi
  done < <(d image ls --digests \
    --filter "label=cz.sazejchytre.environment=${DEPLOY_ENVIRONMENT}" \
    --format '{{.Repository}}@{{.Digest}}' "$IMAGE_REPOSITORY" |
    grep '@sha256:' || true)
}

# ---------------------------------------------------------------------------
# migrations

# migrate_status_verdict: reads Payload's `migrate:status` output on stdin.
# Exit 0 = every migration ran, 1 = at least one pending, 2 = unreadable.
# Only rows naming a migration (YYYYMMDD_HHMMSS_name) count: other output,
# such as "WARN: No email adapter provided", must not decide anything. The
# table may use ASCII or box-drawing borders. Every migration row must say
# "Yes"; one saying "No" is pending; no migration row at all is unreadable.
migrate_status_verdict() {
  local rows
  # Payload colours the table (ANSI escapes); strip them before reading cells.
  rows="$(sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | grep -E '[0-9]{8}_[0-9]{6}_[A-Za-z0-9_]+' || true)"
  [[ -n "$rows" ]] || return 2
  grep -Eq '(^|[^[:alnum:]])No([^[:alnum:]]|$)' <<<"$rows" && return 1
  grep -Evq '(^|[^[:alnum:]])Yes([^[:alnum:]]|$)' <<<"$rows" && return 2
  return 0
}

migrate_status_clean() {
  local migrator="$1" out
  out="$(MIGRATOR_IMAGE="$migrator" compose --profile migrate run --rm -T migrate \
    node node_modules/payload/bin.js migrate:status 2>&1)" || return 2
  printf '%s\n' "$out" | sed 's/^/  status| /' >&2
  migrate_status_verdict <<<"$out"
}

run_migrations() {
  local migrator="$1"
  log "running migrations (forward only) with $migrator"
  if ! MIGRATOR_IMAGE="$migrator" compose --profile migrate run --rm -T migrate 2>&1 | sed 's/^/  migrate| /' >&2; then
    die "MIGRATION FAILED. The new release was NOT started; the running release is untouched. Migrations earlier in the same batch MAY have been applied (each migration is its own transaction): check './deploy.sh migrate-status $TAG'. Never run a down migration: deploy/README.md, 'Failed migration'."
  fi
  local rc=0
  migrate_status_clean "$migrator" || rc=$?
  ((rc == 0)) || die "migrations reported success but migrate:status shows pending or unreadable state (exit $rc). The new release was NOT started."
  log "migrations applied and verified by migrate:status"
}

# ---------------------------------------------------------------------------
# commands

cmd_verify() {
  local tag="${1:-}" rel
  [[ -n "$tag" ]] || die "verify needs a tag"
  validate_tag "$tag"
  check_app_env
  check_engine
  secret_tmp rel
  verify_release "$tag" "$rel"
  sed 's/^/  /' "$rel"
}

cmd_deploy() {
  local tag="" migrate="" confirm="" backup_ref="" compatible=""
  while (($#)); do
    case "$1" in
      --migrate) migrate=yes ;;
      --no-migrate) migrate=no ;;
      --backward-compatible) compatible=yes ;;
      --confirm) confirm="${2:-}"; shift ;;
      --backup-ref) backup_ref="${2:-}"; shift ;;
      -*) die "unknown option $1" ;;
      *) [[ -z "$tag" ]] || die "one tag only"; tag="$1" ;;
    esac
    shift
  done
  [[ -n "$tag" ]] || die "deploy needs a tag"
  [[ -n "$migrate" ]] || die "say --migrate or --no-migrate explicitly"
  validate_tag "$tag"
  TAG="$tag"
  require_confirmation "$tag" "$confirm"
  if [[ "$migrate" == yes ]]; then
    [[ "$compatible" == yes ]] ||
      die "--migrate needs --backward-compatible: the previous release keeps serving against the migrated schema and stays the rollback target. Incompatible migrations need the planned-maintenance procedure in deploy/README.md."
    [[ -f "$MIGRATE_ENV" ]] || die "--migrate needs $MIGRATE_ENV with the migration role's DATABASE_URL; the runtime credential is never used for migrations"
    [[ "$DEPLOY_ENVIRONMENT" != production || -n "$backup_ref" ]] ||
      die "production --migrate needs --backup-ref <production/<stamp>> of a verified backup taken before this run"
  fi

  lock_exclusive 5
  assert_not_frozen "no deploy during recovery"
  check_app_env
  gate_begin
  assert_consistent
  check_engine
  check_disk
  check_port

  local rel previous app migrator tools
  secret_tmp rel
  verify_release "$tag" "$rel"
  app="$(release_value app "$rel")"
  migrator="$(release_value migrator "$rel")"
  tools="$(release_value tools "$rel")"
  previous="$(current_release || true)"
  # A deploy only moves forward. Code that lacks a migration the database
  # already has is a rollback, and only the rollback command may decide it.
  local last_migration
  last_migration="$(awk '$2 == "migrate" && $5 == "migrated=yes" {tag = $4} END {sub(/-(staging|production)$/, "", tag); print tag}' "$STATE_DIR/history" 2>/dev/null || true)"
  if [[ -n "$last_migration" ]] && ! contains_commit "$last_migration" "${tag%%-*}"; then
    die "release $tag does not contain $last_migration, whose migrations this database may have. To go back to an accepted release use './deploy.sh rollback'; otherwise deploy a commit that contains it."
  fi
  log "deploy $tag -> $app (previous: ${previous:-none}, migrate: $migrate${backup_ref:+, backup: $backup_ref})"

  pull_digest "$tools"
  check_roles "$tools" "$migrate"
  if [[ "$migrate" == yes ]]; then
    [[ -n "$backup_ref" ]] && check_backup_ref "$tools" "$backup_ref"
    assert_not_frozen "recovery started before the migration"
    pull_digest "$migrator"
    # Recorded BEFORE the migration runs: whatever happens next (a failed
    # batch, a rejected candidate, an interruption), the schema may have moved
    # and a later rollback past this point must ask for --schema-compatible.
    printf '%s migrate %s %s migrated=yes from=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$app" "$tag" "${previous:-none}" >>"$STATE_DIR/history"
    sync "$STATE_DIR/history" 2>/dev/null || true
    run_migrations "$migrator"
  fi

  assert_not_frozen "recovery started before the preflight"
  local note=""
  [[ "$migrate" == yes ]] && note=" (the migrations stay applied; they were declared backward compatible)"
  preflight "$app" || {
    assert_not_frozen "recovery started during the preflight"
    die "release rejected before the switch; the running release is untouched$note"
  }

  assert_not_frozen "recovery started before the switch"
  write_pending deploy "$app" "$tag" "$migrate" "$rel"
  switch_to "$app"
  if healthy_now && ! frozen; then
    commit_release deploy "$app" "$tag" "$migrate" "$rel"
    log "release accepted: $tag ($app)"
    prune_images
    return 0
  fi
  frozen && die "recovery started during the switch; state/pending kept, the application will be stopped by 'stop --recovery'"

  log "new release unhealthy; last log lines follow"
  local id
  id="$(container_id)"
  [[ -n "$id" ]] && d logs --tail 40 "$id" 2>&1 | sed 's/^/  app| /' >&2 || true
  if [[ -n "$previous" ]]; then
    assert_not_frozen "recovery started before the automatic rollback; state/pending kept"
    log "automatic application rollback to $previous (database is NOT rolled back$note)"
    switch_to "$previous"
    if healthy_now && ! frozen; then
      rm -f "$STATE_DIR/pending"
      printf '%s rejected %s %s migrated=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$app" "$tag" "$migrate" >>"$STATE_DIR/history"
      die "release $tag rejected; previous release restored and healthy"
    fi
    die "release $tag rejected AND previous release is not healthy: state/pending kept; manual intervention required"
  fi
  die "release $tag rejected and there is no previous release; state/pending kept"
}

cmd_migrate_status() {
  local tag="${1:-}" rel rc=0
  [[ -n "$tag" ]] || die "migrate-status needs a tag"
  validate_tag "$tag"
  [[ -f "$MIGRATE_ENV" ]] || die "migrate-status needs $MIGRATE_ENV (migration role)"
  # It connects with the migration role: not during a recovery, and never
  # alongside a deploy or a backup.
  lock_exclusive 5
  assert_not_frozen "migrate-status during recovery is part of the recovery procedure"
  check_app_env
  gate_begin
  check_engine
  secret_tmp rel
  verify_release "$tag" "$rel"
  pull_digest "$(release_value migrator "$rel")"
  migrate_status_clean "$(release_value migrator "$rel")" || rc=$?
  case "$rc" in
    0) log "no pending migrations" ;;
    1) log "PENDING migrations (see above)"; exit 1 ;;
    *) die "migrate:status unreadable" ;;
  esac
}

cmd_rollback() {
  local confirm="" target="" compatible=""
  while (($#)); do
    case "$1" in
      --confirm) confirm="${2:-}"; shift ;;
      --to) target="${2:-}"; shift ;;
      --schema-compatible) compatible=yes ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  lock_exclusive 5
  assert_not_frozen "no rollback during recovery"
  check_app_env
  gate_begin
  assert_consistent
  check_engine
  local current
  current="$(current_release || true)"
  [[ -n "$current" ]] || die "no current release recorded"
  if [[ -z "$target" ]]; then
    # The newest ACCEPTED release (deploy/rollback/reconcile) that is not the
    # current one. Rejected or never-committed transitions do not count.
    target="$(awk '$2 ~ /^(deploy|rollback|reconcile)$/ {print $3}' "$STATE_DIR/history" | tac | grep -v -x -F "$current" | head -n 1 || true)"
  fi
  [[ -n "$target" ]] || die "no previous accepted release recorded"
  awk -v t="$target" '$2 ~ /^(deploy|rollback|reconcile)$/ && $3 == t {found=1} END {exit !found}' "$STATE_DIR/history" ||
    die "$target is not a release this environment ever accepted"
  local tag
  tag="$(awk -v t="$target" '$2 ~ /^(deploy|rollback|reconcile|resume)$/ && $3 == t {tag=$4} END {print tag}' "$STATE_DIR/history")"
  require_confirmation "$tag" "$confirm"

  # A rollback past a migration is allowed only where the migration was
  # declared backward compatible with exactly this release. Nobody has shown
  # any other combination to work, and --schema-compatible cannot replace that.
  case "$(schema_verdict "$target")" in
    same) ;;
    declared)
      [[ "$compatible" == yes ]] ||
        die "migrations ran since $tag was accepted. They were declared backward compatible with it; pass --schema-compatible to confirm that $tag's code works on the current schema, otherwise use the D-025 recovery procedure."
      ;;
    restored)
      die "ROLLBACK REFUSED: a recovery was completed after $tag was accepted; nothing shows that it works on the restored database. Deploy forward, or use the D-025 recovery procedure."
      ;;
    *)
      die "ROLLBACK REFUSED: a migration after $tag did not start from it, so it was never declared compatible with $tag. Deploy forward, or use the D-025 recovery procedure."
      ;;
  esac

  local rel
  secret_tmp rel
  verify_release "$tag" "$rel"
  [[ "$(release_value app "$rel")" == "$target" ]] ||
    die "the verified release for $tag is $(release_value app "$rel"), not the recorded $target"

  log "rollback (application only) to $tag ($target). The database is not changed."
  write_pending rollback "$target" "$tag" no "$rel"
  switch_to "$target"
  if healthy_now && ! frozen; then
    commit_release rollback "$target" "$tag" no "$rel"
    log "rollback accepted: $tag"
    return 0
  fi
  die "rollback target is not healthy (or recovery started): state/pending kept; run './deploy.sh reconcile'"
}

cmd_reconcile() {
  local mode="${1:-}"
  [[ "$mode" == --return-to-current || "$mode" == --accept-pending ]] ||
    die "reconcile needs --return-to-current or --accept-pending"
  lock_exclusive 5
  assert_not_frozen "reconcile after recovery is part of the recovery procedure"
  check_app_env
  gate_begin
  check_engine
  local current running
  current="$(current_release || true)"
  running="$(running_image)"
  log "reconcile: recorded=${current:-none} running=${running:-none} pending=$(pending_value target || true)"
  if [[ "$mode" == --accept-pending ]]; then
    [[ -e "$STATE_DIR/pending" ]] || die "nothing pending to accept"
    local target tag rel
    target="$(pending_value target)"
    tag="$(pending_value tag)"
    [[ "$running" == "$target" ]] || die "the running container is not the pending target"
    secret_tmp rel
    verify_release "$tag" "$rel"
    [[ "$(release_value app "$rel")" == "$target" ]] || die "pending target does not match the verified release"
    healthy_now || die "the pending release is not healthy; use --return-to-current"
    assert_not_frozen "recovery started during the reconcile; state/pending kept"
    commit_release reconcile "$target" "$tag" "$(pending_value migrated)" "$rel"
    log "reconcile: accepted the pending release $tag"
    return 0
  fi
  [[ -n "$current" ]] || die "no recorded release to return to"
  local pending_migrated
  pending_migrated="$(pending_value migrated 2>/dev/null || true)"
  [[ "$pending_migrated" == yes ]] || pending_migrated=no
  switch_to "$current"
  healthy_now || die "recorded release $current is not healthy: manual intervention required"
  assert_not_frozen "recovery started during the reconcile; state/pending kept"
  rm -f "$STATE_DIR/pending"
  printf '%s reconcile-return %s - migrated=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$current" "$pending_migrated" >>"$STATE_DIR/history"
  log "reconcile: running the recorded release again"
}

cmd_status() {
  echo "environment: $DEPLOY_ENVIRONMENT  project: $COMPOSE_PROJECT_NAME  port: 127.0.0.1:$APP_PORT"
  echo "recorded: $(current_release || echo none)"
  echo "running:  $(running_image || true)"
  [[ -e "$STATE_DIR/pending" ]] && echo "PENDING:  $(pending_value action) to $(pending_value tag) since $(pending_value started)"
  [[ -e "$MAINTENANCE_FLAG" ]] && echo "MAINTENANCE: $(head -n 1 "$MAINTENANCE_FLAG") (freeze_id $(freeze_id))"
  if [[ -n "$(gate_token)" ]]; then
    echo "start gate: open"
    [[ -e "$MAINTENANCE_FLAG" ]] && echo "WARNING: gate open while MAINTENANCE is set (a resume is running or was killed); run './deploy.sh stop --recovery' to close it"
  else
    echo "start gate: closed (or not created yet)"
  fi
  echo "recent history:"
  tail -n 5 "$STATE_DIR/history" 2>/dev/null | sed 's/^/  /' || echo "  none"
}

cmd_stop() {
  local recovery="" wait=900
  while (($#)); do
    case "$1" in
      --recovery) recovery=yes ;;
      --wait) wait="${2:-}"; shift ;;
      *) die "unknown option $1" ;;
    esac
    shift || true
  done
  [[ -n "$recovery" ]] || die "stop needs --recovery (it stops the application and pauses its jobs)"
  [[ "$wait" =~ ^[0-9]{1,4}$ ]] && ((10#$wait <= 900)) || die "--wait takes 0 to 900 seconds"

  # 1. The freeze, before anything that can wait or fail. From here no
  #    container of the application starts (start-gate.sh).
  local freeze=ok
  with_gate_lock gate_close || freeze=failed
  [[ $freeze == ok ]] || log "ERROR: the freeze could not be recorded; stopping the application anyway"
  check_isolation

  # 2. The emergency stop itself does NOT wait for the lock.
  local stopped=ok
  stop_app_now || stopped=failed

  # 3. Wait for whatever still runs, then clean up what it left behind.
  exec 9>"$OPS_LOCK"
  if ! flock -w "$wait" 9; then
    [[ $freeze == ok && $stopped == ok ]] ||
      die "EMERGENCY STOP INCOMPLETE (freeze: $freeze, stop: $stopped) and the environment lock is held; run 'stop --recovery' again now"
    die "application stopped and frozen, but the environment lock was not released within $wait s: another operation is still finishing. It cannot start the application again (start gate closed). A migration it started may still be running and was left alone. Run 'stop --recovery' again until it reports success."
  fi
  remove_ephemeral_containers
  stop_app_now || stopped=failed
  [[ $freeze == ok ]] || die "the application was stopped but the FREEZE IS NOT RECORDED (disk full? permissions?): fix it and run 'stop --recovery' again"
  [[ $stopped == ok ]] || die "could not confirm that the application is stopped; the freeze holds (nothing new can start). Run 'stop --recovery' again"
  printf '%s stop-recovery %s - migrated=no\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(current_release || echo none)" >>"$STATE_DIR/history"
  log "application stopped, candidate and one-off containers removed, jobs and deploys frozen (MAINTENANCE)"
}

cmd_resume() {
  local signoff="" confirm=""
  while (($#)); do
    case "$1" in
      --signoff) signoff="${2:-}"; shift ;;
      --confirm) confirm="${2:-}"; shift ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  lock_exclusive 5
  [[ -e "$MAINTENANCE_FLAG" ]] || die "not in maintenance"
  # The freeze this resume is for. A later stop --recovery gives the freeze a
  # new id, and then this resume can neither open the gate nor lift the flag.
  local fid
  fid="$(freeze_id)"
  [[ -n "$fid" ]] || die "MAINTENANCE carries no freeze_id; run './deploy.sh stop --recovery' first"
  # D-025 section 9: the freeze lifts only after the restoration log records
  # a clean evidence comparison AND reconciliation of accounts,
  # subscriptions, payments and invoices. That verifier is SC-027; until it
  # exists, resume fails closed.
  [[ -n "$RECOVERY_RECONCILIATION_VERIFIER" && -x "$RECOVERY_RECONCILIATION_VERIFIER" ]] ||
    die "no reconciliation verifier configured (SC-027 not available). The freeze stays. Follow the owner's manual recovery procedure in deploy/README.md."
  [[ "$RECOVERY_RECONCILIATION_VERIFIER" == /* && -f "$RECOVERY_RECONCILIATION_VERIFIER" && ! -L "$RECOVERY_RECONCILIATION_VERIFIER" ]] &&
    trusted_verifier "$RECOVERY_RECONCILIATION_VERIFIER" ||
    die "the reconciliation verifier must be a regular file with an absolute path, owned by root or this user and not writable by others"
  [[ -n "$signoff" && -f "$signoff" && ! -L "$signoff" ]] || die "resume needs --signoff <owner sign-off file>"
  # One copy, read once: what is checked, verified and recorded is the same.
  local signed
  secret_tmp signed
  cat "$signoff" >"$signed"
  validate_signoff "$signed"
  local key
  for key in restore_id owner environment release freeze_id reconciliation_report_sha256; do
    [[ -n "$(env_value "$key" "$signed")" ]] || die "the sign-off must contain $key="
  done
  local restore_id report
  restore_id="$(env_value restore_id "$signed")"
  report="$(env_value reconciliation_report_sha256 "$signed")"
  [[ "$restore_id" =~ ^[A-Za-z0-9._:-]{1,120}$ ]] || die "restore_id may hold letters, digits and . _ : - only"
  [[ "$report" =~ ^[0-9a-f]{64}$ ]] || die "reconciliation_report_sha256 must be a SHA-256 in hex"
  [[ "$(env_value environment "$signed")" == "$DEPLOY_ENVIRONMENT" ]] || die "the sign-off is for another environment"
  # A sign-off answers for ONE freeze. An older one can never be used again.
  [[ "$(env_value freeze_id "$signed")" == "$fid" ]] || die "the sign-off is for another recovery stop (freeze_id); the freeze stays"
  local current tag
  current="$(current_release || true)"
  [[ -n "$current" ]] || die "no current release recorded"
  tag="$(awk -v t="$current" '$2 ~ /^(deploy|rollback|reconcile|resume)$/ && $3 == t {tag=$4} END {print tag}' "$STATE_DIR/history")"
  [[ "$confirm" == "$tag" ]] || die "resume requires --confirm $tag"
  [[ "$(env_value release "$signed")" == "$tag" ]] || die "the sign-off is for release $(env_value release "$signed"), the recorded release is $tag"
  # The verifier (SC-027) answers with exit 0 AND one exact last line that
  # repeats what it verified. Anything else, a crash or silence included, is a
  # refusal.
  local answer expected
  expected="RECOVERY-VERIFIED environment=$DEPLOY_ENVIRONMENT release=$tag freeze_id=$fid restore_id=$restore_id report_sha256=$report"
  answer="$("$RECOVERY_RECONCILIATION_VERIFIER" --environment "$DEPLOY_ENVIRONMENT" --release "$tag" --freeze-id "$fid" --signoff "$signed" </dev/null 9>&-)" ||
    die "reconciliation verifier refused the sign-off; the freeze stays"
  [[ "$(tail -n 1 <<<"$answer")" == "$expected" ]] ||
    die "the reconciliation verifier did not confirm this recovery; the freeze stays"
  check_app_env
  check_engine
  check_port
  # Nothing left over may still be running when the gate opens.
  stop_app_now || die "could not confirm that the application is stopped; the freeze stays"
  RESUMING=yes
  with_gate_lock gate_open "$fid" || die "a new recovery stop was requested; the freeze stays"
  START_TOKEN="$(gate_token)"
  [[ -n "$START_TOKEN" ]] || die "a new recovery stop was requested; the freeze stays"
  # The release proves itself as a candidate, which publishes no port. Until
  # the freeze is lifted below nothing serves anyone, even if this script is
  # killed in between.
  preflight "$current" || {
    with_gate_lock test "$(freeze_id)" == "$fid" || die "a new recovery stop was requested during the resume; the freeze stays"
    die "resumed release is not healthy: the freeze stays, nothing was started"
  }
  cat "$signed" >>"$STATE_DIR/recovery-log"
  with_gate_lock gate_unfreeze "$fid" "$START_TOKEN" ||
    die "a new recovery stop was requested during the resume: the freeze stays"
  RESUMING=""
  printf '%s resume %s %s migrated=no signoff=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$current" "$tag" "$(sha256sum "$signed" | cut -c1-16)" >>"$STATE_DIR/history"
  sync "$STATE_DIR/history" 2>/dev/null || true
  START_TOKEN="$(gate_token)"
  if ! frozen && APP_IMAGE="$current" compose up -d --no-deps app && healthy_now && ! frozen; then
    log "resumed $tag after verified reconciliation and owner sign-off"
    return 0
  fi
  # Healthy as a candidate, but not in service: back to a freeze of its own,
  # which needs a new sign-off.
  with_gate_lock gate_close || log "ERROR: the new freeze could not be recorded"
  stop_app_now || log "ERROR: could not confirm that the application is stopped; run 'stop --recovery'"
  die "resumed release is not healthy in service: frozen again (a new freeze_id), the application is stopped"
}

# validate_signoff <file>: plain key=value lines, each key once.
validate_signoff() {
  local line key
  local -A seen=()
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^([a-z][a-z0-9_]{0,60})=([A-Za-z0-9._:@/+-][A-Za-z0-9._:@/+ -]{0,200})$ ]] ||
      die "the sign-off may hold plain key=value lines only"
    key="${BASH_REMATCH[1]}"
    [[ -z "${seen[$key]:-}" ]] || die "the sign-off names $key twice"
    seen[$key]=1
  done <"$1"
}

# trusted_verifier <file>: root's or this user's, and nobody else can write it.
trusted_verifier() {
  local uid mode
  read -r uid mode < <(stat -c '%u %a' "$1" 2>/dev/null) || return 1
  [[ "$uid" == 0 || "$uid" == "$(id -u)" || " $TRUSTED_UIDS " == *" $uid "* ]] && (((8#$mode & 8#022) == 0))
}

# ---------------------------------------------------------------------------
# administrator access (SC-019)
#
# One reviewed way to create, check and recover an administrator: the private
# command of the application (src/scripts/admin-access.ts), run from the
# verified release's migrator image.
#
#   - The password comes from the command's own hidden prompt, or on standard
#     input with --password-stdin. It is never an argument, a variable or a
#     file, and the container keeps no log.
#   - The container receives DATABASE_URL and PAYLOAD_SECRET and no other
#     value from app.env. Everything else the configuration insists on is a
#     placeholder that works nowhere (admin-placeholders.env).
#   - It can reach the database and nothing else. It sits on an internal
#     network without a route out; a relay on that network forwards exactly
#     one host and port, the database's. TLS stays end to end.
#   - It starts through the start gate and holds the environment lock, so it
#     never runs during a recovery freeze.

# database_endpoint: "<host> <port>" of DATABASE_URL in app.env, never logged.
database_endpoint() {
  local url
  url="$(env_value DATABASE_URL "$APP_ENV")"
  [[ "$url" =~ ^postgres(ql)?://[^/@[:space:]]+@([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?)(:([0-9]{1,5}))?/[^/[:space:]]+$ ]] || return 1
  local host="${BASH_REMATCH[2]}" port="${BASH_REMATCH[5]:-5432}"
  # A name, not an address: the container finds the relay under this name.
  [[ "$host" =~ [A-Za-z] && "$host" != localhost ]] || return 1
  # libpq and pg let a URL parameter name another server. Not here.
  [[ ! "$url" =~ [?\&](host|hostaddr|port)= ]] || return 1
  printf '%s %s' "$host" "$port"
}

admin_names() {
  ADMIN_NET="${COMPOSE_PROJECT_NAME}-admin"
  ADMIN_RELAY="${COMPOSE_PROJECT_NAME}-admin-relay"
  ADMIN_CONTAINER="${COMPOSE_PROJECT_NAME}-admin"
}

admin_network_down() {
  admin_names
  d rm -f "$ADMIN_CONTAINER" "$ADMIN_RELAY" >/dev/null 2>&1 || true
  d network rm "$ADMIN_NET" >/dev/null 2>&1 || true
}

# The relay: no secret, no configuration, one destination.
ADMIN_RELAY_JS='const n=require("net"),[h,p]=process.argv.slice(1);n.createServer(c=>{const u=n.connect({host:h,port:+p});c.pipe(u).pipe(c);const x=()=>{c.destroy();u.destroy()};c.on("error",x);u.on("error",x);c.on("close",x);u.on("close",x)}).listen(+p,"0.0.0.0",()=>console.log("relay ready"))'

# admin_network_up <image> <host> <port>: prints the relay's address on the
# internal network.
admin_network_up() {
  local image="$1" host="$2" port="$3" i ip
  local labels=(--label "com.docker.compose.project=${COMPOSE_PROJECT_NAME}" --label com.docker.compose.oneoff=True --label cz.sazejchytre.role=admin)
  d network create --internal "${labels[@]}" "$ADMIN_NET" >/dev/null || return 1
  d run -d --name "$ADMIN_RELAY" "${labels[@]}" --network bridge --entrypoint node \
    --memory 96m --memory-swap 96m --cpus 0.25 --pids-limit 32 --read-only \
    --cap-drop ALL --security-opt no-new-privileges:true --log-driver json-file --log-opt max-size=1m --log-opt max-file=1 \
    "$image" -e "$ADMIN_RELAY_JS" "$host" "$port" >/dev/null || return 1
  d network connect "$ADMIN_NET" "$ADMIN_RELAY" || return 1
  for i in $(seq 1 30); do
    d logs "$ADMIN_RELAY" 2>&1 | grep -q '^relay ready' && break
    sleep 0.5
  done
  ip="$(d inspect --format "{{(index .NetworkSettings.Networks \"$ADMIN_NET\").IPAddress}}" "$ADMIN_RELAY")" || return 1
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  printf '%s' "$ip"
}

cmd_admin() {
  local tag="" action="" confirm="" stdin="" email="" id="" args=()
  while (($#)); do
    case "$1" in
      --email)
        [[ "${2:-}" =~ ^[^[:space:][:cntrl:]]{3,254}$ && "$2" == *@* ]] || die "--email needs an address"
        email="$2"; args+=(--email "$2"); shift ;;
      --name)
        [[ -n "${2:-}" && "${#2}" -le 100 && ! "$2" =~ [[:cntrl:]] && "$2" != -* ]] || die "--name needs a name of at most 100 characters"
        args+=(--name "$2"); shift ;;
      --id)
        [[ "${2:-}" =~ ^[0-9]{1,9}$ ]] || die "--id needs a number"
        id="$2"; args+=(--id "$2"); shift ;;
      --password-stdin) stdin=yes ;;
      --confirm) confirm="${2:-}"; shift ;;
      --password* | --pass*) die "a password is never an argument: use the hidden prompt or --password-stdin" ;;
      -*) die "unknown option ${1%%=*}" ;;
      *)
        if [[ -z "$tag" ]]; then tag="$1"
        elif [[ -z "$action" ]]; then action="$1"
        else die "unexpected argument (a password is never an argument)"
        fi ;;
    esac
    shift
  done
  [[ -n "$tag" ]] || die "admin needs a release tag"
  validate_tag "$tag"
  case "$action" in
    status) [[ ${#args[@]} == 0 && -z "$stdin" ]] || die "admin status takes no options" ;;
    init | verify) [[ -n "$email" && -z "$id" ]] || die "admin $action needs --email" ;;
    recover) [[ -n "$email" || -n "$id" ]] || die "admin recover needs --email or --id" ;;
    *) die "admin needs one of: status, init, verify, recover" ;;
  esac
  [[ "$action" == status ]] || require_confirmation "$tag" "$confirm"
  local io=(-i)
  if [[ "$action" != status && -z "$stdin" ]]; then
    [[ -t 0 && -t 1 ]] || die "no terminal for the hidden password prompt: run it in a terminal or use --password-stdin"
    io=(-it)
  fi

  lock_exclusive 5
  assert_not_frozen "administrator access during a recovery is part of the recovery procedure (SC-027)"
  check_app_env
  gate_begin
  check_engine
  [[ -f "$ADMIN_PLACEHOLDERS" ]] || die "missing $ADMIN_PLACEHOLDERS"
  validate_env_file "$ADMIN_PLACEHOLDERS"
  grep -Eq '^(DATABASE_URL|PAYLOAD_SECRET)=' "$ADMIN_PLACEHOLDERS" && die "$ADMIN_PLACEHOLDERS must not set DATABASE_URL or PAYLOAD_SECRET"
  local endpoint host port rel migrator envfile ip rc=0
  endpoint="$(database_endpoint)" || die "DATABASE_URL in app.env must name one database host (no address, no list, no host parameter)"
  read -r host port <<<"$endpoint"
  [[ -n "$(env_value PAYLOAD_SECRET "$APP_ENV")" ]] || die "app.env has no PAYLOAD_SECRET"
  secret_tmp rel
  verify_release "$tag" "$rel"
  migrator="$(release_value migrator "$rel")"
  pull_digest "$migrator"
  secret_tmp envfile
  {
    cat "$ADMIN_PLACEHOLDERS"
    printf '\nNODE_ENV=production\nDATABASE_URL=%s\nPAYLOAD_SECRET=%s\n' "$(env_value DATABASE_URL "$APP_ENV")" "$(env_value PAYLOAD_SECRET "$APP_ENV")"
  } >"$envfile"

  admin_network_down
  ADMIN_RUNNING=yes
  ip="$(admin_network_up "$migrator" "$host" "$port")" || die "the private network to the database could not be set up; nothing was run"
  assert_not_frozen "recovery started before the administrator command"
  # Only the action is logged: the address is the administrator's.
  log "administrator command: $action (release $tag)"
  d run --rm "${io[@]}" --name "$ADMIN_CONTAINER" \
    --label "com.docker.compose.project=${COMPOSE_PROJECT_NAME}" --label com.docker.compose.oneoff=True --label cz.sazejchytre.role=admin \
    --network "$ADMIN_NET" --dns 127.0.0.1 --add-host "$host:$ip" \
    --env-file "$envfile" -e SC_START_TOKEN="$START_TOKEN" \
    --mount "type=bind,source=$GATE_DIR,target=/run/sc-gate,readonly" \
    --mount "type=bind,source=$DIR/start-gate.sh,target=/run/sc-start-gate.sh,readonly" \
    --entrypoint /bin/sh \
    --memory 768m --memory-swap 768m --cpus 1.0 --pids-limit 128 --init \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --cap-drop ALL --security-opt no-new-privileges:true --log-driver none \
    "$migrator" /run/sc-start-gate.sh \
    node --no-deprecation --import tsx src/scripts/admin-access.ts "$action" "${args[@]}" ${stdin:+--password-stdin} || rc=$?
  ADMIN_RUNNING=""
  admin_network_down
  rm -f "$envfile"
  case "$rc" in
    0) log "administrator command finished: $action" ;;
    2) die "administrator command refused; nothing was changed" ;;
    3) die "refused: the account is temporarily locked; nothing was changed" ;;
    4) die "the outcome could not be confirmed: run './deploy.sh admin $tag status' before anything else" ;;
    75) die "recovery started: the administrator command did not run" ;;
    *) die "administrator command failed (exit $rc)" ;;
  esac
}

main() {
  clean_environment "$@"
  local command="${1:-}"
  [[ -n "$command" ]] || usage
  shift || true
  load_conf
  case "$command" in
    verify) cmd_verify "$@" ;;
    deploy) cmd_deploy "$@" ;;
    migrate-status) cmd_migrate_status "$@" ;;
    rollback) cmd_rollback "$@" ;;
    reconcile) cmd_reconcile "$@" ;;
    status) cmd_status ;;
    stop) cmd_stop "$@" ;;
    resume) cmd_resume "$@" ;;
    admin) cmd_admin "$@" ;;
    -h | --help | help) usage ;;
    *) die "unknown command $command" ;;
  esac
}

main "$@"
