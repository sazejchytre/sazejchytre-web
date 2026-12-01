#!/usr/bin/env bash
# sazejchytre.cz — nightly encrypted database backup to R2, on the VPS.
#
#   backup.sh <environment-dir>     e.g. /srv/sazejchytre/production
#
# Reads <environment-dir>/backup.env (mode 600; template in
# deploy/backup/backup.env.example) and runs the backup image once.
#
# - pg_dump from a READ-ONLY role on the DIRECT (non-pooled) Neon endpoint;
# - encrypted with age to the owner's PUBLIC key: the VPS can write backups
#   but cannot read them, so a compromised server or bucket token does not
#   expose the data. The private key never comes to this server;
# - streamed to a private R2 bucket; retention and deletion protection are
#   bucket rules (deploy/README.md, "Backups"), not this script.
#
# Not executed against production by any agent. The owner enables it.

set -Eeuo pipefail
umask 077

ENV_DIR="${1:-}"
[[ -d "$ENV_DIR" && -f "$ENV_DIR/backup.env" && -f "$ENV_DIR/deploy.conf" ]] || {
  echo "usage: $0 <environment-dir with backup.env and deploy.conf>" >&2
  exit 2
}

conf_value() {
  local value
  value="$(sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$2" | tail -n 1)"
  printf '%s' "${value%$'\r'}"
}

mode="$(stat -c '%a' "$ENV_DIR/backup.env")"
[[ "$mode" == 600 || "$mode" == 400 ]] || {
  echo "$ENV_DIR/backup.env must be mode 600 (is $mode)" >&2
  exit 1
}

ENVIRONMENT="$(conf_value DEPLOY_ENVIRONMENT "$ENV_DIR/deploy.conf")"
IMAGE="$(conf_value BACKUP_IMAGE "$ENV_DIR/backup.env")"
[[ "$IMAGE" == *@sha256:* ]] || {
  echo "BACKUP_IMAGE in backup.env must be digest-pinned (repo@sha256:...)" >&2
  exit 1
}

mkdir -p "$ENV_DIR/logs" "$ENV_DIR/state"
LOG_FILE="$ENV_DIR/logs/backup.log"

exec 7>"$ENV_DIR/state/backup.lock"
flock -n 7 || { echo "$(date -u +%FT%TZ) skipped: backup already running" >>"$LOG_FILE"; exit 0; }

started=$SECONDS
set +e
docker run --rm --pull=missing \
  --name "sazejchytre-${ENVIRONMENT}-backup" \
  --env-file "$ENV_DIR/backup.env" \
  -e BACKUP_PREFIX="$ENVIRONMENT" \
  --memory 384m --memory-swap 384m --cpus 0.5 --pids-limit 64 \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --log-driver none \
  "$IMAGE" backup >>"$LOG_FILE" 2>&1
status=$?
set -e

if [[ $status -eq 0 ]]; then
  date -u +%FT%TZ >"$ENV_DIR/state/backup-last-ok"
  echo "$(date -u +%FT%TZ) backup ok in $((SECONDS - started)) s" >>"$LOG_FILE"
  exit 0
fi

echo "$(date -u +%FT%TZ) BACKUP FAILED (exit $status) after $((SECONDS - started)) s" >>"$LOG_FILE"
hook="$(conf_value ALERT_COMMAND "$ENV_DIR/deploy.conf")"
if [[ -n "$hook" ]]; then
  printf 'sazejchytre %s nightly backup FAILED (exit %s)\n' "$ENVIRONMENT" "$status" | bash -c "$hook" || true
fi
exit 1
