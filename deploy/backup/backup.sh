#!/usr/bin/env bash
# sazejchytre.cz — nightly encrypted database backup to R2, on the VPS.
#
#   backup.sh <environment-dir>     e.g. /srv/sazejchytre/production
#
# Reads <environment-dir>/backup.env (mode 600; template in
# deploy/backup/backup.env.example) and runs the tools image once.
#
# - pg_dump from a READ-ONLY role on the DIRECT (non-pooled) Neon endpoint,
#   in one exported snapshot together with the inventory the restore check
#   compares against (migration head, tables with exact row counts, triggers);
# - encrypted with age to the owner's PUBLIC key (confidentiality only);
# - the manifest is SIGNED with the server's backup signing key when
#   <environment-dir>/backup-signing.key exists (authenticity against a holder
#   of the bucket token; see deploy/README.md, "Backups", for what it does not
#   cover). The key is handed to the container on stdin, never on argv/env;
# - streamed to a private R2 bucket; retention and deletion protection are
#   bucket rules (SC-016), not this script.
#
# The tools image must be the one of the currently deployed, verified release
# (state/current-release written by deploy.sh). Not executed against
# production by any agent. The owner enables it.

set -Eeuo pipefail
umask 077

ENV_DIR="${1:-}"
[[ -d "$ENV_DIR" && -f "$ENV_DIR/backup.env" && -f "$ENV_DIR/deploy.conf" ]] || {
  echo "usage: $0 <environment-dir with backup.env and deploy.conf>" >&2
  exit 2
}

conf_value() { sed -n "s/^$1=//p" "$2" | tail -n 1; }

mkdir -p "$ENV_DIR/logs" "$ENV_DIR/state"
LOG_FILE="$ENV_DIR/logs/backup.log"
ENVIRONMENT="$(conf_value DEPLOY_ENVIRONMENT "$ENV_DIR/deploy.conf")"
log() { echo "$(date -u +%FT%TZ) $*" >>"$LOG_FILE"; }
alert() {
  local hook
  hook="$(conf_value ALERT_COMMAND "$ENV_DIR/deploy.conf")"
  [[ -n "$hook" ]] && printf 'sazejchytre %s nightly backup FAILED: %s\n' "$ENVIRONMENT" "$1" | bash -c "$hook" || true
}

if [[ -f "$LOG_FILE" ]] && (($(stat -c %s "$LOG_FILE") > 5242880)); then
  [[ -f "$LOG_FILE.1" ]] && mv -f "$LOG_FILE.1" "$LOG_FILE.2"
  mv -f "$LOG_FILE" "$LOG_FILE.1"
fi

mode="$(stat -c '%a' "$ENV_DIR/backup.env")"
[[ "$mode" == 600 || "$mode" == 400 ]] || { log "FAILED: backup.env must be mode 600 (is $mode)"; exit 1; }

# The test remote can never be reached from here: neither the env file nor
# this script's own (inherited) environment may carry rclone configuration or
# test switches. docker run only passes --env-file and the explicit -e below,
# and both are checked. backup.env is the WRITER file: the reader pair lives
# in backup-reader.env (deploy.sh, restore drills), never here.
if grep -Eq '^[[:space:]]*(export[[:space:]]+)?(RCLONE_|SC_BACKUP_TEST_)' "$ENV_DIR/backup.env"; then
  log "FAILED: backup.env must not contain RCLONE_* or SC_BACKUP_TEST_* settings"
  exit 1
fi
if grep -Eq '^[[:space:]]*(export[[:space:]]+)?R2_BACKUP_READ_' "$ENV_DIR/backup.env"; then
  log "FAILED: backup.env must not hold the reader credentials (they belong in backup-reader.env)"
  exit 1
fi
for v in $(compgen -e); do
  case "$v" in
    RCLONE_* | SC_BACKUP_TEST_*)
      log "FAILED: $v is set in the host environment; refusing to run a backup with test or rclone settings"
      exit 1
      ;;
  esac
done

# Host isolation (as deploy.sh): this environment's own Unix user and its own
# rootless Docker daemon, never the rootful `docker` group.
uid="$(id -u)"
deploy_user="$(conf_value DEPLOY_USER "$ENV_DIR/deploy.conf")"
fail_iso() { log "FAILED: host isolation: $1"; alert "host isolation"; exit 1; }
((uid != 0)) || fail_iso "refusing to run as root"
[[ -n "$deploy_user" && "$(id -un)" == "$deploy_user" ]] || fail_iso "this environment belongs to '${deploy_user:-<unset>}'"
[[ " $(id -nG) " != *" docker "* ]] || fail_iso "user is in the rootful docker group"
[[ "${DOCKER_HOST:-}" == "unix:///run/user/${uid}/docker.sock" ]] || fail_iso "DOCKER_HOST is not this user's rootless socket"
[[ " $(docker info --format '{{range .SecurityOptions}}{{.}} {{end}}' 2>/dev/null) " == *" name=rootless "* ]] || fail_iso "the Docker daemon is not rootless"

# Shared hold on the environment lock: never during a deploy or a recovery
# stop. MAINTENANCE checked after the lock (D-025: during a recovery nothing
# reads or writes on the application's behalf, and an archive of a database
# being restored would look like an ordinary nightly backup).
exec 7>"$ENV_DIR/state/ops.lock"
flock -s -n 7 || { log "skipped: deploy or recovery in progress"; exit 0; }
if [[ -e "$ENV_DIR/MAINTENANCE" ]]; then
  log "skipped: MAINTENANCE flag present"
  exit 0
fi
exec 6>"$ENV_DIR/state/backup.lock"
flock -n 6 || { log "skipped: backup already running"; exit 0; }

IMAGE="$(conf_value BACKUP_IMAGE "$ENV_DIR/backup.env")"
RELEASED_TOOLS="$(conf_value tools "$ENV_DIR/state/current-release" 2>/dev/null || true)"
if [[ -z "$RELEASED_TOOLS" || "$IMAGE" != "$RELEASED_TOOLS" ]]; then
  log "FAILED: BACKUP_IMAGE is not the tools image of the deployed release (${RELEASED_TOOLS:-no verified release recorded})"
  alert "backup image not verified"
  exit 1
fi

SIGNING_KEY="$ENV_DIR/backup-signing.key"
sign_args=()
if [[ -f "$SIGNING_KEY" ]]; then
  kmode="$(stat -c '%a' "$SIGNING_KEY")"
  [[ "$kmode" == 600 || "$kmode" == 400 ]] || { log "FAILED: backup-signing.key must be mode 600"; exit 1; }
  sign_args=(-i -e BACKUP_SIGNING_KEY_STDIN=1)
else
  log "WARNING: no backup-signing.key: the manifest will be UNSIGNED and restore-verify.sh will refuse it"
fi

started=$SECONDS
set +e
if [[ -f "$SIGNING_KEY" ]]; then
  docker run --rm --pull=never "${sign_args[@]}" \
    --name "sazejchytre-${ENVIRONMENT}-backup" \
    --env-file "$ENV_DIR/backup.env" -e BACKUP_PREFIX="$ENVIRONMENT" \
    --memory 384m --memory-swap 384m --cpus 0.5 --pids-limit 64 \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m \
    --cap-drop ALL --security-opt no-new-privileges:true --log-driver none \
    "$IMAGE" backup <"$SIGNING_KEY" >>"$LOG_FILE" 2>&1
else
  docker run --rm --pull=never \
    --name "sazejchytre-${ENVIRONMENT}-backup" \
    --env-file "$ENV_DIR/backup.env" -e BACKUP_PREFIX="$ENVIRONMENT" \
    --memory 384m --memory-swap 384m --cpus 0.5 --pids-limit 64 \
    --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m \
    --cap-drop ALL --security-opt no-new-privileges:true --log-driver none \
    "$IMAGE" backup >>"$LOG_FILE" 2>&1
fi
status=$?
set -e

if [[ $status -eq 0 ]]; then
  date -u +%FT%TZ >"$ENV_DIR/state/backup-last-ok"
  log "backup ok in $((SECONDS - started)) s"
  exit 0
fi
log "BACKUP FAILED (exit $status) after $((SECONDS - started)) s"
alert "exit $status"
exit 1
