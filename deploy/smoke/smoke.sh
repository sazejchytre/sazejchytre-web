#!/usr/bin/env bash
# Local container smoke test and capacity measurement (SC-009).
#
#   bash deploy/smoke/smoke.sh [app-image] [migrator-image]
#
# Disposable: a tmpfs PostgreSQL, placeholder configuration (smoke.env), no
# real service. Removes everything it started when it finishes.
#
# Checks: migrations run from the migrator image; /healthz, /, /historie and
# the /admin login page answer; a cron route refuses a missing bearer and
# accepts the right one. Measures idle memory and the behaviour at a low
# memory limit.
#
# ERROR-PATH LOAD ONLY. In a production build `/` and `/historie` answer 500
# until the operator identity is filled in (SC-015), so the load figures this
# script prints measure the data queries plus the error page, NOT a successful
# render. They are not application capacity. For the HTTP 200 path use
# deploy/smoke/synthetic-smoke.sh.

set -Eeuo pipefail
cd "$(dirname "$0")"
export SMOKE_APP_IMAGE="${1:-sazejchytre-web:smoke}"
export SMOKE_MIGRATOR_IMAGE="${2:-sazejchytre-web:smoke-migrator}"
BASE=http://127.0.0.1:3999
COMPOSE=(docker compose -f compose.smoke.yml)

cleanup() {
  docker rm -f sazejchytre-smoke-candidate >/dev/null 2>&1 || true
  "${COMPOSE[@]}" --profile migrate down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

mem() { docker stats --no-stream --format '{{.MemUsage}}' "$("${COMPOSE[@]}" ps -q app)"; }
# cgroup v2 high-water mark of the container (includes page cache).
peak() { MSYS_NO_PATHCONV=1 docker exec "$("${COMPOSE[@]}" ps -q app)" cat /sys/fs/cgroup/memory.peak 2>/dev/null | awk '{printf "%.0f MiB", $1/1048576}'; }
# Highest `docker stats` value (excludes reclaimable cache) sampled during a load run.
sample_max() {
  local id max=0 v; id="$("${COMPOSE[@]}" ps -q app)"
  while [[ -e "$1" ]]; do
    v="$(docker stats --no-stream --format '{{.MemUsage}}' "$id" 2>/dev/null | awk '{print $1}')"
    case "$v" in *GiB) v="$(awk -v x="${v%GiB}" 'BEGIN{printf "%d", x*1024}')" ;; *MiB) v="${v%MiB}"; v="${v%.*}" ;; *) v=0 ;; esac
    ((v > max)) && max=$v
  done
  echo "$max" >"$1.max"
}
load_measured() {
  local flag; flag="$(mktemp)"
  sample_max "$flag" & local sampler=$!
  node load.mjs "$@"
  rm -f "$flag"; wait "$sampler" 2>/dev/null
  echo "  max sampled usage during load: $(cat "$flag.max" 2>/dev/null || echo '?') MiB"; rm -f "$flag.max"
}
wait_healthy() {
  local id; id="$("${COMPOSE[@]}" ps -q app)"
  for _ in $(seq 1 90); do
    [[ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" == healthy ]] && return 0
    sleep 2
  done
  docker logs --tail 60 "$id"; return 1
}
check() {
  local path="$1" want="$2" code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$BASE$path")"
  if [[ "$code" == "$want" ]]; then echo "ok    $path -> $code"; else echo "FAIL  $path -> $code (want $want)"; FAILED=1; fi
}
# A public page. 200 is a pass. 500 is accepted ONLY when the application
# logged its deliberate operator-identity refusal: in a production build the
# footer refuses to render while src/lib/legal/operator.ts holds placeholders
# (SC-015). Any other 500 fails.
check_page() {
  local path="$1" code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$BASE$path")"
  if [[ "$code" == 200 ]]; then
    echo "ok    $path -> 200"
  elif [[ "$code" == 500 ]] && "${COMPOSE[@]}" logs app 2>&1 | grep -q 'Operator identity is not configured'; then
    echo "KNOWN $path -> 500: operator identity not configured (SC-015), application refuses by design"
    KNOWN=1
  else
    echo "FAIL  $path -> $code"; FAILED=1
  fi
}
FAILED=0
KNOWN=0

echo "== database and migrations"
"${COMPOSE[@]}" up -d --wait smoke-db
time "${COMPOSE[@]}" --profile migrate run --rm -T migrate

echo "== application"
started=$SECONDS
"${COMPOSE[@]}" up -d app
wait_healthy
echo "healthy after $((SECONDS - started)) s"

check /healthz 200
check_page /
check_page /historie
check /admin/login 200
check /robots.txt 200
check /sitemap.xml 200
check /api/cron/sweep-lockouts 404   # no bearer: the route hides itself
code="$(printf 'header = "Authorization: Bearer %s"\n' "$(sed -n 's/^CRON_SECRET=//p' smoke.env)" |
  curl -s -o /dev/null -w '%{http_code}' --config - "$BASE/api/cron/sweep-lockouts")"
[[ "$code" == 200 ]] && echo "ok    cron with bearer -> 200" || { echo "FAIL  cron with bearer -> $code"; FAILED=1; }

# Force the hourly ISR revalidation of /sitemap.xml now: on the read-only
# root filesystem it must write into the route-cache tmpfs without an error.
preview_id="$(MSYS_NO_PATHCONV=1 docker exec "$("${COMPOSE[@]}" ps -q app)" node -e "process.stdout.write(require('/app/.next/prerender-manifest.json').preview.previewModeId)")"
curl -s -o /dev/null -H "x-prerender-revalidate: $preview_id" "$BASE/sitemap.xml"
sleep 2
if "${COMPOSE[@]}" logs app 2>&1 | grep -q -E 'Failed to update prerender cache|EROFS'; then
  echo "FAIL  ISR revalidation could not write its cache"; FAILED=1
else
  echo "ok    ISR revalidation of /sitemap.xml wrote its cache"
fi

echo "== memory (ERROR-PATH load test: / and /historie answer 500 until SC-015; not capacity)"
sleep 20
echo "idle after warm-up requests: $(mem)"
load_measured "$BASE/historie" "${SMOKE_REQUESTS:-300}" "${SMOKE_CONCURRENCY:-10}"
echo "after /historie load: $(mem); cgroup peak $(peak)"
load_measured "$BASE/" 200 10
echo "after / load: $(mem); cgroup peak $(peak)"
"${COMPOSE[@]}" logs app 2>&1 | grep -i -E 'EROFS|read-only file system|ENOSPC|heap out of memory' | head -n 5 || true

echo "== deploy overlap (old + new container together, as deploy.sh preflight does)"
MSYS_NO_PATHCONV=1 docker run -d --name sazejchytre-smoke-candidate --network sazejchytre-smoke_default \
  --env-file smoke.env -e NODE_OPTIONS=--max-old-space-size=448 \
  --memory 768m --memory-swap 768m --read-only --tmpfs /tmp:rw,size=64m \
  --tmpfs /app/.next/cache:rw,size=32m,uid=1000,gid=1000 --cap-drop ALL \
  --tmpfs /app/.next/server/route-cache:rw,size=8m,uid=1000,gid=1000 \
  --security-opt no-new-privileges:true --init --health-interval 2s "$SMOKE_APP_IMAGE" >/dev/null
for _ in $(seq 1 60); do
  [[ "$(docker inspect -f '{{.State.Health.Status}}' sazejchytre-smoke-candidate)" == healthy ]] && break
  sleep 2
done
echo "candidate: $(docker inspect -f '{{.State.Health.Status}}' sazejchytre-smoke-candidate)"
sleep 10
docker stats --no-stream --format '  {{.Name}} {{.MemUsage}}' "$("${COMPOSE[@]}" ps -q app)" sazejchytre-smoke-candidate
docker rm -f sazejchytre-smoke-candidate >/dev/null

echo "== graceful stop"
stop_started=$SECONDS
"${COMPOSE[@]}" stop app >/dev/null 2>&1
echo "app stopped after SIGTERM in $((SECONDS - stop_started)) s (grace period 30 s); exit code $(docker inspect -f '{{.State.ExitCode}}' "$("${COMPOSE[@]}" ps -aq app)")"
"${COMPOSE[@]}" start app >/dev/null 2>&1
wait_healthy

echo "== behaviour at a low memory limit (${SMOKE_LOW_LIMIT:-192m})"
SMOKE_MEM_LIMIT="${SMOKE_LOW_LIMIT:-192m}" SMOKE_HEAP_MB="${SMOKE_LOW_HEAP:-128}" "${COMPOSE[@]}" up -d --force-recreate app
sleep 30
load_measured "$BASE/historie" 300 20 || true
id="$("${COMPOSE[@]}" ps -q app)"
docker inspect -f 'oom_killed={{.State.OOMKilled}} restarts={{.RestartCount}} status={{.State.Status}} health={{.State.Health.Status}}' "$id"
echo "usage: $(mem 2>/dev/null || echo n/a)"

echo "result: failed=$FAILED known_operator_refusal=$KNOWN"
exit $FAILED
