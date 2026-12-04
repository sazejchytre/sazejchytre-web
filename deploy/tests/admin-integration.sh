#!/usr/bin/env bash
# The administrator command (deploy.sh admin) on REAL containers: the real
# migrator image, a real PostgreSQL, the real relay, networks and start gate.
# Everything is synthetic and removed at the end.
#
#   bash deploy/tests/admin-integration.sh <migrator image>
#
# deploy.sh itself runs with its own functions: only the parts that need a
# server (host isolation, GitHub, locks on the host's paths) are replaced, and
# the image is taken as given instead of from a verified release. The stub
# tests (hardening.sh, admin_*) cover those parts.
set -uo pipefail
IMAGE="${1:?migrator image}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
E="$(mktemp -d)"; chmod 700 "$E"
P="sc-admin-$$"
PASS=0 FAIL=0
ok() { PASS=$((PASS + 1)); echo "PASS  $1"; }
ko() { FAIL=$((FAIL + 1)); echo "FAIL  $1"; [[ -n "${2:-}" ]] && printf '%s\n' "$2" | tail -n 15 | sed 's/^/      /'; }
cleanup() {
  docker rm -f "$P-admin" "$P-admin-relay" "$P-db" "$P-web" >/dev/null 2>&1
  docker network rm "$P-admin" "$P-outside" >/dev/null 2>&1
  rm -rf "$E"
}
trap cleanup EXIT

rand() { od -An -N16 -tx1 /dev/urandom | tr -d ' \n'; }
OWNER_PW="$(rand)" APP_PW="$(rand)" SECRET="$(rand)$(rand)"
ADMIN_PW="Synthetic-$(rand)" NEW_PW="Synthetic-$(rand)"

# ------------------------------------------------ a database "on the internet"
# The admin container must reach it through the relay only, so it lives on a
# network of its own and the relay's bridge finds it under its name.
docker network create "$P-outside" >/dev/null || { echo "cannot create a network"; exit 1; }
docker run -d --name "$P-db" --network "$P-outside" --network-alias db.sc-test.internal \
  -e POSTGRES_USER=sc_owner -e POSTGRES_PASSWORD="$OWNER_PW" -e POSTGRES_DB=sc_admin_test "$PG_IMAGE" >/dev/null || exit 1
# Something else that is reachable from the relay's network, and must not be
# reachable from the admin container.
docker run -d --name "$P-web" --network "$P-outside" --network-alias other.sc-test.internal \
  --entrypoint node "$IMAGE" -e 'require("net").createServer(c=>c.end("hello")).listen(8080)' >/dev/null
for _ in $(seq 1 60); do docker exec "$P-db" psql -h 127.0.0.1 -U sc_owner -d sc_admin_test -c 'select 1' >/dev/null 2>&1 && break; sleep 1; done
sql() { docker exec -i "$P-db" psql -v ON_ERROR_STOP=1 -qtA -U sc_owner -d sc_admin_test "$@"; }

cp "$REPO/deploy/start-gate.sh" "$REPO/deploy/admin-placeholders.env" "$E/"; chmod 755 "$E/start-gate.sh"
mkdir -p "$E/state/gate" "$E/logs"; chmod 755 "$E/state/gate"
printf 'tok' >"$E/state/gate/open"; chmod 644 "$E/state/gate/open"
write_app_env() { # write_app_env <role> <password>
  printf 'DATABASE_URL=postgresql://%s:%s@db.sc-test.internal:5432/sc_admin_test?sslmode=disable\nPAYLOAD_SECRET=%s\nSTRIPE_SECRET_KEY=sk_test_MUST_NOT_LEAVE_APP_ENV\n' "$1" "$2" "$SECRET" >"$E/app.env"
  chmod 600 "$E/app.env"
}

# ------------------------------------------------------------------ migrations
migrate() {
  docker run --rm --network "$P-outside" --env-file "$E/admin-placeholders.env" -e NODE_ENV=production \
    -e DATABASE_URL="postgresql://sc_owner:$OWNER_PW@db.sc-test.internal:5432/sc_admin_test?sslmode=disable" \
    -e PAYLOAD_SECRET="$SECRET" "$IMAGE" "$@" 2>&1
}
out="$(migrate node node_modules/payload/bin.js migrate)" && out+="$(migrate node src/scripts/auth-migrate.ts)" &&
  ok "migrations applied with the owner role" || ko "migrations" "$out"
sql >/dev/null <<SQL
CREATE ROLE sc_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$APP_PW';
GRANT CONNECT ON DATABASE sc_admin_test TO sc_runtime;
GRANT USAGE ON SCHEMA public, auth TO sc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, auth TO sc_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, auth TO sc_runtime;
SQL
write_app_env sc_runtime "$APP_PW"

# ---------------------------------------------------------------- deploy.sh admin
# deploy.sh as it is, without its last line (main), in a file of its own.
sed '$d' "$REPO/deploy/deploy.sh" >"$E/functions.sh"
cat >"$E/run.sh" <<EOF
#!/bin/bash
set -uo pipefail
source "$E/functions.sh"
set +e; trap - INT TERM HUP
DIR="$E" APP_ENV="$E/app.env" STATE_DIR="$E/state" GATE_DIR="$E/state/gate" LOG_FILE="$E/deploy.log"
ADMIN_PLACEHOLDERS="$E/admin-placeholders.env" MAINTENANCE_FLAG="$E/MAINTENANCE" OPS_LOCK="$E/state/ops.lock" GATE_LOCK="$E/state/gate.lock"
COMPOSE_PROJECT_NAME="$P" DEPLOY_ENVIRONMENT=staging
PATH="$PATH:/usr/local/bin"
# Only what needs the server, or GitHub:
check_app_env() { check_secret_file "\$APP_ENV"; }
check_engine() { :; }
verify_release() { printf 'migrator=%s\n' "$IMAGE" >"\$2"; }
pull_digest() { :; }
# The relay's outside network: bridge on the server (the internet), the test's
# own network here. Nothing else about the command line changes.
d() {
  local a=() x
  if [[ "\$*" == "run -d --name $P-admin-relay"* ]]; then
    for x in "\$@"; do [[ "\$x" == bridge ]] && x="$P-outside"; a+=("\$x"); done
    docker "\${a[@]}" 9>&-
  else
    [[ "\$*" == "run --rm"* && -n "\${HOLD:-}" ]] && set -- "\${@/--rm/--rm}"
    docker "\$@" 9>&-
  fi
}
cmd_admin "\$@"
EOF
TAG="$(printf '%040d' 1)-staging"
admin() { bash "$E/run.sh" "$TAG" "$@" 2>&1; }

users() { sql -c 'select count(*) from users'; }
[[ "$(users)" == 0 ]] && ok "control: a fresh database has no administrator" || ko "control" "$(users)"

out="$(admin status </dev/null)"
grep -q 'usable administrators: 0' <<<"$out" && ok "status: no usable administrator" || ko "status" "$out"

out="$(printf '%s\n' "$ADMIN_PW" | admin init --email admin@example.invalid --name 'Synthetic Admin' --password-stdin)"
grep -q 'administrator created' <<<"$out" && grep -q 'usable administrators: 1' <<<"$out" && ok "init: the first administrator is created and verified" || ko "init" "$out"
grep -qF "$ADMIN_PW" <<<"$out" && ko "init printed the password" || ok "init prints no password"
[[ "$(users)" == 1 ]] && ok "exactly one account" || ko "accounts" "$(users)"

out="$(admin status </dev/null)"
grep -q 'usable administrators: 1' <<<"$out" && ok "status: one usable administrator" || ko "status after init" "$out"

out="$(printf '%s\n' "$NEW_PW" | admin init --email second@example.invalid --name X --password-stdin)"
[[ "$(users)" == 1 ]] && grep -q 'refused; nothing was changed' <<<"$out" && ok "init refuses while a usable administrator exists" || ko "second init" "$out"

out="$(printf 'short\n' | admin recover --email admin@example.invalid --password-stdin)"
grep -q 'refused; nothing was changed' <<<"$out" && ok "a password below the policy is refused" || ko "weak password" "$out"

out="$(printf '%s\n' "$ADMIN_PW" | admin verify --email admin@example.invalid --password-stdin)"
grep -q 'administrator command finished: verify' <<<"$out" && ok "verify accepts the current password" || ko "verify" "$out"
out="$(printf '%s\n' "$NEW_PW" | admin verify --email admin@example.invalid --password-stdin)"
grep -q 'ERROR' <<<"$out" && ok "verify refuses another password" || ko "verify wrong" "$out"

out="$(printf '%s\n' "$NEW_PW" | admin recover --email admin@example.invalid --password-stdin)"
grep -q 'administrator command finished: recover' <<<"$out" && ok "recover sets a new password" || ko "recover" "$out"
out="$(printf '%s\n' "$NEW_PW" | admin verify --email admin@example.invalid --password-stdin)"
grep -q 'administrator command finished: verify' <<<"$out" && ok "the new password works" || ko "verify new" "$out"
out="$(printf '%s\n' "$ADMIN_PW" | admin verify --email admin@example.invalid --password-stdin)"
grep -q 'ERROR' <<<"$out" && ok "the old password no longer does" || ko "verify old" "$out"

# Credentials destroyed behind the application's back, as after a bad restore.
sql -c "update users set hash='x', salt='y'" >/dev/null
out="$(admin status </dev/null)"
grep -q 'usable administrators: 0' <<<"$out" && ok "status sees destroyed credentials" || ko "status destroyed" "$out"
out="$(printf '%s\n' "$ADMIN_PW" | admin recover --email admin@example.invalid --password-stdin)"
grep -q 'usable administrators: 1' <<<"$out" && ok "recover repairs them" || ko "recover destroyed" "$out"

# ------------------------------------------------------------ what it can reach
# The command's container, with the same network settings, asked to connect.
mkdir -p "$E/probe"
reach() { # reach <host> <port>
  docker run --rm --network "$P-admin" --dns 127.0.0.1 --add-host "db.sc-test.internal:$RELAY_IP" --read-only --cap-drop ALL --entrypoint node "$IMAGE" \
    -e 'const s=require("net").connect({host:process.argv[1],port:+process.argv[2],timeout:4000});s.on("connect",()=>{console.log("REACHED");process.exit()});s.on("timeout",()=>{console.log("no answer");process.exit()});s.on("error",e=>{console.log("refused "+e.code);process.exit()})' "$1" "$2" 2>&1
}
cat >"$E/net.sh" <<EOF
$(sed '/^cmd_admin /d' "$E/run.sh")
admin_names
admin_network_down
admin_network_up "$IMAGE" db.sc-test.internal 5432
EOF
RELAY_IP="$(bash "$E/net.sh" | tail -n 1)"
db_ip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-outside\").IPAddress}}" "$P-db")"
web_ip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$P-outside\").IPAddress}}" "$P-web")"
gw="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$P-outside")"
check_reach() { # check_reach <name> <expected> <host> <port>
  local got; got="$(reach "$3" "$4")"
  if [[ "$2" == yes ]]; then [[ "$got" == REACHED ]] && ok "reach: $1" || ko "reach: $1" "$got"
  else [[ "$got" != *REACHED* && -n "$got" ]] && ok "no reach: $1 ($got)" || ko "no reach: $1" "$got"; fi
}
check_reach "the database, under its own name" yes db.sc-test.internal 5432
check_reach "the database's address directly" no "$db_ip" 5432
check_reach "another host by name" no other.sc-test.internal 8080
check_reach "another host by address" no "$web_ip" 8080
check_reach "another port of the relay" no "$RELAY_IP" 8080
check_reach "the gateway of the outside network" no "$gw" 53
check_reach "an address on the internet" no 1.1.1.1 443
check_reach "a name on the internet" no example.com 443
control="$(docker run --rm --network "$P-outside" --entrypoint node "$IMAGE" -e 'const s=require("net").connect({host:process.argv[1],port:8080});s.on("connect",()=>{console.log("REACHED");process.exit()});s.on("error",e=>{console.log(e.code);process.exit()})' "$web_ip")"
[[ "$control" == REACHED ]] && ok "control: that other host does answer on the outside network" || ko "control: other host" "$control"
env_relay="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$P-admin-relay")"
grep -Eq 'DATABASE_URL|PAYLOAD_SECRET|PASSWORD' <<<"$env_relay" && ko "the relay holds a secret" "$env_relay" || ok "the relay holds no secret"

# ------------------------------------------- what the container is made of
# Held open at its prompt for input, so that it can be looked at.
( sleep 25 | admin recover --email admin@example.invalid --password-stdin >"$E/held.log" ) &
for _ in $(seq 1 40); do [[ -n "$(docker ps -q --filter "name=^$P-admin$")" ]] && break; sleep 0.5; done
insp="$(docker inspect "$P-admin" 2>/dev/null)"
if [[ -n "$insp" ]]; then
  envs="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$P-admin")"
  grep -q 'MUST_NOT_LEAVE_APP_ENV' <<<"$envs" && ko "an application secret is in the container" || ok "no other value of app.env is in the container"
  grep -q '^STRIPE_SECRET_KEY=sk_test_admin_command_not_a_real_key' <<<"$envs" && ok "providers get a placeholder" || ko "placeholder" "$envs"
  [[ "$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$P-admin")" == "$P-admin " ]] && ok "it is on the internal network only" || ko "networks"
  [[ "$(docker network inspect -f '{{.Internal}}' "$P-admin")" == true ]] && ok "that network is internal" || ko "network not internal"
  [[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.LogConfig.Type}} {{.Config.User}}' "$P-admin")" == "true [ALL] none node" ]] && ok "read-only, no capabilities, no log, unprivileged user" || ko "hardening" "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.LogConfig.Type}} {{.Config.User}}' "$P-admin")"
  docker top "$P-admin" -eo pid,args 2>/dev/null | grep -q 'admin-access.ts recover' && ok "control: this is the command itself" || ko "control: process"
else
  ko "the command's container was not seen running" "$(cat "$E/held.log")"
fi
docker rm -f "$P-admin" >/dev/null 2>&1; wait

# ------------------------------------------------------------------ the freeze
rm "$E/state/gate/open"
out="$(admin status </dev/null)"
grep -q 'ERROR' <<<"$out" && ! grep -q 'usable administrators' <<<"$out" && ok "refused while the start gate is closed" || ko "closed gate" "$out"
printf 'tok2' >"$E/state/gate/open"; chmod 644 "$E/state/gate/open"; printf 'stopped\nfreeze_id=x\n' >"$E/MAINTENANCE"
out="$(admin status </dev/null)"
grep -q 'MAINTENANCE flag present' <<<"$out" && ok "refused during a recovery freeze" || ko "freeze" "$out"
rm "$E/MAINTENANCE"

# ------------------------------------------------------------- nothing is left
grep -rqF -e "$ADMIN_PW" -e "$NEW_PW" "$E" && ko "a password is in a file" || ok "no password in any file"
grep -q 'example.invalid' "$E/deploy.log" && ko "the address is in deploy.log" || ok "no address in deploy.log"
docker network ls --format '{{.Name}}' | grep -qx "$P-admin" && ko "the private network is left behind" || ok "the private network is removed"
[[ -z "$(docker ps -aq --filter "name=^$P-admin")" ]] && ok "no container is left behind" || ko "containers left"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
((FAIL == 0))
