# syntax=docker/dockerfile:1.7
#
# sazejchytre.cz application image (SC-009).
#
# Built in GitHub Actions and pulled on the server; never built on the VPS
# (D-004: the server does not have the memory for `next build`).
#
# Targets
#   runner     (default) the web application: Next.js standalone server only.
#              No package manager, no development dependency, no source.
#   migrator   one-off migration runner: production dependencies, source and
#              the Payload CLI. Started by `deploy/deploy.sh --migrate` only.
#
# Build arguments
#   NEXT_PUBLIC_SERVER_URL               public origin, inlined by `next build`
#   NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY   pk_test_/pk_live_ key, inlined too
#   GIT_SHA, BUILD_ENVIRONMENT           recorded as image labels
#
# Both NEXT_PUBLIC_* values are public by definition (they end up in the
# browser bundle). Nothing secret is ever passed to this build. The server
# variables `next build` needs to load `src/lib/env.ts` are structurally valid
# placeholders set inline on the build command, so they exist only in the
# builder stage's process environment: they are not ENV instructions, they are
# not in any layer of the runtime image, and the runtime image therefore fails
# its boot when a real value is missing, exactly as `src/lib/env.ts` intends.

ARG NODE_IMAGE=node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base
ENV NEXT_TELEMETRY_DISABLED=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
# The exact pnpm the lockfile was written with (package.json `packageManager`),
# installed from a tarball whose SHA-512 is pinned HERE, not merely trusted
# from the registry's metadata at build time.
ARG PNPM_VERSION=11.1.1
ARG PNPM_INTEGRITY=sha512-0f319zxhe2T6GlaoHDyN/g6WbjOmAQqiVrUXrne+Idk+Ba/8DeGoOw5PKdVp9otEaujwaM1yR8C7PfD7TXvfmg==
RUN cd /tmp \
 && npm pack --silent "pnpm@${PNPM_VERSION}" >/dev/null \
 && node -e "const c=require('crypto'),f=require('fs');const h='sha512-'+c.createHash('sha512').update(f.readFileSync('pnpm-${PNPM_VERSION}.tgz')).digest('base64');if(h!==process.env.PNPM_INTEGRITY){console.error('pnpm tarball integrity mismatch',h);process.exit(1)}" \
 && npm install --global --no-fund --no-audit "/tmp/pnpm-${PNPM_VERSION}.tgz" \
 && rm -f "/tmp/pnpm-${PNPM_VERSION}.tgz" \
 && npm cache clean --force
WORKDIR /app

# ---------------------------------------------------------------------------
# All dependencies, for the build. --frozen-lockfile fails on a stale lockfile
# instead of repairing it. The store is a BuildKit cache mount, so it is not
# part of any layer.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile

# ---------------------------------------------------------------------------
# Production dependencies only, for the migrator target.
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store \
 && pnpm install --frozen-lockfile --prod

# ---------------------------------------------------------------------------
FROM base AS build
ARG NEXT_PUBLIC_SERVER_URL
ARG NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
# V8 heap ceiling for `next build`. CI runners have room for the default;
# a constrained local machine can pass a lower value.
ARG BUILD_HEAP_MB=4096
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The two public values are required: an image built without them would
# inline `undefined` and fail validation in the browser.
RUN test -n "$NEXT_PUBLIC_SERVER_URL" \
 && test -n "$NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY" \
 && case "$NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY" in pk_*) ;; *) echo 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY must start with pk_' >&2; exit 1 ;; esac
# Build-only placeholders, same shape as `.github/workflows/ci.yml`: valid
# enough for the schema, useless for anything else. `.invalid` hosts cannot
# resolve, so nothing in a build can reach a real service by accident. The
# runtime image is checked for these strings by `deploy/smoke/smoke.sh`.
RUN NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=${BUILD_HEAP_MB}" \
    DATABASE_URL='postgresql://build:build@127.0.0.1:5432/build?sslmode=disable' \
    PAYLOAD_SECRET='docker-build-only-value-not-a-real-secret-0000' \
    R2_ACCOUNT_ID='docker-build-only' \
    R2_ACCESS_KEY_ID='docker-build-only' \
    R2_SECRET_ACCESS_KEY='docker-build-only' \
    R2_BUCKET='docker-build-only-media' \
    R2_DOCUMENTS_BUCKET='docker-build-only-documents' \
    R2_PUBLIC_BASE_URL='https://docker-build-only.invalid' \
    UPSTASH_REDIS_REST_URL='https://docker-build-only.invalid' \
    UPSTASH_REDIS_REST_TOKEN='docker-build-only' \
    BETTER_AUTH_SECRET='docker-build-only-value-not-a-real-secret-0000' \
    BETTER_AUTH_URL="$NEXT_PUBLIC_SERVER_URL" \
    RESEND_API_KEY='docker-build-only' \
    RESEND_FROM_EMAIL='no-reply@docker-build-only.invalid' \
    STRIPE_SECRET_KEY='sk_test_docker_build_only_not_a_real_key_0000' \
    STRIPE_PUBLISHABLE_KEY="$NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY" \
    STRIPE_WEBHOOK_SECRET='whsec_docker_build_only_not_a_real_secret' \
    CRON_SECRET='docker-build-only-value-not-a-real-secret-0000' \
    FAKTUROID_CLIENT_ID='docker-build-only' \
    FAKTUROID_CLIENT_SECRET='docker-build-only' \
    FAKTUROID_SLUG='docker-build-only' \
    FAKTUROID_USER_AGENT='sazejchytre.cz-docker-build (build@docker-build-only.invalid)' \
    TURNSTILE_SITE_KEY='1x00000000000000000000AA' \
    TURNSTILE_SECRET_KEY='1x0000000000000000000000000000000AA' \
    ECOMAIL_API_KEY='docker-build-only' \
    ECOMAIL_LIST_ID='0' \
    pnpm build

# ---------------------------------------------------------------------------
# Migration runner. Not the default target and not pulled by a normal deploy.
FROM base AS migrator
ARG GIT_SHA=unknown
ARG BUILD_ENVIRONMENT=unknown
LABEL org.opencontainers.image.source="https://github.com/sazejchytre/sazejchytre-web" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="sazejchytre-web migrator" \
      cz.sazejchytre.environment="${BUILD_ENVIRONMENT}"
ENV NODE_ENV=production \
    NODE_OPTIONS=--no-deprecation
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json tsconfig.json ./
COPY --chown=node:node src ./src
# The administrator command (deploy.sh admin) is TypeScript with the
# application's import aliases, so it runs through tsx. tsx is a production
# dependency of Payload; this names that exact, locked copy. The build fails
# if Payload stops bringing one.
RUN ln -s "$(node -p "require('path').dirname(require.resolve('tsx/package.json', { paths: [require('fs').realpathSync('node_modules/payload')] }))")" node_modules/tsx \
 && node --import tsx -e 0
USER node
# `payload migrate` (schema, triggers) then the better-auth migration, in the
# order docs/DEPLOYMENT.md prescribes. Override the command for `migrate:status`.
CMD ["sh", "-c", "node node_modules/payload/bin.js migrate && node src/scripts/auth-migrate.ts"]

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runner
ARG GIT_SHA=unknown
ARG BUILD_ENVIRONMENT=unknown
ARG NEXT_PUBLIC_SERVER_URL
LABEL org.opencontainers.image.source="https://github.com/sazejchytre/sazejchytre-web" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="sazejchytre-web" \
      cz.sazejchytre.environment="${BUILD_ENVIRONMENT}" \
      cz.sazejchytre.public-server-url="${NEXT_PUBLIC_SERVER_URL}"
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
# The image's own unprivileged `node` user (uid 1000). Nothing in /app is
# writable by it except the Next.js cache directory.
COPY --from=build --chown=root:root /app/.next/standalone ./
COPY --from=build --chown=root:root /app/.next/static ./.next/static
# The server needs only `node`. Remove the package managers the base image
# ships, so the runtime has no tool that installs or runs packages.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir -p /app/.next/cache /app/.next/server/route-cache \
 && chown node:node /app/.next/cache /app/.next/server/route-cache
USER node
EXPOSE 3000
# Node's own fetch: the slim image has no curl. 503 (database down) is
# unhealthy. Compose overrides the timing per environment.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# server.js handles SIGTERM itself: in-flight requests finish, then it exits.
STOPSIGNAL SIGTERM
CMD ["node", "server.js"]
