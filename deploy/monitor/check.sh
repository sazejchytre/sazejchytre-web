#!/bin/bash -p
# sazejchytre.cz — read-only health and dead-man check for one environment.
#
#   check.sh <environment-dir>          (cron, every 10 minutes)
#
# Alerts (ALERT_COMMAND in deploy.conf, one line on stdin) and exits non-zero
# when any of these holds:
#   - the app container is not healthy (unless MAINTENANCE is set on purpose),
#     or MAINTENANCE is set and an app container runs all the same;
#   - an unfinished deploy/rollback (state/pending) is older than 30 minutes;
#   - a scheduled job has not succeeded within its window (a job that keeps
#     skipping, never runs, or fails is caught here, not only when it fails
#     loudly): sweep-lockouts 26 h, retry-document-delivery 2 h;
#   - no successful backup within 26 h (when backup.env exists);
#   - disk above 85 % or MemAvailable below 10 %.
# It changes nothing.

set -uo pipefail
# Programs come from the system directories, whatever the caller's PATH says.
PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export PATH
ENV_DIR="${1:-}"
[[ -d "$ENV_DIR" && -f "$ENV_DIR/deploy.conf" ]] || { echo "usage: $0 <environment-dir>" >&2; exit 2; }
conf() { sed -n "s/^$1=//p" "$ENV_DIR/deploy.conf" | tail -n 1; }
ENVIRONMENT="$(conf DEPLOY_ENVIRONMENT)"
PROJECT="$(conf COMPOSE_PROJECT_NAME)"
problems=()
now="$(date -u +%s)"

age_s() { [[ -s "$1" ]] && echo $((now - $(date -u -d "$(head -n 1 "$1")" +%s))) || echo 999999999; }

if [[ -e "$ENV_DIR/MAINTENANCE" ]]; then
  echo "MAINTENANCE set: application and jobs intentionally stopped"
  id="$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=app | head -n 1)"
  [[ -z "$id" ]] || problems+=("MAINTENANCE is set but an app container is running: run 'deploy.sh stop --recovery' again")
else
  id="$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=app | head -n 1)"
  health="$([[ -n "$id" ]] && docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null || echo missing)"
  [[ "$health" == healthy ]] || problems+=("app container $health")
  (($(age_s "$ENV_DIR/state/job-sweep-lockouts-last-ok") <= 26 * 3600)) || problems+=("sweep-lockouts: no success within 26 h")
  (($(age_s "$ENV_DIR/state/job-retry-document-delivery-last-ok") <= 2 * 3600)) || problems+=("retry-document-delivery: no success within 2 h")
  if [[ -f "$ENV_DIR/backup.env" ]]; then
    (($(age_s "$ENV_DIR/state/backup-last-ok") <= 26 * 3600)) || problems+=("backup: no success within 26 h")
  fi
fi

if [[ -e "$ENV_DIR/state/pending" ]]; then
  started="$(sed -n 's/^started=//p' "$ENV_DIR/state/pending")"
  [[ -n "$started" ]] && (((now - $(date -u -d "$started" +%s)) > 1800)) && problems+=("unfinished transition in state/pending since $started")
fi

root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)"
used="$(df -P "$root" | awk 'NR==2 {gsub("%", "", $5); print $5}')"
[[ "$used" =~ ^[0-9]+$ ]] && ((used > 85)) && problems+=("disk ${used} % used under $root")
memp="$(awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} END {printf "%d", a * 100 / t}' /proc/meminfo)"
((memp < 10)) && problems+=("MemAvailable ${memp} %")

if ((${#problems[@]})); then
  msg="sazejchytre $ENVIRONMENT: $(IFS='; '; echo "${problems[*]}")"
  echo "$msg"
  hook="$(conf ALERT_COMMAND)"
  [[ -n "$hook" ]] && printf '%s\n' "$msg" | bash -c "$hook" || true
  exit 1
fi
echo "sazejchytre $ENVIRONMENT: ok"
