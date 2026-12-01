#!/usr/bin/env bash
# sazejchytre.cz — deploy, migrate, roll back one environment on the VPS.
#
# Lives in /srv/sazejchytre/<environment>/ next to compose.yml, deploy.conf
# and app.env (see deploy/README.md for the layout and the runbook).
#
#   ./deploy.sh deploy <tag> (--migrate | --no-migrate) [options]
#   ./deploy.sh migrate-status <tag>
#   ./deploy.sh rollback [--confirm <tag>]
#   ./deploy.sh status
#   ./deploy.sh stop --recovery        (D-025: stop before a restore)
#   ./deploy.sh resume --confirm <tag> (after the owner's recovery sign-off)
#
# <tag> is `<40-hex commit sha>-<environment>`, exactly as published by
# .github/workflows/image.yml. The image is pinned by digest the moment it is
# pulled, and only digests are recorded and rolled back to.
#
# What this script never does:
#   - build an image (D-004: no builds on the server);
#   - run a migration without --migrate, or any "down" migration;
#   - roll the database back. A rollback changes the application image only.
#     Database recovery is Neon branching / restore / a verified backup, under
#     the D-025 recovery procedure, and is a human decision.
#   - deploy an image built for another environment.

set -Eeuo pipefail
umask 077

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="$DIR/deploy.conf"
APP_ENV="$DIR/app.env"
COMPOSE_FILE="$DIR/compose.yml"
STATE_DIR="$DIR/state"
LOG_FILE="$DIR/deploy.log"
MAINTENANCE_FLAG="$DIR/MAINTENANCE"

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

usage() {
  sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 2
}

# Reads KEY=value from a dotenv file WITHOUT sourcing it: app.env holds
# secrets and is never executed as shell.
dotenv_value() {
  local key="$1" file="$2" value
  value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$file" | tail -n 1)"
  value="${value%$'\r'}"
  value="${value%\"}"; value="${value#\"}"
  value="${value%\'}"; value="${value#\'}"
  printf '%s' "$value"
}

load_conf() {
  [[ -f "$CONF" ]] || die "missing $CONF (copy deploy/environments/<env>.conf)"
  [[ -f "$COMPOSE_FILE" ]] || die "missing $COMPOSE_FILE"
  # deploy.conf is non-secret, owned by the deploy user and holds only
  # KEY=value lines, so it is read the same way as app.env.
  local key
  for key in DEPLOY_ENVIRONMENT COMPOSE_PROJECT_NAME APP_PORT IMAGE_REPOSITORY \
    APP_MEM_LIMIT APP_NODE_HEAP_MB HEALTH_TIMEOUT_SECONDS PREFLIGHT_CANDIDATE \
    KEEP_RELEASES REQUIRE_CONFIRMATION MIN_FREE_DISK_MB; do
    printf -v "$key" '%s' "$(dotenv_value "$key" "$CONF")"
  done
  [[ "$DEPLOY_ENVIRONMENT" =~ ^(staging|production)$ ]] ||
    die "DEPLOY_ENVIRONMENT must be staging or production"
  [[ "$APP_PORT" =~ ^[0-9]+$ ]] || die "APP_PORT must be a number"
  [[ -n "$COMPOSE_PROJECT_NAME" && -n "$IMAGE_REPOSITORY" ]] ||
    die "COMPOSE_PROJECT_NAME and IMAGE_REPOSITORY are required"
  HEALTH_TIMEOUT_SECONDS="${HEALTH_TIMEOUT_SECONDS:-150}"
  PREFLIGHT_CANDIDATE="${PREFLIGHT_CANDIDATE:-1}"
  KEEP_RELEASES="${KEEP_RELEASES:-2}"
  MIN_FREE_DISK_MB="${MIN_FREE_DISK_MB:-3072}"
  if [[ "$DEPLOY_ENVIRONMENT" == production ]]; then
    REQUIRE_CONFIRMATION=1
  fi
  mkdir -p "$STATE_DIR"
}

check_app_env() {
  [[ -f "$APP_ENV" ]] || die "missing $APP_ENV"
  local mode
  mode="$(stat -c '%a' "$APP_ENV")"
  [[ "$mode" == 600 || "$mode" == 400 ]] ||
    die "$APP_ENV must be mode 600 (is $mode)"
  if [[ -f "$DIR/migrate.env" ]]; then
    mode="$(stat -c '%a' "$DIR/migrate.env")"
    [[ "$mode" == 600 || "$mode" == 400 ]] ||
      die "$DIR/migrate.env must be mode 600 (is $mode)"
  fi
  # One plain KEY=value per line. `docker run --env-file` (the preflight)
  # does not strip quotes the way Compose does, so a quoted value would mean
  # two different configurations.
  if grep -Eq "^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=[\"']" "$APP_ENV"; then
    die "$APP_ENV must not quote values (KEY=value, one per line)"
  fi
  local stripe
  stripe="$(dotenv_value STRIPE_SECRET_KEY "$APP_ENV")"
  if [[ "$DEPLOY_ENVIRONMENT" == staging && "$stripe" == sk_live_* ]]; then
    die "staging must never hold a live Stripe key"
  fi
  local accounting
  accounting="$(dotenv_value ACCOUNTING_PROVIDER "$APP_ENV")"
  if [[ "$DEPLOY_ENVIRONMENT" == staging && -n "$accounting" && "$accounting" != FAKE ]]; then
    die "staging must keep ACCOUNTING_PROVIDER=FAKE"
  fi
}

compose() {
  # Compose interpolates the whole file, so APP_IMAGE needs a value even for
  # a migration-only run before the first release exists.
  local app_image="${APP_IMAGE:-$(current_release || true)}"
  APP_IMAGE="${app_image:-no-release-yet}" \
    MIGRATOR_IMAGE="${MIGRATOR_IMAGE:-}" \
    docker compose --project-directory "$DIR" -f "$COMPOSE_FILE" \
    --env-file "$CONF" "$@"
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
  if [[ "${REQUIRE_CONFIRMATION:-0}" == 1 && "$given" != "$expected" ]]; then
    die "$DEPLOY_ENVIRONMENT requires --confirm $expected"
  fi
}

check_disk() {
  local root avail
  root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
  avail="$(df -Pm "$root" | awk 'NR==2 {print $4}')"
  [[ "$avail" =~ ^[0-9]+$ ]] || die "cannot read free disk space for $root"
  # With Docker's containerd image store, layers live under
  # /var/lib/containerd; check once that it is on the same filesystem.
  ((avail >= MIN_FREE_DISK_MB)) ||
    die "only ${avail} MB free under $root, need ${MIN_FREE_DISK_MB} MB. Free space without touching other projects' images; see deploy/README.md, 'Capacity'."
  log "disk: ${avail} MB free under $root"
}

# The loopback port must be free, or held by this environment's own app
# container. Anything else (another project, the other environment) stops the
# deploy before a container is created.
check_port() {
  command -v ss >/dev/null 2>&1 || { log "ss not installed: port check skipped"; return 0; }
  local holder own
  holder="$(ss -H -ltn "( sport = :${APP_PORT} )" 2>/dev/null)"
  [[ -z "$holder" ]] && return 0
  own="$(docker ps --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}" \
    --filter label=com.docker.compose.service=app --format '{{.Ports}}' 2>/dev/null)"
  [[ "$own" == *"127.0.0.1:${APP_PORT}->"* ]] && return 0
  die "port ${APP_PORT} is in use by something other than ${COMPOSE_PROJECT_NAME}: ${holder}"
}

# MemAvailable in MB.
mem_available_mb() {
  awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo
}

# "640m" / "1g" -> MB
to_mb() {
  local v="${1,,}"
  case "$v" in
    *g) echo $((${v%g} * 1024)) ;;
    *m) echo "${v%m}" ;;
    *) die "unsupported memory value: $1" ;;
  esac
}

pull_pinned() {
  # Pulls <repository>:<tag> and prints the digest reference repo@sha256:...
  local ref="$IMAGE_REPOSITORY:$1" digest
  docker pull --quiet "$ref" >/dev/null || die "pull failed: $ref"
  digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" |
    grep -m1 "^${IMAGE_REPOSITORY}@sha256:" || true)"
  [[ -n "$digest" ]] || die "no registry digest for $ref"
  printf '%s' "$digest"
}

check_labels() {
  local image="$1" env_label url_label expected_url
  env_label="$(docker image inspect --format '{{index .Config.Labels "cz.sazejchytre.environment"}}' "$image")"
  [[ "$env_label" == "$DEPLOY_ENVIRONMENT" ]] ||
    die "image $image is labelled environment=$env_label, expected $DEPLOY_ENVIRONMENT"
  url_label="$(docker image inspect --format '{{index .Config.Labels "cz.sazejchytre.public-server-url"}}' "$image")"
  expected_url="$(dotenv_value NEXT_PUBLIC_SERVER_URL "$APP_ENV")"
  if [[ -n "$url_label" ]]; then
    [[ "$url_label" == "$expected_url" ]] ||
      die "image was built for $url_label but app.env says NEXT_PUBLIC_SERVER_URL=$expected_url"
  fi
}

current_release() {
  [[ -s "$STATE_DIR/current" ]] && cat "$STATE_DIR/current"
}

previous_release() {
  local current
  current="$(current_release || true)"
  [[ -s "$STATE_DIR/history" ]] || return 1
  # newest accepted release that is not the current one
  tac "$STATE_DIR/history" | awk '{print $2}' | grep -v -x -F "${current:-none}" | head -n 1
}

record_release() {
  local digest="$1" tag="$2"
  printf '%s\n' "$digest" >"$STATE_DIR/current.tmp"
  mv "$STATE_DIR/current.tmp" "$STATE_DIR/current"
  printf '%s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$digest" "$tag" >>"$STATE_DIR/history"
}

container_id() {
  compose ps -q app 2>/dev/null | head -n 1
}

wait_healthy() {
  # wait_healthy <container> <seconds>
  local id="$1" timeout="$2" waited=0 status
  while ((waited < timeout)); do
    status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || echo missing)"
    case "$status" in
      healthy) return 0 ;;
      missing) return 1 ;;
    esac
    if [[ "$(docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null)" != true ]]; then
      return 1
    fi
    # A crash loop under `restart: unless-stopped` is never going to become
    # healthy; do not wait out the whole timeout for it.
    if (($(docker inspect --format '{{.RestartCount}}' "$id" 2>/dev/null || echo 0) >= 2)); then
      return 1
    fi
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

probe_port() {
  # The same check the reverse proxy depends on: loopback port answers 200.
  local code
  if command -v curl >/dev/null 2>&1; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "http://127.0.0.1:${APP_PORT}/healthz" || true)"
    [[ "$code" == 200 ]] || { log "probe 127.0.0.1:${APP_PORT}/healthz answered ${code:-nothing}"; return 1; }
  else
    log "curl not installed: loopback probe skipped, container health used alone"
  fi
  return 0
}

# Starts the candidate image beside the running release, without a published
# port, and waits for its own healthcheck. Proves the image boots against the
# real configuration before anything is switched.
preflight() {
  local image="$1" name="${COMPOSE_PROJECT_NAME}-candidate" need avail
  if [[ "$PREFLIGHT_CANDIDATE" != 1 ]]; then
    log "preflight disabled (PREFLIGHT_CANDIDATE=0): old container stops before the new one starts"
    return 0
  fi
  need="$(to_mb "$APP_MEM_LIMIT")"
  avail="$(mem_available_mb)"
  if ((avail < need + 256)); then
    die "MemAvailable ${avail} MB < ${need} MB (candidate limit) + 256 MB margin. Not starting two containers. Free memory or set PREFLIGHT_CANDIDATE=0."
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  log "preflight: starting candidate $image (MemAvailable ${avail} MB)"
  docker run -d --name "$name" \
    --env-file "$APP_ENV" \
    -e NODE_ENV=production -e PORT=3000 -e HOSTNAME=0.0.0.0 \
    -e NODE_OPTIONS="--max-old-space-size=${APP_NODE_HEAP_MB}" \
    --memory "$APP_MEM_LIMIT" --memory-swap "$APP_MEM_LIMIT" \
    --pids-limit 256 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --tmpfs /app/.next/cache:rw,noexec,nosuid,size=32m,uid=1000,gid=1000 \
    --tmpfs /app/.next/server/route-cache:rw,noexec,nosuid,size=8m,uid=1000,gid=1000 \
    --cap-drop ALL --security-opt no-new-privileges:true --init \
    --health-interval 5s --health-start-period 90s --health-retries 3 \
    --log-driver json-file --log-opt max-size=5m --log-opt max-file=1 \
    --label cz.sazejchytre.environment="$DEPLOY_ENVIRONMENT" \
    --label cz.sazejchytre.role=candidate \
    "$image" >/dev/null
  if wait_healthy "$name" "$HEALTH_TIMEOUT_SECONDS"; then
    log "preflight: candidate healthy"
    docker stop --time 30 "$name" >/dev/null || true
    docker rm "$name" >/dev/null || true
    return 0
  fi
  log "preflight: candidate NOT healthy; last log lines follow"
  docker logs --tail 40 "$name" 2>&1 | sed 's/^/  candidate| /' >&2 || true
  docker rm -f "$name" >/dev/null 2>&1 || true
  die "release rejected before the switch; the running release is untouched"
}

switch_to() {
  # switch_to <digest-ref>: recreate the app container on this image.
  APP_IMAGE="$1" compose up -d --no-deps --remove-orphans app
}

prune_images() {
  # Keep the current release and the KEEP_RELEASES most recent others.
  #
  # Only images LABELLED FOR THIS ENVIRONMENT are candidates. Staging and
  # production pull from the same repository, so without the label filter a
  # staging deploy would delete production's rollback images. Images of any
  # other repository or project are never listed, let alone removed, and an
  # image a container still uses is refused by Docker (no --force here).
  local keep line
  keep="$(
    {
      current_release || true
      tac "$STATE_DIR/history" 2>/dev/null | awk '{print $2}' | awk '!seen[$0]++' | head -n "$((KEEP_RELEASES + 1))"
    } | sort -u
  )"
  while read -r line; do
    [[ -z "$line" ]] && continue
    if ! grep -qx -F "$line" <<<"$keep"; then
      docker image rm "$line" >/dev/null 2>&1 && log "pruned $line" || true
    fi
  done < <(docker image ls --digests \
    --filter "label=cz.sazejchytre.environment=${DEPLOY_ENVIRONMENT}" \
    --format '{{.Repository}}@{{.Digest}}' "$IMAGE_REPOSITORY" |
    grep '@sha256:' || true)
}

lock() {
  exec 9>"$DIR/.deploy.lock"
  flock -n 9 || die "another deploy.sh run holds the lock"
}

# ---------------------------------------------------------------------------
# commands

cmd_deploy() {
  local tag="" migrate="" confirm="" backup_ref=""
  while (($#)); do
    case "$1" in
      --migrate) migrate=yes ;;
      --no-migrate) migrate=no ;;
      --confirm) confirm="${2:-}"; shift ;;
      --backup-ref) backup_ref="${2:-}"; shift ;;
      -*) die "unknown option $1" ;;
      *) [[ -z "$tag" ]] || die "one tag only"; tag="$1" ;;
    esac
    shift
  done
  [[ -n "$tag" ]] || die "deploy needs a tag"
  [[ -n "$migrate" ]] || die "say --migrate or --no-migrate explicitly"
  [[ ! -e "$MAINTENANCE_FLAG" ]] || die "MAINTENANCE flag present (recovery in progress); see deploy/README.md"
  validate_tag "$tag"
  require_confirmation "$tag" "$confirm"
  if [[ "$migrate" == yes && "$DEPLOY_ENVIRONMENT" == production && -z "$backup_ref" ]]; then
    die "production --migrate needs --backup-ref <Neon restore point / backup object> taken before this run"
  fi
  check_app_env
  lock
  check_disk
  check_port

  local image previous
  previous="$(current_release || true)"
  image="$(pull_pinned "$tag")"
  check_labels "$image"
  log "deploy $tag -> $image (previous: ${previous:-none}, migrate: $migrate${backup_ref:+, backup: $backup_ref})"

  if [[ "$migrate" == yes ]]; then
    local migrator
    migrator="$(pull_pinned "$tag-migrator")"
    log "migration status before:"
    MIGRATOR_IMAGE="$migrator" compose --profile migrate run --rm -T migrate \
      node node_modules/payload/bin.js migrate:status 2>&1 | sed 's/^/  status| /' >&2 ||
      die "migrate:status failed; nothing was changed"
    log "running migrations (forward only) with $migrator"
    if ! MIGRATOR_IMAGE="$migrator" compose --profile migrate run --rm -T migrate 2>&1 | sed 's/^/  migrate| /' >&2; then
      die "MIGRATION FAILED. The new release was NOT started; the running release is untouched. Do not retry blindly and never run a down migration: follow deploy/README.md, 'Failed migration' (D-025 recovery)."
    fi
    log "migrations applied"
    docker image rm "$migrator" >/dev/null 2>&1 || true
  fi

  preflight "$image"

  switch_to "$image"
  local id
  id="$(container_id)"
  if [[ -n "$id" ]] && wait_healthy "$id" "$HEALTH_TIMEOUT_SECONDS" && probe_port; then
    record_release "$image" "$tag"
    log "release accepted: $tag ($image)"
    prune_images
    return 0
  fi

  log "new release unhealthy; last log lines follow"
  [[ -n "$id" ]] && docker logs --tail 40 "$id" 2>&1 | sed 's/^/  app| /' >&2 || true
  if [[ -n "$previous" ]]; then
    log "automatic application rollback to $previous (database is NOT rolled back)"
    switch_to "$previous"
    id="$(container_id)"
    if [[ -n "$id" ]] && wait_healthy "$id" "$HEALTH_TIMEOUT_SECONDS"; then
      die "release $tag rejected; previous release restored and healthy"
    fi
    die "release $tag rejected AND previous release is not healthy: manual intervention required"
  fi
  die "release $tag rejected and there is no previous release to return to"
}

cmd_migrate_status() {
  local tag="${1:-}"
  [[ -n "$tag" ]] || die "migrate-status needs a tag"
  validate_tag "$tag"
  check_app_env
  local migrator
  migrator="$(pull_pinned "$tag-migrator")"
  MIGRATOR_IMAGE="$migrator" compose --profile migrate run --rm -T migrate \
    node node_modules/payload/bin.js migrate:status
}

cmd_rollback() {
  local confirm="" target=""
  while (($#)); do
    case "$1" in
      --confirm) confirm="${2:-}"; shift ;;
      --to) target="${2:-}"; shift ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  [[ ! -e "$MAINTENANCE_FLAG" ]] || die "MAINTENANCE flag present (recovery in progress)"
  check_app_env
  lock
  target="${target:-$(previous_release || true)}"
  [[ -n "$target" ]] || die "no previous release recorded"
  grep -q -F " $target " "$STATE_DIR/history" ||
    die "$target is not a release this environment ever accepted"
  local tag
  tag="$(grep -F " $target " "$STATE_DIR/history" | tail -n 1 | awk '{print $3}')"
  require_confirmation "$tag" "$confirm"
  docker image inspect "$target" >/dev/null 2>&1 || docker pull --quiet "$target" >/dev/null ||
    die "rollback image $target is neither local nor pullable"
  log "rollback (application only) to $tag ($target). The database is not changed: if the newer release ran a migration, the older code must be compatible with it; otherwise use the D-025 recovery procedure instead."
  switch_to "$target"
  local id
  id="$(container_id)"
  if [[ -n "$id" ]] && wait_healthy "$id" "$HEALTH_TIMEOUT_SECONDS" && probe_port; then
    record_release "$target" "$tag"
    log "rollback accepted: $tag"
    return 0
  fi
  die "rollback target is not healthy: manual intervention required"
}

cmd_status() {
  echo "environment: $DEPLOY_ENVIRONMENT  project: $COMPOSE_PROJECT_NAME  port: 127.0.0.1:$APP_PORT"
  echo "current:  $(current_release || echo none)"
  echo "previous: $(previous_release || echo none)"
  [[ -e "$MAINTENANCE_FLAG" ]] && echo "MAINTENANCE: $(cat "$MAINTENANCE_FLAG")"
  echo "recent releases:"
  tail -n 5 "$STATE_DIR/history" 2>/dev/null | sed 's/^/  /' || echo "  none"
  compose ps app || true
}

cmd_stop() {
  [[ "${1:-}" == --recovery ]] || die "stop needs --recovery (it stops the application and pauses its jobs)"
  lock
  printf 'stopped for recovery at %s by %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${SUDO_USER:-${USER:-$(id -un)}}" >"$MAINTENANCE_FLAG"
  compose stop app
  log "application stopped and jobs paused for recovery (MAINTENANCE flag set)"
}

cmd_resume() {
  local confirm=""
  [[ "${1:-}" == --confirm ]] && confirm="${2:-}"
  [[ -e "$MAINTENANCE_FLAG" ]] || die "not in maintenance"
  check_app_env
  lock
  local current tag
  current="$(current_release || true)"
  [[ -n "$current" ]] || die "no current release recorded"
  tag="$(grep -F " $current " "$STATE_DIR/history" | tail -n 1 | awk '{print $3}')"
  [[ "$confirm" == "$tag" ]] || die "resume requires --confirm $tag, given only after the owner's recovery sign-off (D-025)"
  rm -f "$MAINTENANCE_FLAG"
  APP_IMAGE="$current" compose up -d --no-deps app
  local id
  id="$(container_id)"
  wait_healthy "$id" "$HEALTH_TIMEOUT_SECONDS" || die "resumed release is not healthy"
  log "resumed $tag after recovery sign-off"
}

main() {
  local command="${1:-}"
  [[ -n "$command" ]] || usage
  shift || true
  load_conf
  case "$command" in
    deploy) cmd_deploy "$@" ;;
    migrate-status) cmd_migrate_status "$@" ;;
    rollback) cmd_rollback "$@" ;;
    status) cmd_status ;;
    stop) cmd_stop "$@" ;;
    resume) cmd_resume "$@" ;;
    -h | --help | help) usage ;;
    *) die "unknown command $command" ;;
  esac
}

main "$@"
