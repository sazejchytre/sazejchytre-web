# VPS deployment runbook (SC-009)

How sazejchytre.cz runs on the Váš Hosting VPS with Docker Compose, images
built in GitHub Actions. This file is the exact runbook; `docs/DEPLOYMENT.md`
holds the design and points here.

**Nothing in this runbook has been executed on the server.** Every server
step is done by the owner, or by someone the owner authorises for that step.
No agent connects to the VPS, installs software there, runs a migration
against a shared database or deploys.

## Contents

- [Files](#files)
- [How a release flows](#how-a-release-flows)
- [One-time setup: GitHub](#one-time-setup-github)
- [One-time setup: server](#one-time-setup-server)
- [Reverse proxy, TLS and private staging](#reverse-proxy-tls-and-private-staging)
- [Firewall assumptions](#firewall-assumptions)
- [Environment configuration](#environment-configuration)
- [Deploy, migrate, roll back](#deploy-migrate-roll-back)
- [Failed migration and recovery (D-025)](#failed-migration-and-recovery-d-025)
- [Scheduled jobs](#scheduled-jobs)
- [Backups](#backups)
- [Capacity](#capacity)
- [Monitoring](#monitoring)
- [Local verification](#local-verification)

## Files

| Path                                    | Purpose                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `Dockerfile`                            | `runner` (default): standalone Next.js server. `migrator`: one-off migrations. |
| `.github/workflows/image.yml`           | Builds and publishes images to GHCR. Deploys nothing.                          |
| `deploy/compose.yml`                    | One environment: `app` service and the `migrate` profile. Same file for both.  |
| `deploy/environments/*.conf`            | Non-secret settings per environment (project name, port, memory limits).       |
| `deploy/deploy.sh`                      | Deploy, migrate, roll back, stop for recovery, resume.                         |
| `deploy/cron/run-job.sh`                | Runs one application job (replaces Vercel Cron).                               |
| `deploy/cron/crontab.example`           | The schedule, both environments.                                               |
| `deploy/backup/`                        | Backup image, nightly `backup.sh`, `restore-verify.sh`, `backup.env.example`.  |
| `deploy/capacity/vps-capacity-check.sh` | Read-only capacity check for the owner to run on the server.                   |
| `deploy/capacity/vps-network-check.sh`  | Read-only firewall listing and port-collision check.                           |
| `deploy/smoke/`                         | Local disposable smoke test and image inspection.                              |

## How a release flows

```
push to rebuild/v2 ──► image.yml ──► ghcr.io/sazejchytre/sazejchytre-web:<sha>-staging
                                     ghcr.io/sazejchytre/sazejchytre-web:<sha>-staging-migrator
                                     ghcr.io/sazejchytre/sazejchytre-backup:<sha>-staging
manual dispatch (environment=production, sha=<sha on rebuild/v2 or main>)
     └─ waits for the owner's approval in the `production` GitHub environment
        └─ ghcr.io/sazejchytre/sazejchytre-web:<sha>-production (+ -migrator)

owner on the VPS: ./deploy.sh deploy <sha>-<environment> --no-migrate|--migrate
```

- **Tags are immutable** and name the commit: `<40-hex sha>-<environment>`.
  The workflow refuses to overwrite an existing tag. `deploy.sh` resolves the
  tag to a digest at pull time and records and rolls back to digests only.
- **One image per environment.** `NEXT_PUBLIC_SERVER_URL` and
  `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` are inlined by `next build`, so a
  staging image cannot serve production. The image carries the URL as a label
  and `deploy.sh` refuses an image whose label differs from `app.env`.
- **No automatic deployment.** The workflow has no SSH key and no server
  address. Going live is always a person running `deploy.sh`.
- **No secrets in images.** `next build` needs every server variable to load
  `src/lib/env.ts`; the Dockerfile sets structurally valid placeholders inline
  on the build command only (never `ENV`), so they exist in the builder
  stage's process and in no layer of the runtime image.
  `deploy/smoke/inspect-image.sh` fails if one is found in the image.

## One-time setup: GitHub

Owner, in the repository settings:

1. **Environments → `staging`** (created automatically by the first run if
   missing). Variables (not secrets, both are public):
   - `NEXT_PUBLIC_SERVER_URL` = `https://staging.sazejchytre.cz`
   - `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` = the Stripe **test** publishable key
     (`pk_test_…`). The workflow refuses anything else for staging.
2. **Environments → `production`** (exists today, left over from Vercel,
   without protection):
   - **Required reviewers: the owner.** The production publish job fails
     unless this rule exists.
   - Deployment branches: `rebuild/v2` and later `main`.
   - Variables: `NEXT_PUBLIC_SERVER_URL=https://sazejchytre.cz` and the
     publishable key the launch phase needs (`pk_test_…` until payments are
     approved; a `pk_live_…` key means a new production image).
3. **Packages.** The first run creates `sazejchytre-web` and
   `sazejchytre-backup` under the organisation. Either make them public (the
   images contain no secret; the repository is public) or keep them private
   and create a fine-grained token with `read:packages` only, for the server.

Until 1 and 2 are done, pushes to `rebuild/v2` produce a failed `Image` run
(missing variables). That is intended: it fails closed.

## One-time setup: server

Owner, as root, after reading this section. Uses only Docker with the
Compose plugin, cron, curl and flock, which the server already has
(`vps-capacity-check.sh` prints their versions).

Server identifiers, the other workloads on it and their ports are kept out of
this public repository, as `docs/DEPLOYMENT.md` requires; they are in the
owner's private notes.

```bash
# 1. A deploy user that owns the deployment and may use Docker.
adduser --system --group --home /srv/sazejchytre --shell /bin/bash sazejchytre
usermod -aG docker sazejchytre

# 2. Layout. One directory per environment, nothing shared but the scripts.
install -d -o sazejchytre -g sazejchytre -m 750 /srv/sazejchytre/{staging,production}
```

Then as the deploy user, from a checkout of the reviewed commit (copy the
files; the server needs no git clone):

```bash
for env in staging production; do
  d=/srv/sazejchytre/$env
  install -m 640 deploy/compose.yml           $d/compose.yml
  install -m 640 deploy/environments/$env.conf $d/deploy.conf
  install -m 750 deploy/deploy.sh             $d/deploy.sh
  install -d -m 750 $d/cron $d/backup
  install -m 750 deploy/cron/run-job.sh       $d/cron/run-job.sh
  install -m 750 deploy/backup/backup.sh      $d/backup/backup.sh
  install -m 600 /dev/null                    $d/app.env      # then fill it
done
# only if the packages stay private:
echo "$GHCR_READ_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
```

Docker's credential file then lives in the deploy user's home, mode 600.

Ports: **production `127.0.0.1:12001`, staging `127.0.0.1:12002`.** They
must not collide with the ports of the server's other workloads.
Availability is verified, not assumed, in two places:

- before the first deploy, by the owner: `sudo EXISTING_PORTS="<ports of the
other workloads>" bash deploy/capacity/vps-network-check.sh 12001 12002`
  (read-only, exits non-zero on a collision);
- on every deploy, by `deploy.sh`: the port must be free or held by this
  environment's own `app` container, otherwise nothing is started.

Compose project names are `sazejchytre-production` and `sazejchytre-staging`,
so `docker compose` commands never touch another project. `deploy.sh`
prunes only images of `ghcr.io/sazejchytre/sazejchytre-web` labelled for its
own environment that are not a kept release; it never removes any other
image.

## Reverse proxy, TLS and private staging

Reuse the reverse proxy the server already runs (the hosting-managed web
server stack administered through VPS Centrum), **the same way the existing
container workloads on this server are published**: a domain or subdomain in
VPS Centrum, Let's Encrypt from VPS Centrum, proxied to a loopback port. Do not
edit hosting-managed configuration files by hand, and do not add a second
proxy (no Coolify, no Traefik, no Caddy): Compose binds `127.0.0.1` only and
expects the existing proxy in front.

| Host                     | Upstream                 |
| ------------------------ | ------------------------ |
| `sazejchytre.cz`         | `http://127.0.0.1:12001` |
| `staging.sazejchytre.cz` | `http://127.0.0.1:12002` |

What the proxy must do (in whatever form VPS Centrum exposes it, e.g. a
custom nginx directive block for the domain):

```nginx
# Client address: OVERWRITE, never append (docs/DEPLOYMENT.md, SC-018).
proxy_set_header Host              $host;
proxy_set_header X-Real-IP         $remote_addr;
proxy_set_header X-Forwarded-For   $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
# Streaming responses (App Router, Suspense): no buffering.
proxy_buffering off;
proxy_read_timeout 60s;
client_max_body_size 6m;          # Payload upload ceiling is 5 MB
```

If Cloudflare proxies the domain, `$remote_addr` is a Cloudflare address:
restrict the origin to Cloudflare's ranges and take the client address from
`CF-Connecting-IP` instead. How the application consumes the headers is
SC-018 and must be verified on staging before production.

### Staging must stay private

Staging is for the owner and the client only. Until the owner authorises
otherwise it is closed **at the proxy**, independently of the application:

1. **HTTP basic authentication** on the whole `staging.` host (VPS Centrum
   "password-protected directory" or an `auth_basic` block), one credential
   per person, stored in the password manager.
2. **Optionally an IP allowlist** for the owner's and the client's addresses.
3. `add_header X-Robots-Tag "noindex, nofollow" always;` on the staging host.
4. Stripe test webhooks (Phase B testing only) need
   `location = /webhooks/stripe { auth_basic off; … }`. That route verifies
   Stripe's signature itself. Nothing else is exempted.

The application's own authorisation is never bypassed: the proxy gate is in
addition to it. Payload admin and customer sign-in stay exactly as strict on
staging as on production.

**SC-017 integration (after PR #20 is approved and merged):** the
application gains `LAUNCH_MODE` (`PRIVATE` default, `INFORMATIONAL`, `FULL`).
Set it in each `app.env`: staging uses whatever phase the client is testing
behind the proxy gate; production starts at `PRIVATE` and moves only with
the launch checklist. `LAUNCH_MODE` is optional in that PR, so nothing in
this deployment has to change when it lands. The proxy gate on staging stays
regardless of the mode.

## Firewall assumptions

This deployment **assumes no host firewall protection at all**. The host's
firewall state and whether the hosting provider filters traffic in front of
the server are not recorded here (owner's private notes) and are treated as
unverified until the procedure below has been run.

What this deployment therefore relies on, and what it does not:

- **The application is never exposed by a port.** Both containers publish on
  `127.0.0.1` only. That binding is the control, independent of any firewall,
  and Docker's published ports bypass host firewalls anyway, so never change
  it to `0.0.0.0` or drop the address. `vps-network-check.sh` lists any
  container published on all interfaces.
- The public path is the existing reverse proxy on 80/443. Nothing else needs
  to be reachable from outside for this deployment.
- This deployment does not use any database on the host (the database is
  Neon) and changes **no firewall rule and no host service**. Hosting-managed
  web servers, database, mail, SSH and WAF rules are preserved as they are.
- Outbound: the containers need HTTPS to Neon, Upstash, R2, Stripe, Resend,
  Fakturoid, Turnstile and Ecomail; the server needs `ghcr.io`.

### Read-only firewall verification (owner)

On the server, read-only, changes nothing:

```bash
sudo EXISTING_PORTS="<ports of the other workloads>" \
  bash deploy/capacity/vps-network-check.sh 12001 12002
```

Keep its output private (issue comments are public): it lists the server's
services. It lists non-loopback and loopback listeners with their processes,
checks the two application ports for collisions (including the other
workloads' ports), lists
container port publications, prints the `INPUT` and `DOCKER-USER` chains for
IPv4 and IPv6 and the nftables tables, reports which hosting-managed services
are active, and prints the exact probe commands for the next step.

Then from a machine **outside** the server (another network):

```bash
nmap -Pn -p <ports the script printed> <server-ipv4>
nmap -6 -Pn -p <ports the script printed> <server-ipv6>
```

Expected: 80, 443 and SSH open; 12001 and 12002 closed or filtered. Any other
open port is a finding for the owner and the hosting provider, handled
privately (`docs/SECURITY.md`, "Disclosure"). Closing it is a separate, owner-approved change through
VPS Centrum or the provider, not part of SC-009, and is not a prerequisite for
running this deployment's containers, which do not depend on it.

## Environment configuration

`app.env` is the application's configuration: start from `.env.example`
(every variable `src/lib/env.ts` validates) and fill real values. Rules:

- Mode 600, owned by the deploy user, never in git, never pasted into a
  ticket. `deploy.sh` refuses another mode.
- Plain `KEY=value`, **no quotes**, one per line (the preflight uses
  `docker run --env-file`, which does not strip quotes; `deploy.sh` refuses
  quoted values).
- `NODE_ENV`, `PORT`, `HOSTNAME` and `NODE_OPTIONS` are set by Compose and
  ignored if present.
- `NEXT_PUBLIC_SERVER_URL` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` must equal
  the values the image was built with (GitHub environment variables);
  `STRIPE_PUBLISHABLE_KEY` must equal the latter (boot check).

| Variable                                              | staging                                  | production                              |
| ----------------------------------------------------- | ---------------------------------------- | --------------------------------------- |
| `DATABASE_URL`                                        | Neon **staging branch**, pooled endpoint | Neon production branch, pooled endpoint |
| `NEXT_PUBLIC_SERVER_URL`, `BETTER_AUTH_URL`           | `https://staging.sazejchytre.cz`         | `https://sazejchytre.cz`                |
| `STRIPE_*`                                            | `sk_test_` / `pk_test_` only (enforced)  | test keys until payments are approved   |
| `ACCOUNTING_PROVIDER`                                 | `FAKE` (enforced)                        | `FAKE` until Phase B                    |
| `R2_BUCKET`, `R2_DOCUMENTS_BUCKET`                    | staging buckets                          | production buckets                      |
| `PAYLOAD_SECRET`, `BETTER_AUTH_SECRET`, `CRON_SECRET` | own values                               | own values, never shared with staging   |
| `LAUNCH_MODE` (after SC-017)                          | phase under test                         | `PRIVATE` until the launch checklist    |

Generate secrets with `openssl rand -base64 48`. `CRON_SECRET` must match
`[A-Za-z0-9._~+/=-]+` (the job runner refuses anything else).

`migrate.env` (optional, mode 600) holds a single `DATABASE_URL=` for the
**direct** Neon endpoint (host without `-pooler`) used only by migrations.

The application never receives an observer credential (D-025 section 8), and
`app.env` must not contain one.

## Deploy, migrate, roll back

All commands as the deploy user in `/srv/sazejchytre/<environment>/`.

```bash
./deploy.sh status
./deploy.sh migrate-status <sha>-staging        # read-only: pending migrations
./deploy.sh deploy <sha>-staging --no-migrate
./deploy.sh deploy <sha>-staging --migrate
```

Production additionally needs `--confirm` with the same tag, and a migration
needs a recorded backup reference:

```bash
./deploy.sh deploy <sha>-production --no-migrate --confirm <sha>-production
./deploy.sh deploy <sha>-production --migrate \
  --backup-ref "neon-restore-point:<name-or-timestamp>" --confirm <sha>-production
```

What `deploy` does, in order, stopping at the first failure:

1. Refuses if a `MAINTENANCE` flag exists (recovery in progress), if the tag
   was built for another environment, if `app.env` is not mode 600, if staging
   holds a live Stripe key or a non-`FAKE` accounting provider, or if less than
   3 GB is free under Docker's root.
2. Pulls `<tag>`, pins it to its digest, checks the environment and URL labels.
3. With `--migrate`: pulls `<tag>-migrator`, prints `migrate:status`, runs
   `payload migrate` then the better-auth migration, forward only. A failure
   stops here; the running release is untouched.
4. **Preflight** (`PREFLIGHT_CANDIDATE=1`): starts the new image beside the
   running one with the same limits and no port, and requires its own
   `/healthz` healthcheck to pass. Refuses to start it when `MemAvailable` is
   below the container limit plus 256 MB. A failing candidate is removed and
   the running release is untouched.
5. Switches the `app` service to the new digest (SIGTERM, up to 30 s for
   in-flight requests), waits for the container healthcheck and a `200` from
   `http://127.0.0.1:<port>/healthz`.
6. On success records the release in `state/history` and prunes old images of
   this repository beyond `KEEP_RELEASES`. On failure **switches back to the
   previous digest automatically** and exits non-zero.

Ordering contract for a release with a migration: the old code keeps running
against the migrated schema between steps 3 and 5, so a migration must be
backward compatible with the release before it. A release that cannot meet
that says so in its PR and needs a planned maintenance window
(`stop --recovery` is not that; use a short `docker compose stop app`
announced in advance) instead of this flow.

**Rollback** changes the application image only:

```bash
./deploy.sh rollback                                  # staging
./deploy.sh rollback --confirm <previous-tag>         # production
./deploy.sh rollback --to <repo@sha256:…> --confirm <tag>  # an older accepted release
```

It only accepts a digest this environment has accepted before. It never runs
a down migration and never touches the database. If the release being rolled
back applied a migration the older code cannot run against, do not roll back:
use the recovery procedure below.

`PREFLIGHT_CANDIDATE=0` in `deploy.conf` skips step 4 (old and new never run
together; a few seconds of outage instead). Use it only if the capacity check
shows two containers do not fit.

## Failed migration and recovery (D-025)

Production is recovered by Neon branching, instant restore or a verified
backup, **never by a destructive migration rollback** (D-025, owner decision
5). There is no "down" command anywhere in this deployment.

If `deploy --migrate` fails:

1. Do not retry blindly and do not edit the database by hand. The previous
   release is still running. Check `./deploy.sh status` and `/healthz`.
2. Read the migration output in `deploy.log`. Payload runs each migration in
   a transaction; a failed one normally leaves nothing applied. Confirm with
   `./deploy.sh migrate-status <tag>`.
3. If the schema is consistent with the running release, fix forward in a new
   PR. If it is not, it is a recovery, and the owner follows the steps below.

Recovery (restore of the production database), owner only:

```bash
./deploy.sh stop --recovery    # stops the app and pauses this environment's jobs
```

Then, in this order, as D-025 section 9 requires: bar the runtime role and
end its sessions, freeze record writes, stop the observer writing evidence,
restore (Neon keeps a backup branch of the pre-restore state), run the
read-only comparison of publication evidence and published records,
re-apply each missing item verbatim, reconcile accounts, subscriptions,
payments and invoices (SC-027), publish the restore notice. The application
stays stopped until the restoration log records a clean comparison and
reconciliation. Only then:

```bash
./deploy.sh resume --confirm <current-tag>
```

`resume` refuses without the flag and the exact tag. The database-side steps
are not scripted here on purpose: they belong to SC-023 and SC-027 and need
the owner's sign-off.

## Scheduled jobs

Two different kinds of scheduled work. They are not interchangeable.

| Job                                   | Where it runs             | What it is                                                       |
| ------------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| `sweep-lockouts`, daily 03:17 UTC     | VPS cron → `run-job.sh`   | Application job: HTTP route, bearer `CRON_SECRET`.               |
| `retry-document-delivery`, hourly :23 | VPS cron → `run-job.sh`   | Application job: HTTP route, bearer `CRON_SECRET`.               |
| nightly backup, 02:41 UTC             | VPS cron → `backup.sh`    | Operations job, read-only database role.                         |
| **D-025 publication observer**        | **`pg_cron` inside Neon** | **Not an application job.** Independent evidence of commit time. |

**The observer is not scheduled, imitated or replaced by anything on this
server.** It runs as a Neon `pg_cron` job under the observer role, every 15
seconds, with no credential in the application's environment. A VPS outage
must not affect it, and an application worker must never stand in for it:
evidence produced by the party being observed would prove nothing. SC-023
(PR #35) implements it. Once its read-only observer health check exists, it
may be called from this server's cron to raise an alert (D-025 section 9:
"the owner's deployment step turns a failure into an alert"); that is
monitoring only and writes nothing.

`run-job.sh` calls the environment's own loopback port with the bearer read
from `app.env` and passed to curl on stdin (never on the command line). It
logs one line per run to `logs/jobs.log`, exits non-zero on anything but
`200`, and calls `ALERT_COMMAND` from `deploy.conf` if set. Duplicate runs
are prevented by a per-job `flock` (a run still going makes the next one skip)
and by the per-environment port. While `MAINTENANCE` is set it skips.

Install the schedule (owner): `crontab -u sazejchytre deploy/cron/crontab.example`
after reviewing it, or the same lines in VPS Centrum's cron UI.

### Cutover from Vercel Cron

Exactly one scheduler per environment, ever:

1. Staging first: install only the staging lines, verify a run of each job in
   `logs/jobs.log` (trigger by hand:
   `cron/run-job.sh /srv/sazejchytre/staging sweep-lockouts`).
2. Production: in the same change window, disable the Vercel project's crons
   (or the Vercel deployment) **before** enabling the production lines here.
3. `vercel.json` is removed in a separate PR only after the owner has approved
   the replacement on staging (issue #9). It stays in this PR on purpose.

Both jobs are idempotent (a retention sweep and a retry of undelivered
documents), so an accidental double run is harmless, but the rule above keeps
it from happening at all.

## Backups

Nightly encrypted `pg_dump` of each environment's Neon branch to a private R2
bucket. Not executed against any real database in SC-009.

- **Source:** a read-only Neon role on the **direct** endpoint
  (`BACKUP_DATABASE_URL`), not the application's role. It needs `SELECT` on
  `public` and `auth`, including the D-025 evidence tables.
- **Format:** `pg_dump --format=custom --compress=6`.
- **Encryption:** `age` to the owner's public key. The VPS can write backups
  but cannot read them. The private key stays offline with the owner (and in
  a second sealed copy); losing it makes every backup useless, so its custody
  is part of the restore drill.
- **Transport:** streamed through a pipe (`pg_dump | age | rclone rcat`);
  plaintext never touches a disk. A manifest (`.manifest.json`) with the
  SHA-256 of the encrypted object, its size, tool and server versions is
  written next to it. `pipefail` makes a failed dump fail the run.
- **Storage:** bucket `sazejchytre-backups`, objects
  `<environment>/<UTC timestamp>.dump.age`. No public domain, no r2.dev. API
  token scoped to this bucket only, separate from the media and documents
  tokens.
- **Retention: 30 days**, enforced by the bucket, not by the script:
  - R2 object lifecycle rule: delete objects older than 30 days;
  - R2 bucket lock rule: objects cannot be deleted or overwritten for 30 days,
    so a stolen server token cannot destroy the history.
- **Monitoring:** `state/backup-last-ok` holds the last success; a failure
  calls `ALERT_COMMAND`. Alert if it is older than 26 hours.
- **Neon PITR** remains the first recovery tool; the dump is the independent
  copy outside Neon.

Setup (owner): create the bucket and its token in Cloudflare, the read-only
role in Neon, an age key pair on the owner's machine (`age-keygen -o
sazejchytre-backup.key`, keep the file offline, copy the printed public key),
then fill `/srv/sazejchytre/production/backup.env` from
`deploy/backup/backup.env.example` (mode 600) and run `backup/backup.sh
/srv/sazejchytre/production` once by hand before installing the cron line.

### Restore verification

On the owner's machine (has the private key and Docker), never on the VPS:

```bash
rclone copy r2:sazejchytre-backups/production/<stamp>.dump.age .
rclone copy r2:sazejchytre-backups/production/<stamp>.manifest.json .
bash deploy/backup/restore-verify.sh <stamp>.dump.age sazejchytre-backup.key \
     <stamp>.manifest.json ghcr.io/sazejchytre/sazejchytre-backup@sha256:<digest>
```

It checks the SHA-256 against the manifest, restores into its own throwaway
PostgreSQL on an internal Docker network (no published port, no internet;
it accepts no database URL, so it cannot touch a real database), and reports
schemas, migration count and last migration, table and trigger counts and row
counts of the key tables. `pg_cron` objects and missing Neon roles are the only
tolerated restore errors.

### Restore drill (before launch)

`restore-verify.sh` proves an archive is complete. The launch condition in
`docs/DEPLOYMENT.md` is stronger: restore last night's dump into a **new Neon
branch**, point **staging** at it, open the history and an invoice, record date
and duration in `docs/LAUNCH-CHECKLIST.md`. With D-025 in place, the drill also
exercises the recovery freeze on that branch (section 9), never on production.

## Capacity

D-004 accepted the VPS **on the condition that its capacity is measured**.
Three kinds of numbers below, never to be confused: measured locally,
measured on the VPS by the owner, and planning assumptions.

### Measured locally (2026-12-01, disposable Docker Desktop environment)

Images built from this branch, PostgreSQL 17 on tmpfs, placeholder
configuration, one application container limited to 768 MiB and **1 CPU**.
Not the VPS: the VPS has 2 vCPU shared with other workloads.

**Images and lifecycle**

| Measurement                                                 | Result                                            |
| ----------------------------------------------------------- | ------------------------------------------------- |
| Runtime image, uncompressed / compressed (download)         | 417–438 MB / ≈ 99 MiB; per-release layers ≈ 81 MB |
| Migrator image (pulled only for `--migrate`, removed after) | 1.53 GB / ≈ 266 MiB                               |
| Backup image                                                | 758 MB / ≈ 179 MiB                                |
| Time to healthy after start                                 | 3–9 s                                             |
| Idle memory after warm-up                                   | ≈ 130 MiB                                         |
| Graceful stop (SIGTERM, idle)                               | < 1 s                                             |

**Successful render, HTTP 200** (`deploy/smoke/synthetic-smoke.sh`): a
throwaway build whose operator identity is synthetic (the repository's
`operator.ts` and its validation are unchanged), a disposable fixture
database filled by the project's own `seed:tips` (15 synthetic tips, 19
events; `/historie` is a 133 kB page with 15 rows).

| Load (all answers 200 unless stated)              | Throughput, latency                                                              | Memory (`docker stats` max / cgroup peak)   | CPU               |
| ------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------- | ----------------- |
| `/historie` 300 requests, 10 concurrent           | 13.5 req/s, p50 0.70 s, p95 1.31 s                                               | 283 MiB                                     | ≈ 1 CPU saturated |
| `/historie` 1000 requests, 20 concurrent          | 17.1 req/s, p50 1.13 s, p95 1.63 s                                               | 320 MiB                                     | ≈ 1 CPU saturated |
| `/` 300 requests, 10 concurrent                   | 23.5 req/s, p95 0.78 s                                                           | 321 MiB                                     | ≈ 1 CPU saturated |
| `/tipy/<slug>` 300 requests, 10 concurrent        | 30.6 req/s, p95 0.55 s                                                           | 306 MiB; cgroup peak after all runs 351 MiB | ≈ 1 CPU saturated |
| Deploy overlap after the load                     | running ≈ 221 MiB + new ≈ 103 MiB                                                | —                                           | —                 |
| Limit 256 MiB (heap 160 MB), `/historie` 600 × 20 | 580 × 200, **20 failed**; one V8 heap exhaustion and restart, no kernel OOM kill | 229 MiB                                     | —                 |

Reading: rendering is **CPU-bound** (one CPU saturated at 13–17 history
pages per second); memory stays near 350 MiB at the peak, so the 768 MiB and
640 MiB limits leave room, and 256 MiB is too little. With 15 tips this
is a lower bound: a longer track record makes `/historie` heavier, and the
VPS's two vCPUs are shared.

**Error-path load test only, not capacity** (`deploy/smoke/smoke.sh`, empty
database, the image built from the repository as is): in a production build
`/` and `/historie` answer **HTTP 500** until the operator identity is filled
in (SC-015). These runs measured the data queries plus the error page:

| Error-path measurement (HTTP 500)          | Result                                                 |
| ------------------------------------------ | ------------------------------------------------------ |
| `/historie` 300 requests, 10 concurrent    | max ≈ 222 MiB, cgroup peak 237–239 MiB                 |
| Two containers at once                     | ≈ 156 + 104 MiB                                        |
| Limit 192 MiB, 300 requests, 20 concurrent | stayed up at ≈ 168 MiB, no OOM                         |
| Limit 128 MiB (heap 96 MB), 30 concurrent  | V8 heap exhausted, restarted twice, no kernel OOM kill |

**Still not measured:** the render with a realistic track-record size, and
anything on the VPS itself. Measure on staging after the first deploy, on
the server, through the loopback port (the proxy's basic-auth gate is then
not in the way), with no Node.js installed on the host:

```bash
docker run --rm --network host --memory 256m \
  -v "$PWD/deploy/smoke/load.mjs:/load.mjs:ro" \
  node:24-trixie-slim node /load.mjs http://127.0.0.1:12002/historie 300 10
docker stats --no-stream sazejchytre-staging-app-1
```

### VPS baseline, verified by the owner on the server

**Current baseline (after the upgrade and reboot, verified at OS level on
2026-12-01):** 2 vCPU, 7.8 GiB usable RAM with **5.7 GiB available** and
swap unused, **35 GiB disk available**.

Before the upgrade (for reference): 3.8 GiB RAM with 1.3 GiB available,
16 GB disk available.

These are the server **without** sazejchytre.cz. Its own consumption there
is not measured until the first staging deploy.

### Headroom against the configured limits

Limits: production 768 MiB, staging 640 MiB (provisional; the HTTP 200 peak
measured locally is ≈ 350 MiB with 15 synthetic tips).
"Left" is the server's available memory minus the limits, i.e. the worst
case where every container sits at its limit.

| Scenario (by limit, worst case)                 | Needs   | Before upgrade (1.3 GiB) | Verified baseline (5.7 GiB) |
| ----------------------------------------------- | ------- | ------------------------ | --------------------------- |
| Production alone                                | 768 MiB | fits, ≈ 0.5 GiB left     | fits, ≈ 4.9 GiB left        |
| Production + staging                            | 1.4 GiB | does not fit             | fits, ≈ 4.3 GiB left        |
| Production deploy overlap (old + new)           | 1.5 GiB | does not fit             | fits, ≈ 4.2 GiB left        |
| Both environments + a production deploy overlap | 2.1 GiB | does not fit             | fits, ≈ 3.6 GiB left        |
| + migrator during a migration (768 MiB limit)   | 2.9 GiB | does not fit             | fits, ≈ 2.8 GiB left        |

Disk: 35 GiB available against a worst case of a few GiB for this
deployment (below).

Disk per environment: the current image plus `KEEP_RELEASES` rollback images
share their base layers, so each additional release costs ≈ 81 MB; a
migration adds ≈ 1.5 GB for its duration; the backup image ≈ 0.8 GB once.
Logs are capped at 10 MB × 3–5 files per container. `deploy.sh` refuses to
pull with less than 3 GB free.

**Headroom conclusion (for `docs/LAUNCH-CHECKLIST.md`):** on the verified
upgraded server (5.7 GiB available, 35 GiB disk free), both environments, a
production deploy overlap and a migration fit together at their hard limits
with about 2.8 GiB of memory to spare, so capacity is not expected to block
the launch. That conclusion holds only once the first staging deploy has
confirmed sazejchytre.cz's own memory and CPU on the server; locally the
render is CPU-bound, so CPU, not memory, is the first limit to watch.

### Verification on the server (owner, read-only)

```bash
bash deploy/capacity/vps-capacity-check.sh 438 768 130
sudo EXISTING_PORTS="<ports of the other workloads>" \
  bash deploy/capacity/vps-network-check.sh 12001 12002
```

`vps-capacity-check.sh` reports RAM, swap, memory pressure, recent OOM
kills, top processes, disk (including Docker's root), Docker and Compose
versions, live container usage, log options, the two ports and a computed
headroom for the scenarios above. Run it once after the upgrade with the
existing workloads running, and once more after the first staging deploy,
with the staging container under the load command above. Both outputs name
the server's processes and services: keep them in the owner's private notes,
and put only the memory, disk and headroom figures into issue #9 and
`docs/LAUNCH-CHECKLIST.md`, with the one-sentence conclusion.

If the measured headroom is thin, the options for the owner are, in order of
cost: run staging only when needed (`docker compose stop`); lower the limits
toward the measured peak plus margin; `PREFLIGHT_CANDIDATE=0` (no overlap, a
few seconds of outage per deploy); rely on swap with the hard limits that
keep a single container from consuming it; a separate server.

## Monitoring

Free, no new service required (D-007 decides on paid ones):

- External uptime check on `https://sazejchytre.cz/healthz` and `/`, alert
  after 2 minutes down.
- `docker inspect -f '{{.State.Health.Status}}' sazejchytre-production-app-1`
  from cron, alert when not `healthy`.
- `logs/jobs.log` and `logs/backup.log`: alert on a `FAILED` line (the scripts
  already call `ALERT_COMMAND`).
- Disk above 85 %, `MemAvailable` below 10 %: one line each in the same cron
  check.
- D-025 observer health check (SC-023): stale heartbeat, failed job runs,
  unobserved records, recovery in progress, each its own exit code.

Logs: `docker logs` with rotation (json-file, 10 MB × 3–5 files per
container, compressed), so the application can never fill the disk with logs.

## Local verification

```bash
docker build --target runner   -t sazejchytre-web:smoke \
  --build-arg NEXT_PUBLIC_SERVER_URL=http://localhost:3999 \
  --build-arg NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_smoke_only_not_a_real_key_0000000 .
docker build --target migrator -t sazejchytre-web:smoke-migrator .
bash deploy/smoke/inspect-image.sh sazejchytre-web:smoke
bash deploy/smoke/smoke.sh            # contract checks; its load figures are ERROR-PATH only
bash deploy/smoke/synthetic-smoke.sh  # HTTP 200 render and load, synthetic operator and data
```

The smoke test uses a tmpfs PostgreSQL and placeholder configuration
(`deploy/smoke/smoke.env`), and removes everything it started.
`synthetic-smoke.sh` additionally builds a local, never-pushed image from a
throwaway copy of the source with a synthetic operator identity, and seeds a
disposable fixture database with the project's synthetic tips; see the
header of the script for why that keeps SC-015's validation intact.
