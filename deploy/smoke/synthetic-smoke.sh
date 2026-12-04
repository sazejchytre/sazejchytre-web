#!/usr/bin/env bash
# Representative local smoke and load test with HTTP 200 pages (SC-009).
#
#   bash deploy/smoke/synthetic-smoke.sh
#
# WHY THIS EXISTS. A production build refuses to render the public pages
# while src/lib/legal/operator.ts holds placeholders (SC-015): `/` and
# `/historie` answer 500. deploy/smoke/smoke.sh therefore measures the
# error path only. This script measures the real render.
#
# HOW, WITHOUT TOUCHING THE OPERATOR IDENTITY OR ITS VALIDATION:
#   1. `git archive HEAD` into a temporary directory OUTSIDE the repository.
#   2. In that throwaway copy only, operator.ts gets SYNTHETIC values that
#      cannot be mistaken for, or collide with, a real operator: an IČO that
#      fails the Czech checksum (so no real company can have it), `.invalid`
#      e-mail domains and a name that says it is a synthetic test. The
#      validation code (`assertOperatorConfigured`, `operatorForDisplay`) is
#      not changed and runs as in production; it passes because every field
#      is filled. The repository's operator.ts is never modified.
#   3. That copy is built into a LOCAL image `sazejchytre-web:synthetic-local`
#      labelled environment=synthetic-local. It is never pushed; deploy.sh
#      refuses it (its label is neither staging nor production), and this
#      script removes it at the end unless KEEP_SYNTHETIC_IMAGE=1.
#   4. Data: a disposable fixture database provisioned exactly as
#      docs/DATABASE.md "Local fixture database" prescribes (sc_fixture_ name,
#      disposable marker comment, restricted application role), migrated by
#      the migrator image, then filled by the project's own `seed:tips`
#      (synthetic sports, events and tips in every state). No real data.
#
# Everything runs on a private Docker network with placeholder configuration
# (smoke.env) and is removed when the script ends.

set -Eeuo pipefail
cd "$(dirname "$0")"
REPO="$(git rev-parse --show-toplevel)"
export MSYS_NO_PATHCONV=1

ID="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
NET="sc-synth-net-$ID"
DB="sc-synth-db-$ID"
APP="sc-synth-app-$ID"
CANDIDATE="sc-synth-candidate-$ID"
FIXTURE=sc_fixture_synth_${ID}
OWNER_PW="owner_$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
APP_PW="app_$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"
PG_IMAGE=postgres:17-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9
APP_IMAGE=sazejchytre-web:synthetic-local
MIGRATOR_IMAGE=sazejchytre-web:synthetic-migrator
PORT=3999
BASE="http://127.0.0.1:$PORT"
CTX="$(mktemp -d)"
# Native path for the Docker CLI (Git Bash on Windows maps /tmp elsewhere).
CTX_NATIVE="$(cd "$CTX" && (pwd -W 2>/dev/null || pwd))"
FAILED=0

cleanup() {
  docker rm -f "$APP" "$CANDIDATE" "$DB" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$CTX"
  if [[ "${KEEP_SYNTHETIC_IMAGE:-0}" != 1 ]]; then
    docker image rm "$APP_IMAGE" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
ok() { printf 'ok    %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; FAILED=1; }

# ---------------------------------------------------------------------------
step "throwaway build context with a synthetic operator (outside the repository)"
git -C "$REPO" archive HEAD | tar -x -C "$CTX"
OP="$CTX/src/lib/legal/operator.ts"
sed -i \
  -e "s|name: \`\${TODO_PREFIX} registered business name\`,|name: 'SYNTETICKÝ TEST – neexistující provozovatel',|" \
  -e "s|street: \`\${TODO_PREFIX} street and number\`,|street: 'Syntetická 0',|" \
  -e "s|city: \`\${TODO_PREFIX} city\`,|city: 'Nikde (lokální test)',|" \
  -e "s|postalCode: \`\${TODO_PREFIX} postal code\`,|postalCode: '000 00',|" \
  -e "s|ico: \`\${TODO_PREFIX} 8-digit IČO\`,|ico: '00000000',|" \
  -e "s|registryNote: \`\${TODO_PREFIX} register entry / issuing trade licence office\`,|registryNote: 'Syntetická konfigurace pro lokální měření, žádný zápis v rejstříku',|" \
  -e "s|email: \`\${TODO_PREFIX} info@sazejchytre.cz\`,|email: 'operator@synthetic.invalid',|" \
  -e "s|supportEmail: \`\${TODO_PREFIX} podpora@sazejchytre.cz\`,|supportEmail: 'support@synthetic.invalid',|" \
  -e "s|^export const OPERATOR_DETAILS_CONFIRMED = false$|export const OPERATOR_DETAILS_CONFIRMED = true|" \
  "$OP"
# Refuse to continue if the substitution did not apply in full (e.g. the
# module changed shape): the build would then measure the error path again.
if sed -n '/^export const OPERATOR: OperatorIdentity/,/^})/p' "$OP" | grep -q 'TODO_PREFIX' ||
  ! grep -q '^export const OPERATOR_DETAILS_CONFIRMED = true$' "$OP"; then
  echo "synthetic operator substitution did not apply; operator.ts changed shape" >&2
  exit 1
fi
# 00000000 fails the IČO checksum (weights 8..2, remainder 0 requires check
# digit 1), so it cannot identify any real business.
ok "synthetic operator only in $CTX (repository operator.ts untouched: $(git -C "$REPO" diff --quiet -- src/lib/legal/operator.ts && echo yes || echo NO))"

step "build the local synthetic image (never pushed) and the migrator"
docker build -q --target runner -t "$APP_IMAGE" \
  --build-arg NEXT_PUBLIC_SERVER_URL=http://localhost:$PORT \
  --build-arg NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_smoke_only_not_a_real_key_0000000 \
  --build-arg GIT_SHA="$(git -C "$REPO" rev-parse HEAD)" \
  --build-arg BUILD_ENVIRONMENT=synthetic-local \
  --build-arg BUILD_HEAP_MB="${BUILD_HEAP_MB:-2048}" \
  "$CTX_NATIVE" >/dev/null
docker build -q --target migrator -t "$MIGRATOR_IMAGE" "$REPO" >/dev/null
label="$(docker image inspect --format '{{index .Config.Labels "cz.sazejchytre.environment"}}' "$APP_IMAGE")"
[[ "$label" == synthetic-local ]] && ok "image labelled environment=$label" || { bad "unexpected label $label"; exit 1; }

# ---------------------------------------------------------------------------
step "disposable fixture database (docs/DATABASE.md, Local fixture database)"
docker network create "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" \
  -e POSTGRES_USER=sc_owner -e POSTGRES_PASSWORD="$OWNER_PW" -e POSTGRES_DB=postgres \
  --tmpfs /var/lib/postgresql/data:rw,size=1g --memory 768m "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do docker exec "$DB" pg_isready -U sc_owner >/dev/null 2>&1 && break; sleep 1; done
psql_owner() { docker exec -i "$DB" psql -X -v ON_ERROR_STOP=1 -U sc_owner "$@"; }
psql_owner -d postgres -q <<SQL
CREATE DATABASE $FIXTURE TEMPLATE template0;
COMMENT ON DATABASE $FIXTURE IS 'sazejchytre:disposable:v1:$FIXTURE';
REVOKE ALL ON DATABASE $FIXTURE FROM PUBLIC;
CREATE ROLE sc_fixture_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$APP_PW';
GRANT CONNECT ON DATABASE $FIXTURE TO sc_fixture_app;
SQL
ok "created $FIXTURE with its disposable marker and a restricted application role"

OWNER_URL="postgresql://sc_owner:${OWNER_PW}@${DB}:5432/${FIXTURE}?sslmode=disable"
docker run --rm --network "$NET" --env-file smoke.env -e DATABASE_URL="$OWNER_URL" \
  --read-only --tmpfs /tmp:rw,size=64m "$MIGRATOR_IMAGE" 2>&1 | grep -E 'Migrated:|Done\.|better-auth migrations applied' | tail -n 3
psql_owner -d "$FIXTURE" -q <<'SQL'
GRANT USAGE ON SCHEMA public, auth TO sc_fixture_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, auth TO sc_fixture_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, auth TO sc_fixture_app;
SQL
ok "migrated as the owner, application role granted"

# The project's own synthetic seed, through its own disposable-database
# guard: loopback URL, sc_fixture_ name, marker and restricted role.
SEED_URL="postgresql://sc_fixture_app:${APP_PW}@127.0.0.1:5432/${FIXTURE}?sslmode=disable"
docker run --rm --network "container:$DB" --env-file smoke.env \
  -e NODE_ENV=development -e ACCOUNTING_PROVIDER=FAKE -e DATABASE_URL="$SEED_URL" \
  --entrypoint node "$MIGRATOR_IMAGE" node_modules/payload/bin.js run src/scripts/seed-tips.ts 2>&1 | tail -n 3
counts="$(psql_owner -d "$FIXTURE" -At -c "select count(*) from tips; select count(*) from sporting_events; select string_agg(distinct status::text, ',' order by status::text) from tips;")"
echo "seeded: tips=$(sed -n 1p <<<"$counts") events=$(sed -n 2p <<<"$counts") statuses=$(sed -n 3p <<<"$counts")"
[[ "$(sed -n 1p <<<"$counts")" -gt 0 ]] && ok "synthetic tips present" || bad "no tips seeded"
SLUG="$(psql_owner -d "$FIXTURE" -At -c "select slug from tips where status::text <> 'DRAFT' order by id limit 1")"

# F10: a representative track record. SYNTH_TIPS (default 15 = the seed only)
# multiplies the seeded synthetic tips in THIS throwaway database, as the
# superuser of its own container; triggers are bypassed only here and only
# for the copy. Production capacity is accepted only with >= 1500.
SYNTH_TIPS="${SYNTH_TIPS:-15}"
if ((SYNTH_TIPS > 15)); then
  copies=$(((SYNTH_TIPS + 14) / 15 - 1))
  psql_owner -d "$FIXTURE" -q <<SQL
SET session_replication_role = replica;
DO \$\$
DECLARE k int;
BEGIN
  FOR k IN 1 .. $copies LOOP
    WITH src AS (SELECT * FROM tips WHERE slug !~ '-r[0-9]+\$'),
    ins AS (
      INSERT INTO tips (slug, sport_id, title, status, published_at, public_at, required_feature_key,
                        stake_units, confidence, rationale, sources_summary, settled_at,
                        ingestion_external_id, seed_marker, updated_at, created_at)
      SELECT slug || '-r' || k, sport_id, title, status, published_at - k * interval '14 days',
             public_at - k * interval '14 days', required_feature_key, stake_units, confidence,
             rationale, sources_summary, settled_at - k * interval '14 days',
             CASE WHEN ingestion_external_id IS NULL THEN NULL ELSE ingestion_external_id || '-r' || k END,
             seed_marker, now(), now()
      FROM src RETURNING id, slug)
    INSERT INTO tip_selections (tip_id, sporting_event_id, market, selection, line, odds_at_publication,
                                minimum_odds, closing_odds, outcome, settled_at, seed_marker, updated_at, created_at)
    SELECT ins.id, s.sporting_event_id, s.market, s.selection, s.line, s.odds_at_publication,
           s.minimum_odds, s.closing_odds, s.outcome, s.settled_at - k * interval '14 days', s.seed_marker, now(), now()
    FROM ins JOIN src ON ins.slug = src.slug || '-r' || k JOIN tip_selections s ON s.tip_id = src.id;
  END LOOP;
END \$\$;
SET session_replication_role = origin;
SQL
  echo "synthetic track record: $(psql_owner -d "$FIXTURE" -At -c 'select count(*) from tips') tips"
fi

# ---------------------------------------------------------------------------
step "application on the synthetic image (same limits and hardening as deploy/compose.yml)"
APP_URL="postgresql://sc_fixture_app:${APP_PW}@${DB}:5432/${FIXTURE}?sslmode=disable"
run_app() {
  local name="$1" limit="$2" heap="$3" publish="$4"
  docker run -d --name "$name" --network "$NET" ${publish:+-p "127.0.0.1:$PORT:3000"} \
    --env-file smoke.env -e DATABASE_URL="$APP_URL" -e NODE_OPTIONS="--max-old-space-size=$heap" \
    --memory "$limit" --memory-swap "$limit" --cpus 1.0 --pids-limit 256 --init \
    --restart unless-stopped --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,size=64m \
    --tmpfs /app/.next/cache:rw,noexec,nosuid,size=32m,uid=1000,gid=1000 \
    --tmpfs /app/.next/server/route-cache:rw,noexec,nosuid,size=8m,uid=1000,gid=1000 \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --health-interval 3s --health-start-period 60s \
    "$APP_IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    [[ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" == healthy ]] && return 0
    sleep 2
  done
  docker logs --tail 40 "$name"
  return 1
}
started=$SECONDS
run_app "$APP" 768m 448 yes
echo "healthy after $((SECONDS - started)) s"

check() {
  local path="$1" want="$2" code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$BASE$path")"
  [[ "$code" == "$want" ]] && ok "$path -> $code" || bad "$path -> $code (want $want)"
}
check /healthz 200
check / 200
check /historie 200
check /metodika 200
check /kontakt 200
check /cenik 200
[[ -n "$SLUG" ]] && check "/tipy/$SLUG" 200
check /admin/login 200
page="$(curl -s --max-time 30 "$BASE/historie")"
grep -q 'SYNTETICKÝ TEST' <<<"$page" && ok "/historie shows the synthetic operator (validation ran and passed)" || bad "synthetic operator not rendered"
echo "/historie: $(printf '%s' "$page" | wc -c) bytes, $(grep -o '<tr' <<<"$page" | wc -l) table rows"
if docker logs "$APP" 2>&1 | grep -q -E 'Operator identity is not configured|EROFS|Failed to update prerender cache'; then
  bad "unexpected error in the application log"
fi

# ---------------------------------------------------------------------------
mem() { docker stats --no-stream --format '{{.MemUsage}} cpu {{.CPUPerc}}' "$1"; }
peak() { docker exec "$1" cat /sys/fs/cgroup/memory.peak | awk '{printf "%.0f MiB", $1/1048576}'; }
sample() {
  local flag="$1" id="$2" max=0 maxcpu=0 v c
  while [[ -e "$flag" ]]; do
    read -r v c < <(docker stats --no-stream --format '{{.MemUsage}} {{.CPUPerc}}' "$id" | awk '{print $1, $4}')
    case "$v" in *GiB) v="$(awk -v x="${v%GiB}" 'BEGIN{printf "%d", x*1024}')" ;; *MiB) v="${v%MiB}"; v="${v%.*}" ;; *) v=0 ;; esac
    c="${c%\%}"; c="${c%.*}"
    ((v > max)) && max=$v
    ((c > maxcpu)) && maxcpu=$c
  done
  echo "$max $maxcpu" >"$flag.max"
}
load() {
  local id="$1"; shift
  local flag; flag="$(mktemp)"
  sample "$flag" "$id" & local sampler=$!
  node load.mjs "$@"
  rm -f "$flag"; wait "$sampler" 2>/dev/null || true
  read -r m c <"$flag.max"; rm -f "$flag.max"
  echo "  max sampled: ${m} MiB, CPU ${c} % (of one CPU)"
}

step "memory and CPU (HTTP 200 path)"
sleep 15
echo "idle: $(mem "$APP")"
load "$APP" "$BASE/historie" 300 10
load "$APP" "$BASE/historie" 1000 20
load "$APP" "$BASE/" 300 10
[[ -n "$SLUG" ]] && load "$APP" "$BASE/tipy/$SLUG" 300 10
echo "after load: $(mem "$APP"); cgroup peak $(peak "$APP")"

step "deploy overlap: a second container beside the loaded one"
run_app "$CANDIDATE" 768m 448 ""
sleep 10
echo "running: $(mem "$APP")"
echo "candidate: $(mem "$CANDIDATE")"
docker rm -f "$CANDIDATE" >/dev/null


# F10 capacity gate: /historie must answer 200 to EVERY request at 10
# concurrent clients, without an OOM kill or a restart, within the limits of
# deploy/compose.yml. Reported always; CAPACITY_GATE=1 makes it fatal.
step "capacity gate: /historie with $(psql_owner -d "$FIXTURE" -At -c 'select count(*) from tips') tips, 10 concurrent"
docker rm -f "$APP" >/dev/null
run_app "$APP" 768m 448 yes
gate="$(node load.mjs "$BASE/historie" "${GATE_REQUESTS:-60}" 10)"
echo "$gate"
oom="$(docker inspect -f '{{.State.OOMKilled}} {{.RestartCount}}' "$APP" 2>/dev/null || echo 'unknown ?')"
if grep -q '"statuses":{"200":[0-9]*}' <<<"$gate" && [[ "$oom" == "false 0" ]]; then
  ok "capacity gate passed (oom/restarts: $oom)"
else
  echo "CAPACITY GATE FAILED (oom/restarts: $oom): not acceptable for production"
  [[ "${CAPACITY_GATE:-0}" == 1 ]] && FAILED=1
fi

step "behaviour at a 256 MiB limit under the HTTP 200 load"
docker rm -f "$APP" >/dev/null
run_app "$APP" 256m 160 yes
load "$APP" "$BASE/historie" 600 20 || true
docker inspect -f 'oom_killed={{.State.OOMKilled}} restarts={{.RestartCount}} status={{.State.Status}} health={{.State.Health.Status}}' "$APP"
echo "usage: $(mem "$APP"); cgroup peak $(peak "$APP")"

printf '\nresult: failed=%s\n' "$FAILED"
exit "$FAILED"
