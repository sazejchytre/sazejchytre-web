#!/usr/bin/env bash
# Static checks of a built runtime image (SC-009). No network, no database.
#
#   inspect-image.sh <image>
#
# Fails when the runtime image
#   - runs as root, or has no healthcheck;
#   - contains a package manager, a development dependency, source files or
#     an env file;
#   - contains any of the build-only placeholder values from the Dockerfile
#     (they must exist only in the builder stage's process environment);
#   - is missing the files server.js needs (static assets, sharp's native
#     binary for linux-x64).

set -Eeuo pipefail
IMAGE="${1:?usage: inspect-image.sh <image>}"
fail=0
ok() { printf 'ok    %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*"; fail=1; }

run() { MSYS_NO_PATHCONV=1 docker run --rm --entrypoint /bin/sh --network none "$IMAGE" -c "$1"; }

size_bytes="$(docker image inspect --format '{{.Size}}' "$IMAGE")"
printf 'image %s: %s MB (uncompressed)\n' "$IMAGE" "$((size_bytes / 1024 / 1024))"

user="$(docker image inspect --format '{{.Config.User}}' "$IMAGE")"
[[ -n "$user" && "$user" != root && "$user" != 0 ]] && ok "runs as '$user'" || bad "runs as root"

health="$(docker image inspect --format '{{if .Config.Healthcheck}}{{join .Config.Healthcheck.Test " "}}{{end}}' "$IMAGE")"
[[ "$health" == *healthz* ]] && ok "healthcheck: $health" || bad "no /healthz healthcheck"

env_keys="$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" | cut -d= -f1 | sort | tr '\n' ' ')"
printf 'image ENV keys: %s\n' "$env_keys"
for key in DATABASE_URL PAYLOAD_SECRET BETTER_AUTH_SECRET STRIPE_SECRET_KEY CRON_SECRET R2_SECRET_ACCESS_KEY; do
  [[ " $env_keys " == *" $key "* ]] && bad "image ENV contains $key" || true
done
ok "no secret-named variable in image ENV"

out="$(run 'for t in npm npx corepack pnpm yarn; do command -v $t; done; true')"
[[ -z "$out" ]] && ok "no package manager on PATH" || bad "package managers present: $out"

dev="$(run 'cd /app/node_modules 2>/dev/null && for d in typescript eslint tsx prettier tailwindcss @tailwindcss @types cross-env typescript-eslint eslint-config-next @better-auth/utils; do [ -e "$d" ] && echo "$d"; done; [ -d .pnpm ] && ls .pnpm | grep -E "^(typescript|eslint|tsx|prettier|tailwindcss)@" | head -n 5; true')"
[[ -z "$dev" ]] && ok "no development dependency in /app/node_modules" || bad "development dependencies present: $(echo $dev)"

src="$(run 'ls -d /app/src /app/.env /app/.env.* /app/tsconfig.json 2>/dev/null; true')"
[[ -z "$src" ]] && ok "no source tree or env file in /app" || bad "found: $(echo $src)"

leak="$(run 'grep -rIl -e docker-build-only -e "not-a-real-secret" /app 2>/dev/null | head -n 10; true')"
[[ -z "$leak" ]] && ok "no build-only placeholder value in /app" || bad "build placeholders baked into: $(echo $leak)"

files="$(run 'test -f /app/server.js && echo server; test -d /app/.next/static && echo static; ls -d /app/node_modules/.pnpm/@img+sharp-linux-x64* /app/node_modules/@img/sharp-linux-x64 2>/dev/null | head -n 1 | grep -q . && echo sharp; true')"
for want in server static sharp; do
  grep -qx "$want" <<<"$files" && ok "present: $want" || bad "missing: $want"
done

writable="$(run 'find /app -writable -not -path "/app/.next/cache*" -not -path "/app/.next/server/route-cache*" 2>/dev/null | head -n 5; true')"
[[ -z "$writable" ]] && ok "/app read-only for the runtime user except the two cache directories" || bad "writable by runtime user: $(echo $writable)"

exit $fail
