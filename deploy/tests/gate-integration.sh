#!/usr/bin/env bash
# The start gate on REAL containers: the real compose.yml, start-gate.sh and
# images, a real Docker daemon. The application itself is replaced by an idle
# node process (no database, no secrets).
#
#   bash deploy/tests/gate-integration.sh <runner image> <migrator image>
set -uo pipefail
APP_IMAGE="${1:?runner image}" MIGRATOR_IMAGE="${2:?migrator image}"
export APP_IMAGE MIGRATOR_IMAGE
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
E="$(mktemp -d)"; chmod 700 "$E"
PASS=0 FAIL=0
PROJECT="sc-gate-$$"
ok() { PASS=$((PASS + 1)); echo "PASS  $1"; }
ko() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; [[ -n "${2:-}" ]] && printf '%s\n' "$2" | tail -n 12 | sed 's/^/      /'; }
cp "$REPO/deploy/compose.yml" "$REPO/deploy/start-gate.sh" "$E/"; chmod 600 "$E/compose.yml"; chmod 755 "$E/start-gate.sh"
sed "s/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=$PROJECT/; s/^APP_PORT=.*/APP_PORT=18099/" "$REPO/deploy/environments/staging.conf" >"$E/deploy.conf"
printf 'EXAMPLE=1\n' >"$E/app.env"; chmod 600 "$E/app.env"
cat >"$E/override.yml" <<'YML'
services:
  app:
    command: ['node', '-e', 'setInterval(() => {}, 1000)']
    healthcheck: { disable: true }
YML
compose() { docker compose --project-directory "$E" -f "$E/compose.yml" -f "$E/override.yml" --env-file "$E/deploy.conf" "$@"; }
cleanup() { compose down --timeout 1 >/dev/null 2>&1; rm -rf "$E"; }
trap cleanup EXIT
up() { SC_START_TOKEN="$1" compose up -d --no-deps app 2>&1; }
cid() { docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=app | head -n 1; }
app_alive() { # is the application's own process running in any app container?
  local id
  for id in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=app); do
    docker top "$id" -eo pid,args 2>/dev/null | grep -q 'setInterval' && return 0
  done
  return 1
}
closed_log() { docker logs "$(cid)" 2>&1 | grep -q 'sc-start-gate: CLOSED'; }
alive() { sleep 2; if app_alive; then ok "$1"; else ko "$1" "$(docker logs "$(cid)" 2>&1; docker ps -a | head -n 5)"; fi; }
dead() { sleep 3; if app_alive; then ko "$1"; elif closed_log; then ok "$1"; else ko "$1 (not refused by the gate)" "$(docker logs "$(cid)" 2>&1)"; fi; }

out="$(up tok1)"; rc=$?
[[ $rc -ne 0 && ! -e "$E/state/gate" ]] && ok "missing gate directory: the start fails, Docker does not create it" || ko "missing gate directory" "$out"
compose down --timeout 1 >/dev/null 2>&1
mkdir -p "$E/state/gate"; chmod 700 "$E/state"; chmod 755 "$E/state/gate"
set_token() { printf '%s' "$1" >"$E/state/gate/.n"; chmod 644 "$E/state/gate/.n"; mv -f "$E/state/gate/.n" "$E/state/gate/open"; }

set_token tok1
up tok1 >/dev/null; alive "right token: the application runs (uid 1000, read-only root, mode-700 parent directory)"
rm "$E/state/gate/open"
app_alive && ok "closing the gate alone does not stop a running application (stop does)" || ko "gate close stopped the app"
docker restart -t 1 "$(cid)" >/dev/null 2>&1; dead "daemon-side restart while closed: refused"
docker stop -t 1 "$(cid)" >/dev/null; docker start "$(cid)" >/dev/null 2>&1; dead "docker start by hand while closed: refused"
compose down --timeout 1 >/dev/null 2>&1
up tok1 >/dev/null; dead "compose up while closed: refused"
set_token tok2
docker stop -t 1 "$(cid)" >/dev/null; docker start "$(cid)" >/dev/null 2>&1; dead "a container of an earlier authorisation, after the gate reopened: refused"
compose down --timeout 1 >/dev/null 2>&1; up tok1 >/dev/null; dead "compose up with the earlier token: refused"
compose down --timeout 1 >/dev/null 2>&1; compose up -d --no-deps app >/dev/null 2>&1; dead "compose up by hand (no token): refused"
compose down --timeout 1 >/dev/null 2>&1; up tok2 >/dev/null; alive "new token: the application runs"

out="$(SC_START_TOKEN=tok2 compose --profile migrate run --rm -T migrate node -e 'console.log("migrator-ran")' 2>&1)"
grep -q '^migrator-ran' <<<"$out" && ok "migration container runs with the token" || ko "migrate open" "$out"
rm "$E/state/gate/open"
out="$(SC_START_TOKEN=tok2 compose --profile migrate run --rm -T migrate node -e 'console.log("migrator-ran")' 2>&1)"; rc=$?
[[ $rc == 75 ]] && ! grep -q '^migrator-ran' <<<"$out" && ok "migration container refused while closed (exit 75)" || ko "migrate closed ($rc)" "$out"

# The race for real: clients keep recreating the application with a valid token
# while the gate closes and deploy.sh's own stop_app_now runs.
set_token tok3; up tok3 >/dev/null; alive "race control: the application runs before the race"
for c in 1 2 3; do ( for _ in $(seq 1 12); do SC_START_TOKEN=tok3 compose up -d --no-deps --force-recreate app >/dev/null 2>&1; done; touch "$E/client-$c-done" ) & done
sleep 3
first="$(cid)"
rm "$E/state/gate/open"
COMPOSE_PROJECT_NAME="$PROJECT"
d() { docker "$@"; }
log() { :; }
eval "$(sed -n '/^stop_app_now() {$/,/^}$/p' "$REPO/deploy/deploy.sh")"
stop_app_now; echo "note: stop_app_now returned $? while three clients kept recreating"
[[ ! -e "$E/client-1-done" || ! -e "$E/client-2-done" || ! -e "$E/client-3-done" ]] && ok "race control: clients were still recreating when the stop finished" || ko "race control: the clients had already finished"
app_alive && ko "race: the application runs after the stop, clients still active" || ok "race: no application process after the stop, clients still active"
wait
sleep 3
[[ -n "$(cid)" && "$(cid)" != "$first" ]] && closed_log && ok "race control: the clients created containers after the gate closed, and the gate refused them" || ko "race control: no refused container" "$(docker logs "$(cid)" 2>&1 | tail -n 3)"
app_alive && ko "race: the application runs after the clients finished" || ok "race: no application process after the clients finished"
stop_app_now && ok "race: afterwards the stop confirms that nothing runs" || ko "race: stop not confirmed" "$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT")"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
