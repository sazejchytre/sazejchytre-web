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
cleanup() { touch "$E/end"; docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" | xargs -r docker rm -f >/dev/null 2>&1; compose down --timeout 1 >/dev/null 2>&1; rm -rf "$E"; }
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

# The race for real: clients keep starting the application with a valid token,
# without a pause, until the test ends them. Meanwhile the gate closes and
# deploy.sh's own stop_app_now runs.
set_token tok3; up tok3 >/dev/null; alive "race control: the application runs before the race"
COMPOSE_PROJECT_NAME="$PROJECT"
run_one() { # like the application container, without the port
  docker run -d --label "com.docker.compose.project=$PROJECT" --label com.docker.compose.service=app -e SC_START_TOKEN=tok3 \
    --mount "type=bind,source=$E/state/gate,target=/run/sc-gate,readonly" --mount "type=bind,source=$E/start-gate.sh,target=/run/sc-start-gate.sh,readonly" \
    --memory 96m --init --entrypoint /bin/sh "$APP_IMAGE" /run/sc-start-gate.sh node -e 'setInterval(() => {}, 1000)' >/dev/null 2>&1
}
for c in 1 2; do ( while [[ ! -e "$E/end" ]]; do run_one; date +%s%N >>"$E/client-$c"; done ) & done
for _ in $(seq 1 100); do (($(cat "$E"/client-[12] 2>/dev/null | wc -l) >= 6)) && break; sleep 0.1; done
d() { docker "$@"; }
log() { :; }
DIR="$E"
for f in app_containers save_container_log stop_app_now; do eval "$(sed -n "/^$f() {\$/,/^}\$/p" "$REPO/deploy/deploy.sh")"; done
# A container that exists and has not been started, created with a valid token.
created="$(docker create --label "com.docker.compose.project=$PROJECT" --label com.docker.compose.service=app -e SC_START_TOKEN=tok3 \
  --mount "type=bind,source=$E/state/gate,target=/run/sc-gate,readonly" --mount "type=bind,source=$E/start-gate.sh,target=/run/sc-start-gate.sh,readonly" \
  --memory 96m --init --entrypoint /bin/sh "$APP_IMAGE" /run/sc-start-gate.sh node -e 'setInterval(() => {}, 1000)')"
app_alive && ok "race control: the clients' applications run while the gate is open" || ko "race control: nothing ran"
closed_at="$(date +%s%N)"; rm "$E/state/gate/open"
stop_app_now; echo "note: stop_app_now returned $? (1 = could not confirm while clients keep creating containers; the gate still refuses them)"
set_token tok3; docker start "$created" >/dev/null 2>&1 && ko "a container that existed at the stop can still be started" || ok "a container that existed at the stop is gone, even with the old token back"
rm "$E/state/gate/open"
ls "$E"/logs/stopped-*.log >/dev/null 2>&1 && ok "the stopped application's log is kept" || ko "no log kept"
app_alive && ko "race: an application process runs after the stop, clients still active" || ok "race: no application process after the stop, clients still active"
sleep 3; touch "$E/end"; wait; sleep 2
after="$(cat "$E"/client-[12] | awk -v t="$closed_at" '$1 > t' | wc -l)"
refused=0
for id in $(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=app); do
  docker logs "$id" 2>&1 | grep -q 'sc-start-gate: CLOSED' && refused=$((refused + 1))
done
((after >= 5 && refused >= 5)) && ok "race control: $after starts after the gate closed, $refused containers refused by the gate" || ko "race control: only $after starts, $refused refused"
app_alive && ko "race: an application process runs after the clients ended" || ok "race: no application process after the clients ended"
stop_app_now && ok "race: afterwards the stop confirms that nothing runs" || ko "race: stop not confirmed" "$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" | head -n 8)"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
