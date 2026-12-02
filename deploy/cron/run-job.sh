#!/bin/bash -p
# sazejchytre.cz — run ONE application job for ONE environment.
#
#   run-job.sh <environment-dir> <job>
#   e.g. run-job.sh /srv/sazejchytre/production sweep-lockouts
#
# Replaces the two Vercel Cron entries in vercel.json. Called by the host's
# cron (VPS Centrum cron or the deploy user's crontab), see crontab.example.
#
# APPLICATION JOBS ONLY. These are ordinary HTTP routes of the application,
# authorised by the bearer CRON_SECRET:
#
#   sweep-lockouts           /api/cron/sweep-lockouts           17 3 * * *
#   retry-document-delivery  /api/cron/retry-document-delivery  23 * * * *
#
# The D-025 publication observer is NOT one of them and must never be: it is
# a pg_cron job inside Neon, scheduled under the observer role, independent of
# this server, of the application and of its credentials. Nothing here
# schedules, imitates or replaces it. See deploy/README.md, "Scheduled jobs".
#
# Duplicate execution is prevented three ways:
#   1. flock: a run of the same job for the same environment that is still
#      going makes the next one exit without calling the route;
#   2. the job calls the environment's own loopback port, so a staging entry
#      can never reach production;
#   3. vercel.json and this scheduler are never active for the same
#      environment at once (deploy/README.md, "Cutover from Vercel Cron").
#
# The secret is read from app.env and handed to curl on stdin, so it never
# appears in a process list, a crontab or a log.

set -Eeuo pipefail
umask 077
# Programs come from the system directories, whatever the caller's PATH says.
PATH="/usr/sbin:/usr/bin:/sbin:/bin"
export PATH

ENV_DIR="${1:-}"
JOB="${2:-}"

case "$JOB" in
  sweep-lockouts) ROUTE=/api/cron/sweep-lockouts ;;
  retry-document-delivery) ROUTE=/api/cron/retry-document-delivery ;;
  *)
    echo "usage: $0 <environment-dir> <sweep-lockouts|retry-document-delivery>" >&2
    exit 2
    ;;
esac

[[ -d "$ENV_DIR" && -f "$ENV_DIR/deploy.conf" && -f "$ENV_DIR/app.env" ]] || {
  echo "not an environment directory: $ENV_DIR" >&2
  exit 2
}

conf_value() {
  local value
  value="$(sed -n "s/^$1=//p" "$2" | tail -n 1)"
  printf '%s' "${value%$'\r'}"
}

ENVIRONMENT="$(conf_value DEPLOY_ENVIRONMENT "$ENV_DIR/deploy.conf")"
PORT="$(conf_value APP_PORT "$ENV_DIR/deploy.conf")"
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || { echo "run-job: APP_PORT in deploy.conf must be a number" >&2; exit 1; }
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] || { echo "run-job: APP_PORT in deploy.conf must be a number" >&2; exit 1; }
LOG_DIR="$ENV_DIR/logs"
LOG_FILE="$LOG_DIR/jobs.log"
LOCK_FILE="$ENV_DIR/state/job-$JOB.lock"
mkdir -p "$LOG_DIR" "$ENV_DIR/state"

log() {
  printf '%s [%s] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ENVIRONMENT" "$JOB" "$*" >>"$LOG_FILE"
}

# Optional alert hook: ALERT_COMMAND in deploy.conf receives one line on
# stdin. Free options: a mail command, an ntfy/Healthchecks-style curl.
alert() {
  local hook
  hook="$(conf_value ALERT_COMMAND "$ENV_DIR/deploy.conf")"
  [[ -n "$hook" ]] || return 0
  printf 'sazejchytre %s job %s FAILED: %s\n' "$ENVIRONMENT" "$JOB" "$1" | bash -c "$hook" || true
}

# Log rotation: at most ~5 MB per file, three generations.
if [[ -f "$LOG_FILE" ]] && (($(stat -c %s "$LOG_FILE") > 5242880)); then
  [[ -f "$LOG_FILE.2" ]] && mv -f "$LOG_FILE.2" "$LOG_FILE.3"
  [[ -f "$LOG_FILE.1" ]] && mv -f "$LOG_FILE.1" "$LOG_FILE.2"
  mv -f "$LOG_FILE" "$LOG_FILE.1"
fi

# Coordination with deploy.sh: a SHARED hold on the environment lock. A
# deploy, rollback or recovery stop holds it exclusively, so a job never runs
# against a release that is being switched or a database that is being
# restored; it skips, and the missing-run monitor (deploy/monitor) notices
# repeated skips.
exec 7>"$ENV_DIR/state/ops.lock"
if ! flock -s -n 7; then
  log "skipped: deploy or recovery in progress"
  exit 0
fi

# Recovery in progress (deploy.sh stop --recovery): checked AFTER the lock,
# so a stop that lands while this job waits is always seen.
if [[ -e "$ENV_DIR/MAINTENANCE" ]]; then
  log "skipped: MAINTENANCE flag present"
  exit 0
fi

exec 8>"$LOCK_FILE"
if ! flock -n 8; then
  log "skipped: previous run still in progress"
  exit 0
fi

SECRET="$(conf_value CRON_SECRET "$ENV_DIR/app.env")"
[[ ${#SECRET} -ge 32 ]] || {
  log "FAILED: CRON_SECRET missing or shorter than 32 characters"
  alert "CRON_SECRET missing"
  exit 1
}
# The value goes into a quoted curl config line: no quote, backslash or
# whitespace, which a generated token (openssl rand -base64 48) never has.
[[ "$SECRET" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || {
  log "FAILED: CRON_SECRET has characters outside [A-Za-z0-9._~+/=-]"
  alert "CRON_SECRET format"
  exit 1
}

BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

# --config - : the header comes from stdin, not from argv. -q (first): no
# ~/.curlrc; --noproxy: the bearer never goes through a proxy.
set +e
CODE="$(
  printf 'header = "Authorization: Bearer %s"\n' "$SECRET" |
    curl -q --noproxy '*' --config - --silent --show-error \
      --max-time 300 --connect-timeout 10 \
      --output "$BODY_FILE" --write-out '%{http_code}' \
      "http://127.0.0.1:${PORT}${ROUTE}"
)"
STATUS=$?
set -e
unset SECRET

# The routes answer a small JSON summary with no secrets; keep it short.
SUMMARY="$(head -c 400 "$BODY_FILE" | tr -d '\n')"

if [[ $STATUS -ne 0 || "$CODE" != 200 ]]; then
  log "FAILED: http=${CODE:-none} curl=$STATUS body=$SUMMARY"
  alert "http=${CODE:-none} curl=$STATUS"
  exit 1
fi

log "ok: $SUMMARY"
date -u +%Y-%m-%dT%H:%M:%SZ >"$ENV_DIR/state/job-$JOB-last-ok"
