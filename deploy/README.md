# VPS deployment runbook (SC-009)

How sazejchytre.cz runs on the Váš Hosting VPS with Docker Compose, images
built in GitHub Actions. This file is the exact runbook; `docs/DEPLOYMENT.md`
holds the design and points here.

**Nothing in this runbook has been executed on the server.** Every server
step is done by the owner, or by someone the owner authorises for that step.
No agent connects to the VPS, installs software there, runs a migration
against a shared database or deploys. **Not production-ready:** see
[Open decisions and remaining assumptions](#open-decisions-and-remaining-assumptions).

## Contents

- [Files](#files)
- [Trust model](#trust-model)
- [How a release flows](#how-a-release-flows)
- [One-time setup: GitHub](#one-time-setup-github)
- [Production authorisation](#production-authorisation)
- [One-time setup: server](#one-time-setup-server)
- [Host isolation](#host-isolation)
- [Reverse proxy, TLS and private staging](#reverse-proxy-tls-and-private-staging)
- [Firewall assumptions](#firewall-assumptions)
- [Environment configuration](#environment-configuration)
- [Database roles](#database-roles)
- [Deploy, migrate, roll back](#deploy-migrate-roll-back)
- [Interrupted deploys](#interrupted-deploys)
- [Failed migration and recovery (D-025)](#failed-migration-and-recovery-d-025)
- [Administrator access](#administrator-access)
- [Scheduled jobs](#scheduled-jobs)
- [Backups](#backups)
- [Capacity](#capacity)
- [Monitoring](#monitoring)
- [Local verification](#local-verification)
- [Open decisions and remaining assumptions](#open-decisions-and-remaining-assumptions)

## Files

| Path                                    | Purpose                                                                                |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `Dockerfile`                            | `runner` (default): standalone Next.js server. `migrator`: one-off migrations.         |
| `.github/workflows/image.yml`           | Builds, attests and publishes a release. Deploys nothing.                              |
| `deploy/compose.yml`                    | One environment: `app` service and the `migrate` profile. Same file for both.          |
| `deploy/environments/*.conf`            | Non-secret settings per environment (project name, port, limits, trusted refs).        |
| `deploy/deploy.sh`                      | Verify, deploy, migrate, roll back, reconcile, stop for recovery, resume.              |
| `deploy/start-gate.sh`                  | First process of every container: refuses to start during a recovery freeze.           |
| `deploy/admin-placeholders.env`         | Settings that work nowhere, for the administrator command only.                        |
| `deploy/cron/run-job.sh`                | Runs one application job (replaces Vercel Cron).                                       |
| `deploy/cron/crontab.example`           | The schedule, both environments, including the monitor.                                |
| `deploy/backup/`                        | Tools image, nightly `backup.sh`, `restore-verify.sh`, `backup.env.example`.           |
| `deploy/monitor/check.sh`               | Read-only health and dead-man check (missed jobs and backups).                         |
| `deploy/capacity/vps-capacity-check.sh` | Read-only capacity check for the owner to run on the server.                           |
| `deploy/capacity/vps-network-check.sh`  | Read-only firewall listing and port-collision check.                                   |
| `deploy/smoke/`                         | Local disposable smoke tests (error path and synthetic HTTP 200) and image inspection. |
| `deploy/tests/`                         | Tests: stubs (`run.sh`, `hardening.sh`), `mutation.sh` (do they detect the defects?), real PostgreSQL and real containers (`*-integration.sh`). Run in CI. |

## Trust model

A **release** is three image digests (runner, migrator, tools) bound
together by a **signed release record**: a GitHub artifact attestation whose
subject is the runner digest and whose predicate names all three digests, the
source commit, the environment, the successful CI run and the publishing
workflow run. Every digest also carries SLSA build provenance.

`deploy.sh` accepts a release only if, verified with `gh attestation verify`:

1. the provenance of all three digests and the release record were signed by
   exactly `https://github.com/sazejchytre/sazejchytre-web/.github/workflows/image.yml@refs/heads/rebuild/v2`
   (OIDC issuer `token.actions.githubusercontent.com`, GitHub-hosted runner),
   for the source commit the tag names;
2. the record's environment, commit and runner digest match the tag and the
   digest the registry served;
3. the record's CI run is a completed, successful `.github/workflows/ci.yml`
   run for that exact commit (typecheck, lint, test, build, **audit**);
4. the publishing run is that workflow, on that ref and commit, completed;
5. **production only:** that run was a manual dispatch and GitHub recorded an
   approval of the `production` environment for it;
6. the image's environment and public-URL labels match (meaningful now that
   the digest itself is attested).

What this rests on (trust assumptions): GitHub and Sigstore's public-good
instance; the protection of `rebuild/v2` (PR, independent approval, CI,
up-to-date, squash only) — a change to `image.yml` that weakens these checks
can only arrive through that review; the GitHub environment settings; and the
server itself (whoever controls the deploy user can change `deploy.sh`, see
[Host isolation](#host-isolation)). A modified copy of `image.yml` on any
other branch can still push images to GHCR, but it cannot produce an
attestation with the trusted identity, so the server refuses them. Tags are
convenience pointers only; **GHCR does not enforce tag immutability**.

## How a release flows

```
push to rebuild/v2 ─► image.yml (staging env)          manual dispatch on rebuild/v2 (production env)
                       │                                 │  waits for the owner's approval
                       ▼                                 ▼
  1. environment protection in force (no admin bypass, branch policy; production: reviewers, no self-review)
  2. CI (ci.yml, push event) completed/success for exactly this commit — otherwise stop
  3. build runner, migrator, tools; push BY DIGEST (no tags yet)
  4. SLSA provenance for each digest; signed release record over all three
  5. tags last: <sha>-<env>-migrator, tools <sha>-<env>, runner <sha>-<env> (= release complete)

owner on the VPS:  ./deploy.sh verify <sha>-<env>   then   ./deploy.sh deploy <sha>-<env> --no-migrate
```

- A dispatch always builds the commit the run is for (the tip of
  `rebuild/v2`), so the attestation's source digest is the release commit.
- **One image per environment.** `NEXT_PUBLIC_*` values are inlined by
  `next build`; a staging release cannot serve production.
- **The CI gate blocks every release while `pnpm audit` fails.** Today it
  fails on the known `cross-spawn` advisory (PR #42): until that lands, no
  release can be published or deployed. Intended.
- **Partial publication** (a failure between push and tagging) leaves untagged
  digests and, at worst, component tags. The runner tag is set last; a run
  for the same commit refuses only when the runner tag exists (release
  complete). Re-run the workflow for the commit; nothing on the server uses an
  untagged or unattested digest.
- **No automatic deployment.** No SSH key, no server address in any workflow.
- **No secrets in images.** Build-only placeholders exist only on the build
  command line of the builder stage; `deploy/smoke/inspect-image.sh` fails if
  one is found in the runtime image. Build records and build summaries are
  not uploaded (`DOCKER_BUILD_RECORD_UPLOAD=false`).

## One-time setup: GitHub

Owner, in the repository settings (state on 2026-12-01: `rebuild/v2`
protected; admin bypass of environments disabled; production locked against
all refs; staging limited to `rebuild/v2`; reviewers and variables pending):

1. **`staging` environment:** deployment branches = `rebuild/v2` only;
   variables `NEXT_PUBLIC_SERVER_URL=https://staging.sazejchytre.cz` and
   `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_…`.
2. **`production` environment:** required reviewer = the owner, deployment
   branches = `rebuild/v2` (later `main`), administrator bypass off,
   variables `NEXT_PUBLIC_SERVER_URL=https://sazejchytre.cz` and the
   publishable key of the launch phase. The release job refuses to run if
   admin bypass is allowed, a reviewer is missing or another ref is permitted.
   See [Production authorisation](#production-authorisation).
3. **Packages:** `sazejchytre-web` and `sazejchytre-backup` appear on the
   first release. Public is fine (no secret inside); private needs a
   `read:packages` token on the server.
4. **A read-only token for the server:** a fine-grained token limited to this
   repository with **Actions: read** (CI and publishing runs, approvals) and
   attestation read access, stored as `/srv/sazejchytre/<env>/gh-token` (one
   line, mode 600, owned by the environment's user). `deploy.sh` reads only
   this file; a token from the environment or from `gh auth login` is not
   used. It cannot publish, approve or deploy anything.

## Production authorisation

A production release needs the owner's hand twice on GitHub and once on the
server. Nothing here unlocks an environment or changes a ruleset.

1. **Dispatch.** The owner starts the Image workflow on `rebuild/v2` for
   `production` and types the full commit SHA into `confirm_sha`. If the
   branch has moved since, the SHAs differ and the job refuses.
2. **Approve.** The run waits for the `production` environment's required
   reviewer, the owner. GitHub records the approval with the run;
   `deploy.sh` reads it and refuses a release without it.
3. **Deploy.** On the server: `./deploy.sh deploy <tag> … --confirm <tag>`.

**What this shows:** the owner decided to release exactly this commit, and its
CI run passed. **What it does not show:** that anyone else looked at it. The
project has one maintainer, so the person who dispatches also approves, and
GitHub's "prevent self-review" is not used: it would lock the environment for
good. The independent verdict is D-026's, recorded for the exact head commit
before the merge. No workflow checks it, and an authorisation never replaces it.

## One-time setup: server

**First, can the current server do it at all?** Everything below depends on
rootless Docker with cgroup v2 limits. These commands only read. Run them
before anything is installed, and stop if one answer differs:

```bash
stat -fc %T /sys/fs/cgroup                        # cgroup2fs
cat /sys/fs/cgroup/cgroup.controllers             # contains: cpu memory pids
cat /proc/sys/user/max_user_namespaces            # greater than 0
cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null   # 1, or no such file
cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null   # 0, or no such file
systemd-detect-virt                               # kvm (not lxc or openvz)
systemctl --version | head -n 1                   # 244 or newer
command -v newuidmap newgidmap || apt-cache policy uidmap | head -n 3    # installed, or installable
docker version --format '{{.Server.Version}}' 2>/dev/null                # 28.0 or newer, or installable
df -Pm /srv 2>/dev/null || df -Pm /               # at least 10 GB free
free -m                                           # recorded for the capacity decision
```

If the host says no to rootless Docker, the decision goes back to the owner
(separate infrastructure). There is no rootful fallback.

Owner, as root, after reading this section **and** [Host isolation](#host-isolation).
Nothing here has been run on the server. Requirements, all checked by
`deploy.sh` on every run: **Docker Engine ≥ 28.0**, **Docker Compose ≥ 2.24**,
rootless Docker with cgroup v2 delegation, the **GitHub CLI (`gh`)** with the
read-only token above, `curl`, `ss` (iproute2), `flock` (util-linux).

Server identifiers, the other workloads on it and their ports are kept out of
this public repository, as `docs/DEPLOYMENT.md` requires; they are in the
owner's private notes.

```bash
# 1. Packages for rootless Docker (the rootful daemon and its users are left as they are).
apt-get install docker-ce-rootless-extras uidmap slirp4netns dbus-user-session

# 2. cgroup v2 delegation, so memory/CPU/PID limits work for rootless containers.
mkdir -p /etc/systemd/system/user@.service.d
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' > /etc/systemd/system/user@.service.d/delegate.conf
systemctl daemon-reload

# 3. One Unix user per environment, NOT in the docker group, with its own subordinate ids.
for env in staging production; do
  adduser --disabled-password --gecos '' --home /srv/sazejchytre/$env sc-$env
  chmod 700 /srv/sazejchytre/$env
  loginctl enable-linger sc-$env
done
grep -E '^sc-(staging|production):' /etc/subuid /etc/subgid   # each needs its own range
```

Then **as each environment's user** (`machinectl shell sc-staging@` or a login
shell, so that `XDG_RUNTIME_DIR` is set), from a checkout of the reviewed
commit:

```bash
dockerd-rootless-setuptool.sh install            # per-user daemon, systemd --user unit
systemctl --user enable --now docker
export DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock
docker info --format '{{.SecurityOptions}} {{.CgroupVersion}} {{.MemoryLimit}}'   # must show name=rootless, 2, true

env=staging   # or production, as sc-production
d=/srv/sazejchytre/$env
install -m 600 deploy/compose.yml            $d/compose.yml
install -m 600 deploy/environments/$env.conf $d/deploy.conf    # DEPLOY_USER=sc-$env
install -m 700 deploy/deploy.sh              $d/deploy.sh
install -m 755 deploy/start-gate.sh          $d/start-gate.sh  # read inside the containers
install -m 600 deploy/admin-placeholders.env $d/admin-placeholders.env
install -m 600 /dev/null                     $d/gh-token       # then paste the read-only token
install -d -m 700 $d/cron $d/backup $d/monitor
install -m 700 deploy/cron/run-job.sh        $d/cron/run-job.sh
install -m 700 deploy/backup/backup.sh       $d/backup/backup.sh
install -m 700 deploy/monitor/check.sh       $d/monitor/check.sh
install -m 600 /dev/null                     $d/app.env      # runtime role only
# migrate.env (migration role) only while a migration runs; see "Database roles".
# backup.env (writer), backup-reader.env (reader), backup-signing.key,
# backup-allowed-signers: see "Backups".
```

Each user's crontab sets `DOCKER_HOST=unix:///run/user/<uid>/docker.sock`
and `XDG_RUNTIME_DIR=/run/user/<uid>` and holds only its own environment's
lines (`deploy/cron/crontab.example`).

Ports: **production `127.0.0.1:12001`, staging `127.0.0.1:12002`.** They
must not collide with the ports of the server's other workloads.
Availability is verified, not assumed, in two places: before the first
deploy by `sudo EXISTING_PORTS="<ports of the other workloads>" bash
deploy/capacity/vps-network-check.sh 12001 12002`, and on every deploy by
`deploy.sh` (the port must be free or held by this environment's own `app`).
Rootless port publishing (rootlesskit) binds the same loopback address; the
application then sees connections from rootlesskit's address, so the client
address must come from the reverse proxy's overwritten header (SC-018) — to
be verified on staging.

Compose project names are `sazejchytre-production` and
`sazejchytre-staging`. `deploy.sh` prunes only images of
`ghcr.io/sazejchytre/sazejchytre-web` labelled for its own environment that
are not a kept release; it never removes any other image. Each rootless
daemon has its own image store, so the two environments no longer share base
layers (≈ 0.5 GB more disk in total).

## Host isolation

**Architecture: one Unix user and one rootless Docker daemon per
environment** (F8). `deploy.sh` and `backup.sh` refuse to act unless:

- they run as `DEPLOY_USER` from `deploy.conf` (`sc-staging` / `sc-production`), never as root;
- that user is **not** in the rootful `docker` group (membership is root on the host);
- `DOCKER_HOST` is exactly the user's rootless socket `unix:///run/user/<uid>/docker.sock` (and the socket, if present, is owned by the user);
- the daemon reports `name=rootless` and cgroup v2 with memory, CPU-quota and PID limits available (otherwise `mem_limit`, `cpus`, `pids_limit` would be silently ignored);
- the environment directory is owned by the user with mode 700.

There is **no rootful fallback**: a host not set up this way cannot deploy.
`stop --recovery` sets the freeze before these checks, so a misconfigured
host stays frozen.

What this boundary gives: the staging user (or a compromised staging
container) cannot reach production's daemon, containers, environment files
or secrets, and neither can operators of the other workloads unless they are
root. What it does **not** give: protection from root on the host — anyone
in the rootful `docker` group of the other workloads is root and can read
everything. Moving staging to separate infrastructure remains the stronger
alternative if the hosting provider cannot support rootless Docker with
cgroup delegation (owner decision; private notes).

### What may run, and with which configuration

`deploy.sh` decides whether a release is genuine, so the caller's shell must
not be able to change the answer. It (and `backup.sh`):

- starts through `/bin/bash -p`, so no `BASH_ENV` and no inherited shell
  functions. **Run `./deploy.sh`, never `bash deploy.sh`**;
- replaces itself with a copy that has exactly five environment variables
  (an allowlist, checked against `/proc/self/environ`);
- uses a fixed `PATH` (`/usr/sbin:/usr/bin:/sbin:/bin`) and, before every
  operation except `stop --recovery` and `status`, checks that `gh`,
  `docker`, `flock`, `curl` and `ss`, and all directories above them, belong
  to root and are not writable by others. A per-user Docker CLI plugin is
  refused (it would run instead of the system's Compose);
- runs `gh` with an empty private configuration, for `github.com` only, and
  with the token from `gh-token`.

Limits. Whoever can write the deploy user's files, or can set variables that
act before the first line runs (`LD_PRELOAD`), already is that user. Root, the
system's CA store and the installed programs are trusted. `~/.docker/config.json`
is still read (registry login). `run-job.sh` and `check.sh` use the fixed
`PATH` only. `restore-verify.sh` runs on the owner's machine with the owner's
own `PATH`.

### Where database credentials can be seen

Two different questions, with different answers:

1. **Other users of the server, through the process list**
   (`/proc/<pid>/cmdline`): the database passwords used by `psql`, `pg_dump`,
   `pg_restore` and the role check are on **no** command line. They travel to
   the tools container on standard input and reach the programs through a
   mode-600 libpq passfile on the container's private tmpfs. They are not in
   the container's configuration (`docker inspect`) and in no process
   environment. Measured on the real processes in
   `deploy/tests/tools-integration.sh`.
2. **Whoever controls the environment's Docker daemon** (the environment's
   own Unix user, and root): can read everything, by entering the container or
   reading its memory and files. **Rootless Docker does not change that and is
   not meant to**; it separates staging's user from production's.

Still in the container's configuration, so visible to (2) and nobody else: the
application's and the migration's `DATABASE_URL` (the application reads its
environment, `app.env` / `migrate.env`), the R2 keys of the tools container,
and the random password of the disposable restore database. The files
themselves are mode 600 in a mode-700 directory.

As defence in depth, mount `/proc` with `hidepid=invisible` (owner, server
setup; not done by these scripts).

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

The approved model is this overwriting proxy (owner decision R18), and the
application reads it with `CLIENT_ORIGIN_SOURCE=overwriting-proxy` (SC-018). Do
not put Cloudflare's proxy in front of the domain: `$remote_addr` would then be a
Cloudflare address for every visitor. That needs a new owner decision.

**Before production, verify on staging (R18):**

1. The application port answers only on the loopback interface: a connection
   to port 12002 from outside the server is refused.
2. A request with invented `X-Real-IP` and `X-Forwarded-For` headers reaches
   the application with the visitor's real address in both.
3. Repeated sign-in attempts with a different invented address each time are
   still counted as one visitor and get limited.
4. With the two headers removed or made to disagree, a sign-in is refused, not
   counted under a shared address.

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
(every variable `src/lib/env.ts` validates) and fill real values.

**One grammar for every reader.** `app.env`, `migrate.env`, `backup.env` and
`deploy.conf` are read by `deploy.sh`, by Compose (`env_file`) and by `docker
run --env-file` (preflight). Their parsers disagree on quotes, `export`,
`KEY: value`, inline comments, `$` interpolation and whitespace, so
`deploy.sh` accepts only the subset on which all three agree, on **every**
command (deploy, rollback, reconcile, resume, migrate-status):

- `KEY=value`, one per line, key `[A-Z][A-Z0-9_]*`, LF line endings;
- no `export`, no quotes, no `$`, no backslash, no whitespace around `=` or
  at either end of the value, no `<space>#`, no duplicate key;
- blank lines and lines starting with `#` are comments.

A password containing `$` must be URL-encoded (`%24`) in a connection string.
In addition `deploy.sh` resolves the **effective** configuration with
`docker compose config` (without printing it) and, for staging, refuses any
live Stripe secret or publishable key and any `ACCOUNTING_PROVIDER` other
than `FAKE`. Files must be mode 600 and owned by the deploy user.

| Variable                                              | staging                                 | production                            |
| ----------------------------------------------------- | --------------------------------------- | ------------------------------------- |
| `DATABASE_URL`                                        | Neon **staging branch**, runtime role   | Neon production branch, runtime role  |
| `NEXT_PUBLIC_SERVER_URL`, `BETTER_AUTH_URL`           | `https://staging.sazejchytre.cz`        | `https://sazejchytre.cz`              |
| `STRIPE_*`                                            | `sk_test_` / `pk_test_` only (enforced) | test keys until payments are approved |
| `ACCOUNTING_PROVIDER`                                 | `FAKE` (enforced)                       | `FAKE` until Phase B                  |
| `R2_BUCKET`, `R2_DOCUMENTS_BUCKET`                    | staging buckets                         | production buckets                    |
| `PAYLOAD_SECRET`, `BETTER_AUTH_SECRET`, `CRON_SECRET` | own values                              | own values, never shared with staging |
| `LAUNCH_MODE` (after SC-017)                          | phase under test                        | `PRIVATE` until the launch checklist  |
| `CLIENT_ORIGIN_SOURCE` (after SC-018)                 | `overwriting-proxy`                     | `overwriting-proxy` (R18)             |

Generate secrets with `openssl rand -base64 48 | tr -d '\n'`. `CRON_SECRET`
must match `[A-Za-z0-9._~+/=-]+`. `app.env` must never contain a migration
or observer credential; `deploy.sh` refuses `MIGRATION_DATABASE_URL` or
`OBSERVER_DATABASE_URL` in it (D-025 section 8).

## Database roles

D-025 section 8: the runtime role cannot write or alter evidence, execute the
observer, use `pg_cron`, and — this deployment's part — it can never change
the schema or disable a trigger. Three roles per Neon branch:

| Role                      | Where its credential lives                                                          | May                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| runtime (`sc_runtime`)    | `app.env` `DATABASE_URL`                                                            | `SELECT/INSERT/UPDATE/DELETE` on the application's tables, nothing else |
| migration (`sc_migrator`) | `migrate.env` `DATABASE_URL`, present **only** while a migration runs, then removed | own the schema objects                                                  |
| observer                  | **nowhere on this server** (Neon `pg_cron`, SC-023)                                 | evidence only                                                           |

Create the runtime role **with SQL as the migration role**, not in the Neon
console (console-created roles join `neon_superuser`, which has `CREATEROLE`
and `BYPASSRLS`): `CREATE ROLE sc_runtime LOGIN PASSWORD '…' NOSUPERUSER
NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;` and grant only the table
privileges the application needs (as in `docs/DATABASE.md`, "Local fixture
database").

`deploy.sh` checks the roles with the release's verified tools image, on the
live database, before **every** deploy (runtime) and before every migration
(both): the runtime role has no superuser, createrole, createdb, replication
or bypassrls attribute, directly or inherited; owns no table, sequence,
function or schema (so it cannot `ALTER TABLE … DISABLE TRIGGER`); cannot
`CREATE` in the database or the schemas; cannot `TRUNCATE`; has no access to
the `cron` schema; and is not a member of the migration role; the migration
role is a different role on the same database and can change the schema.
`--migrate` **never falls back** to the runtime credential: without
`migrate.env` it refuses. Credentials reach the check through a temporary
mode-600 env file in `state/`, removed afterwards, never on a command line.

## Deploy, migrate, roll back

All commands as the deploy user in `/srv/sazejchytre/<environment>/`.

```bash
./deploy.sh status
./deploy.sh verify <sha>-staging                      # provenance, record, CI; changes nothing
./deploy.sh migrate-status <sha>-staging              # needs migrate.env
./deploy.sh deploy <sha>-staging --no-migrate
./deploy.sh deploy <sha>-staging --migrate --backward-compatible
```

Production additionally needs `--confirm` with the same tag; a production
migration needs `--backup-ref <production/<UTC stamp>>` naming a **signed**
backup of production no older than `MAX_BACKUP_AGE_MINUTES` (120), verified
against the owner's allowed signers (see [Backups](#backups)):

```bash
./deploy.sh deploy <sha>-production --no-migrate --confirm <sha>-production
./deploy.sh deploy <sha>-production --migrate --backward-compatible \
  --backup-ref production/20261201T014100Z --confirm <sha>-production
```

`deploy` takes the environment lock, then, stopping at the first failure:

1. refuses if MAINTENANCE is set, if `state/pending` exists or the running
   container is not the recorded release ([Interrupted deploys](#interrupted-deploys)),
   if a configuration file breaks the grammar or the staging rules, if the
   Docker Engine/Compose are too old, if less than 3 GB is free or the port
   is held by something else;
2. verifies the release ([Trust model](#trust-model)) and pins its digests;
3. checks the database roles; with `--migrate`, verifies `--backup-ref`
   (production), runs `migrate:status`, the migrations (forward only) and
   asserts afterwards that **no migration is pending** — a migration step that
   exits 0 without applying (e.g. a cancelled prompt) is refused;
4. **preflight:** the new image beside the running one with the same limits
   (memory, CPU, PIDs), no port, its own healthcheck;
5. writes `state/pending`, switches (SIGTERM, up to 30 s), requires health and
   a `200` from the loopback `/healthz`, then commits the release
   (`state/current`, `state/current-release`, `state/history`) and removes
   `state/pending`. On failure it switches back to the previous release.

MAINTENANCE is re-checked before the migration, the preflight, the switch and
the commit, so a recovery stop always wins.

`--backward-compatible` is mandatory with `--migrate`: the previous release
keeps serving against the migrated schema during preflight and switch and
remains the rollback target. A migration that breaks the previous release
needs a planned maintenance window outside this script.

**A deploy only moves forward.** Once a migration has run (or was attempted),
`deploy` accepts only commits that contain the commit it came from, as GitHub's
history says. Going back is always `rollback`.

**Rollback** changes the application image only, to a release this
environment **accepted** before (rejected or unfinished ones never count),
after re-verifying its provenance:

```bash
./deploy.sh rollback                                        # staging
./deploy.sh rollback --confirm <previous-tag>               # production
./deploy.sh rollback --to <repo@sha256:…> --confirm <tag>   # an older accepted release
```

What happened to the schema since the target was last accepted decides, from
`state/history`:

| Since then                                                                       | Rollback                                       |
| -------------------------------------------------------------------------------- | ---------------------------------------------- |
| no migration                                                                     | allowed                                        |
| migrations, each started while **the target itself** was running                 | allowed with `--schema-compatible`             |
| a migration started from any other release, or the history does not say from which | **refused**; no option changes that            |
| a completed recovery (`resume`)                                                  | **refused**, except to the resumed release     |

A migration is declared `--backward-compatible` with the release running at
that moment and with no other. So one step back is covered, two are not. A
stop, a resume, a rejected release or a returned reconcile never resets this,
and a failed migration counts, because part of it may have been applied. Where
rollback is refused: fix forward, or use the D-025 recovery procedure. There is
no down migration.

The switch is stop-then-start: a short outage (≈ 0.6 s measured) and, if a
client holds a keep-alive connection busy, the old container may take up to
the 30 s grace period to stop. Do not enable upstream keep-alive
(`proxy_http_version 1.1` + `keepalive`) towards the application in the
reverse proxy; nginx's default (HTTP/1.0, `Connection: close`) avoids it.

## Interrupted deploys

Every switch is preceded by `state/pending` (target digest, tag, previous
release, start time), written atomically. After an interruption at any point,
including `SIGKILL` or a dropped SSH session, `state/pending` remains and
every command except `status`, `stop --recovery` and `reconcile` refuses
until it is resolved. The same applies when the running container's image
differs from the recorded release.

```bash
./deploy.sh status
./deploy.sh reconcile --return-to-current     # switch back to the last accepted release
./deploy.sh reconcile --accept-pending        # keep the pending target: re-verified, must be the running image and healthy
```

The environment lock's descriptor is closed in every child process, so an
orphaned `docker compose` cannot keep holding it. Run long operations inside
`tmux` or `systemd-run --user --scope` anyway.

## Failed migration and recovery (D-025)

Production is recovered by Neon branching, instant restore or a verified
backup, **never by a destructive migration rollback** (D-025, owner decision
5). There is no "down" command anywhere in this deployment.

If `deploy --migrate` fails:

1. The new release was not started; the previous release still runs. Check
   `./deploy.sh status`.
2. Payload applies each pending migration in its own transaction: in a batch,
   **migrations before the failing one stay applied**; the failing one is
   rolled back. `./deploy.sh migrate-status <tag>` shows which.
3. If the schema is consistent with the running release, fix forward in a new
   PR. If it is not, it is a recovery.

Recovery (restore of a database), owner only:

```bash
./deploy.sh stop --recovery
```

**Guarantee:** once the freeze is set, nothing starts the application again
until `resume`: not a deploy that is already running, not a Docker client left
behind by a killed script, not the restart policy, a daemon restart or a
`docker start` by hand.

How. Every container (application, preflight candidate, migration) begins with
`start-gate.sh`. It compares the start token the container was created with to
the one in `state/gate/open` and exits if they differ or the file is missing.
The order of `stop --recovery`:

1. under a short lock that protects only file operations (`state/gate.lock`,
   never held across a Docker call): delete the token, then write MAINTENANCE
   with a new `freeze_id`. If this fails, the application is stopped anyway and
   the command fails loudly;
2. check the host isolation;
3. remove **every container that exists at this moment** and runs application
   code (application, candidate, administrator command), in whatever state
   Docker reports it, **without waiting for the environment lock**. Running
   ones first get up to 30 s to finish requests. The last log lines of each are
   kept in `logs/stopped-*.log`;
4. wait for the environment lock (900 s, or `--wait <seconds>`). With the
   lock: remove candidate and one-off containers, stop once more, record it.
   **If the lock is not released:** the command fails and says so, but the
   application is stopped and cannot come back. Run it again until it succeeds.

Why that is enough: a container created after step 1 refuses by itself. A start
that passed the gate before step 1 belongs to a container that exists by step
3, even if Docker has not reported it as running yet. Removing a container
waits for its start to finish and then kills it, so a slow host cannot let one
slip through. There is no waiting time to get right.

`resume` lifts the freeze **before** it starts the application, never after:

1. it checks the sign-off and the verifier's answer (below);
2. it writes a trial token and checks the release as a candidate, which
   publishes no port and serves nobody;
3. it replaces the token and removes MAINTENANCE in one step, and only for the
   `freeze_id` it began with: a second `stop --recovery` always wins;
4. it starts the application. If it is not healthy in service, it is stopped
   and frozen again under a new `freeze_id`, which needs a new sign-off.

Killed at any point before step 3, even with SIGKILL, the application has not
started and the freeze stands. A container created before the freeze, and the
candidate of step 2, never start again.

What this does **not** cover:

- If `stop --recovery` itself is killed after step 1, the application may still
  be running (it cannot be *re*started). Run it again.
- `resume` killed with SIGKILL during its step 2 leaves MAINTENANCE set and the
  gate open for the candidate. `status` shows it; `stop --recovery` closes it.
- A Docker client left over from before the freeze cannot start its release
  after a resume, but it can still replace the resumed container with one that
  refuses to start: an outage, not a wrong release. `reconcile` repairs it.
- When the lock is not released, a migration that was already running is left
  alone (killing it is a decision, not a side effect).
- The gate is bypassed by someone who deliberately writes the token file or
  starts the image with another entrypoint, i.e. the environment's own user.

From then on every deploy, rollback, reconcile, job and backup refuses or
skips.

Then the D-025 section 9 procedure: bar the runtime role and end its
sessions, freeze record writes, stop the observer writing evidence, restore
(Neon keeps the pre-restore branch), compare publication evidence with
published records, re-apply missing items verbatim, reconcile accounts,
subscriptions, payments and invoices (SC-027), publish the restore notice.

**Resume is fail-closed.** `./deploy.sh resume --signoff <file> --confirm
<current tag>` needs all of this:

1. **The sign-off**, plain `key=value` lines, each once: `restore_id`, `owner`,
   `environment`, `release` (the recorded tag), `freeze_id` (shown by
   `status`) and `reconciliation_report_sha256`. It answers for **one** freeze:
   every `stop --recovery` makes a new `freeze_id`, so an older sign-off is
   never accepted again. It is copied once; what is checked, verified and
   recorded is the same copy.
2. **The SC-027 reconciliation verifier**, an absolute path in
   `RECOVERY_RECONCILIATION_VERIFIER`: a regular file owned by root or the
   environment's user, writable by nobody else. It is called as

   ```
   <verifier> --environment <env> --release <tag> --freeze-id <id> --signoff <file>
   ```

   and must exit 0 **and** print, as its last line, exactly

   ```
   RECOVERY-VERIFIED environment=<env> release=<tag> freeze_id=<id> restore_id=<id> report_sha256=<sha256>
   ```

   A crash, silence, another freeze or anything after that line is a refusal.
   Among what it verifies (SC-027): at least one usable administrator, because
   the application does not start without one (SC-019) and the administrator
   command is refused during a freeze.

**Until SC-027 provides that verifier, `resume` always refuses, and there is no
supported way around it.** A staging environment can be rebuilt from nothing; a
production environment waits.

## Administrator access

One reviewed way to create the first administrator, check that one is usable,
verify a password and recover access. It runs the application's private command
(SC-019, `src/scripts/admin-access.ts`; its rules are in
`docs/DEPLOYMENT.md`, "First administrator") from the **verified** release.

```bash
./deploy.sh admin <tag> status
./deploy.sh admin <tag> init --email <address> --name <name>
./deploy.sh admin <tag> verify --email <address>
./deploy.sh admin <tag> recover --email <address>     # or --id <n>
```

Production needs `--confirm <tag>` for everything but `status`.

- **Password:** typed into the command's hidden prompt, or on standard input
  with `--password-stdin`. Never an argument: `deploy.sh` refuses one without
  repeating it. It is in no file, no log and no shell history.
- **Secrets:** the container gets `DATABASE_URL` (the runtime role) and
  `PAYLOAD_SECRET`. Every other setting is a placeholder that works nowhere.
- **Network:** the database and nothing else. The container sits on an internal
  network with no route out and no name resolution. A relay there forwards one
  host and one port, the database's, and holds no secret. TLS stays end to end.
- **Freeze:** refused during a recovery. It starts through the start gate and
  holds the environment lock; `stop --recovery` removes it like the application.

Exit status: 0 done and confirmed; otherwise the message says whether nothing
was changed or whether to run `status` first.

**First install.** The application does not start without a usable
administrator (exit 78), so the first deploy is rejected at the preflight. That
is the intended order:

1. `./deploy.sh deploy <tag> --migrate --backward-compatible …` applies the
   migrations and then reports `release rejected before the switch`;
2. `./deploy.sh admin <tag> init --email … --name …`;
3. `./deploy.sh deploy <tag> --no-migrate …`.

Test: `deploy/tests/admin-integration.sh`, with the real migrator image, a
real PostgreSQL and ordinary (not rootless) Docker. It needs the SC-019
command, so the image workflow runs it only once SC-019 is merged. Until then
it runs only locally, against a temporary merge with SC-019. Not verified:
rootless Docker on the server and the connection to Neon.

## Scheduled jobs

| Job                                   | Where it runs                 | What it is                                                       |
| ------------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| `sweep-lockouts`, daily 03:17 UTC     | VPS cron → `run-job.sh`       | Application job: HTTP route, bearer `CRON_SECRET`.               |
| `retry-document-delivery`, hourly :23 | VPS cron → `run-job.sh`       | Application job: HTTP route, bearer `CRON_SECRET`.               |
| nightly backup, 02:41 UTC             | VPS cron → `backup.sh`        | Operations job, read-only database role.                         |
| monitor, every 10 min                 | VPS cron → `monitor/check.sh` | Read-only health and dead-man check.                             |
| **D-025 publication observer**        | **`pg_cron` inside Neon**     | **Not an application job.** Independent evidence of commit time. |

**The observer is not scheduled, imitated or replaced by anything on this
server.** It runs as a Neon `pg_cron` job under the observer role, every 15
seconds, with no credential in the application's environment (SC-023).

Jobs and backups hold the environment lock **shared**; deploy, rollback,
reconcile, recovery stop and resume hold it **exclusively**. A job never
runs during a deploy or a recovery: it skips and logs it. MAINTENANCE is
checked after the lock. Duplicate runs of the same job are prevented by a
per-job `flock`. The bearer is read from `app.env` and passed to curl on
stdin, never on a command line. Each success is recorded in
`state/job-<name>-last-ok`; `monitor/check.sh` alerts when a job has not
**succeeded** within its window (it skipped, never ran or failed). Logs
rotate at ~5 MB (three generations).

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
  (`BACKUP_DATABASE_URL`), not the runtime or migration role. It needs
  `SELECT` on every schema the application uses (public, auth, the D-025
  evidence tables once they exist).
- **Consistency:** one exported `REPEATABLE READ` snapshot is held open while
  the inventory is taken and `pg_dump --snapshot` runs, so the manifest
  describes exactly the archive: migration head and count, every base table
  with its exact row count, every trigger with its enabled state.
- **Confidentiality:** `age` to the owner's public key. The server can write
  backups but not read them. The private key stays offline with the owner.
- **Authenticity (pending owner approval of the key model, F9):** the
  manifest (`<stamp>.manifest`) is signed with `ssh-keygen -Y sign` using a
  dedicated key `backup-signing.key` (mode 600, outside `backup.env`,
  handed to the container on stdin). The owner keeps the public key in an
  `allowed_signers` file under the principal `sazejchytre-backup-<environment>`
  and copies it to the server as `backup-allowed-signers` (used to verify
  `--backup-ref`). **A SHA-256 or `age` encryption alone proves nothing about
  who produced a backup**; the signature defeats a holder of the bucket token,
  not a holder of the server (who can sign).
- **Completeness:** upload order is archive, manifest, signature. Only an
  archive with a signed manifest is a backup. `list-incomplete` (reader)
  prints the keys of archives without a signed manifest and exits non-zero
  when there are any. What to do then: check `logs/backup.log` for the
  failed run, run a fresh backup, and leave the orphan alone (it is locked
  and expires with the lifecycle; it is never used for a restore because it
  has no signed manifest). `pipefail` makes a failed dump fail the run.
- **Bucket and endpoint:** one private bucket per environment whose name
  contains `-<environment>-` (e.g. `…-staging-backups`); the tools refuse a
  bucket of the other environment. The endpoint is never configured as a URL:
  it is built from `R2_BACKUP_ACCOUNT_ID` (32 lowercase hex) and
  `R2_BACKUP_JURISDICTION` (exactly `default` or `eu`; an `eu` bucket is only
  reachable through `https://<account>.eu.r2.cloudflarestorage.com`). Missing
  or malformed values fail before any transfer.
- **Two credentials, chosen by the command:** the **writer** pair (Object Read
  & Write, `backup.env`) is used only by `backup`; the **reader** pair (Object
  Read only, `backup-reader.env`) by `backup-ref-check`, `verify-archive`,
  `list-incomplete` and the restore download. A reader command never uses the
  writer pair, even if present; `backup.sh` refuses a `backup.env` that holds
  the reader pair, `deploy.sh` and `restore-verify.sh` refuse a reader file
  that holds the writer pair, and no restore container ever receives writer
  credentials.
- **No foreign rclone configuration:** the tools refuse any `RCLONE_*`
  variable in their environment. The only exception is the test remote of
  `deploy/tests` (a local directory: `SC_BACKUP_TEST_REMOTE=1` together with
  `RCLONE_CONFIG_BACKUP_TYPE=local`); `backup.sh` refuses `RCLONE_*` or
  `SC_BACKUP_TEST_*` both in `backup.env` and in its own inherited
  environment, so a production run cannot be switched to it.
- **Bucket lock is an external control** (SC-016: staging bucket in the `eu`
  jurisdiction, lock 30 days, lifecycle deletion after 35 days, abort
  incomplete multipart uploads after 1 day). Nothing in this deployment
  deletes backup objects or relies on a deletion failing. Anything uploaded
  stays for 30 days — restore drills must not upload large test files.
  Lock rules are changed only by the owner, in the dashboard, while no
  backup runs (a new rule also blocks completing an earlier multipart
  upload).
- **Image:** `BACKUP_IMAGE` in `backup.env` must be the tools digest of the
  currently deployed, verified release (`state/current-release`); otherwise
  `backup.sh` refuses. It skips while a deploy or a recovery holds the lock.
- **Retention and deletion protection (SC-016):** the staging bucket exists
  with the rules above; the production bucket is not created yet. A stolen
  server token cannot destroy or replace history inside the lock period.

Setup (owner): bucket and token in Cloudflare (SC-016), read-only role in
Neon, an age key pair and an Ed25519 signing key pair on the owner's machine:

```bash
age-keygen -o sazejchytre-backup.age                 # offline; prints the public key
ssh-keygen -t ed25519 -N '' -C sazejchytre-backup-production -f backup-signing.key
printf 'sazejchytre-backup-production namespaces="sazejchytre-backup" %s\n' \
  "$(cut -d' ' -f1,2 backup-signing.key.pub)" > allowed_signers
# server: backup-signing.key (600) and allowed_signers as backup-allowed-signers
# owner:  keep allowed_signers as the trust anchor for restore-verify.sh
```

### Restore verification

On the owner's machine (has the age private key and Docker), never on the VPS.
Download with the **reader** credentials (a `backup-reader.env` holding only
the reader pair, account, jurisdiction and bucket; ideally a reader token
with an expiry, made for the drill):

```bash
bash deploy/backup/restore-verify.sh --environment staging \
  --fetch staging/<stamp> --reader-env backup-reader.env \
  --identity sazejchytre-backup.age --signers allowed_signers \
  --tools-image ghcr.io/sazejchytre/sazejchytre-backup@sha256:<digest> \
  --expected-migration-head <newest migration of the deployed release>
```

(Files already downloaded can be given with `--archive`, `--manifest`,
`--signature` instead of `--fetch`.)

It refuses an unsigned or badly signed manifest, checks size and SHA-256,
restores into its own throwaway PostgreSQL (internal network, tmpfs,
bounded memory and CPU, no database URL accepted) and fails on **any**
difference from the signed inventory, a missing required table (payload,
auth: `user`, `session`, `account`, `verification`, `twoFactor`, tips), a
missing or disabled integrity trigger (the eight immutability and
credit-note triggers), a disabled trigger of any kind, or a migration head
other than expected. Once SC-023 has landed, set
`RESTORE_REQUIRED_D025_TABLES` to its evidence tables. `pg_cron` objects and
missing Neon roles are the only tolerated restore messages; policies or
grants that name such roles are therefore not reproduced locally.

### Archive verification and the independent verifier

`backup-ref-check` (used by `deploy.sh --backup-ref`) and `verify-archive`
verify a backup with the reader credentials only: the manifest signature
against the owner's allowed signers, the **real SHA-256 of the archive**
recomputed from its bytes in the bucket (a matching size alone is not
accepted), and the provider's `LastModified` of the manifest against the
time the host declared (15 minutes tolerance). The age limit of
`--backup-ref` is measured with the provider's clock, not the host's. rclone
reads it with `--use-server-modtime`; without that flag it would report the
`X-Amz-Meta-Mtime` metadata, which the uploader chooses. **Not yet verified
against real R2** (the tests use a local directory, where the two times are
the same): the first staging backup must show that a backdated upload is
refused.

The server signs its own backups, so these checks cannot detect a backup
host that is fully compromised. **Requirement (owner decision pending, not
provisioned): an independent verifier** — the "pull" model:

- runs outside this server, in an independently administered account, with
  its own read-only token and its own copy of the owner's allowed signers;
  nothing on the server can write to its log;
- after each expected backup window runs `verify-archive` for every new
  backup (signature, **recomputed SHA-256 of the archive**, provider times)
  and appends the printed record to a hash-chained log
  (`VERIFIER_PREV_RECORD_SHA256` = previous record's hash);
- alerts when no signed backup arrived in the window, a signature or hash
  fails, provider and declared times disagree, or an archive stays without a
  signed manifest for more than 24 hours;
- is itself watched by an **independent watchdog**: the verifier emits a
  heartbeat on every run, and something other than the verifier and other
  than this server (a dead-man service or the owner's scheduled check)
  alerts when the heartbeat is missing. A silent verifier must not look like
  a healthy one.

**E-mail is only a notification channel**, from the verifier as from the
server: it proves nothing about integrity, is not guaranteed to arrive, and
a compromised host can send anything. After a host compromise at time T,
only backups recorded by the verifier before T are trusted for a restore.

### Restore drill (before launch)

`restore-verify.sh` proves an archive is complete. The launch condition in
`docs/DEPLOYMENT.md` is stronger: restore last night's dump into a **new Neon
branch**, point **staging** at it, open the history and an invoice, record date
and duration in `docs/LAUNCH-CHECKLIST.md`. With D-025 in place, the drill also
exercises the recovery freeze on that branch (section 9), never on production.

## Capacity

D-004 accepted the VPS on the condition that its capacity is measured.
**Production capacity is NOT accepted.** The earlier conclusion of this
runbook ("capacity is not expected to block the launch") was based on a
15-tip dataset and is withdrawn.

### What limits capacity: the history page

`/historie` loads every settled tip and renders every row on each (dynamic)
request, so CPU time and memory grow linearly with the track record.
Independent measurements (local Docker Desktop, HTTP 200 path, synthetic
operator and data, 768 MiB / heap 448 MB / 1 CPU — not the VPS):

| Track record | Load                        | Result                                         |
| ------------ | --------------------------- | ---------------------------------------------- |
| 15 tips      | 300 requests, 10 concurrent | 33 req/s, p95 0.54 s, peak ≈ 377 MiB           |
| 510 tips     | 150 requests, 10 concurrent | 3.3 req/s, p95 4.6 s, peak ≈ 509 MiB           |
| 1500 tips    | single request              | 1.56 s, 3.9 MB page, 1401 rows                 |
| 1500 tips    | 1–5 concurrent              | ≈ 1 req/s, peak ≈ 530 MiB                      |
| 1500 tips    | 60 requests, 10 concurrent  | **50 failed; container OOM-killed at 768 MiB** |

Raising memory limits does not fix this; the page's cost per request does.
That is application work owned by SC-024 / SC-007 (performance handoff given
to them separately), not a deployment setting.

**Acceptance gate before production:** `SYNTH_TIPS=1500 CAPACITY_GATE=1 bash
deploy/smoke/synthetic-smoke.sh` must pass — every `/historie` request HTTP
200 at 10 concurrent clients, no OOM kill and no restart, at the limits of
`deploy/compose.yml` — and the same measurement must then be repeated on
staging on the VPS. Until both pass, production capacity is unproven.

### Images and lifecycle (local)

| Measurement                                      | Result                                            |
| ------------------------------------------------ | ------------------------------------------------- |
| Runtime image, uncompressed / compressed         | 417–438 MB / ≈ 99 MiB; per-release layers ≈ 81 MB |
| Migrator image (pulled only for `--migrate`)     | 1.53 GB / ≈ 266 MiB                               |
| Tools image                                      | ≈ 0.76 GB / ≈ 179 MiB                             |
| Time to healthy / idle memory                    | 3–9 s / ≈ 130 MiB                                 |
| Two containers at once (deploy overlap, 15 tips) | ≈ 221 + 103 MiB                                   |

`deploy/smoke/smoke.sh` measures only the **error path** (HTTP 500 until
SC-015): its load figures are not capacity.

### VPS baseline, verified by the owner on the server

**After the upgrade (verified at OS level on 2026-12-01):** 2 vCPU,
7.8 GiB usable RAM with 5.7 GiB available, swap unused, 35 GiB disk
available — the server **without** sazejchytre.cz. Limits: production
768 MiB / 1.5 CPU, staging 640 MiB / 1.0 CPU, preflight candidate and
migrator 768 MiB / 1.0 CPU each. Memory-wise both environments, a deploy
overlap and a migration fit at their limits (≈ 2.9 GiB of 5.7 GiB); **CPU
does not**: the caps add up to more than the 2 shared vCPUs, and the history
render is CPU-bound. That is acceptable only after the capacity gate above.

### Verification on the server (owner, read-only)

```bash
bash deploy/capacity/vps-capacity-check.sh 438 768 130
sudo EXISTING_PORTS="<ports of the other workloads>" \
  bash deploy/capacity/vps-network-check.sh 12001 12002
```

Both outputs name the server's processes and services: keep them in the
owner's private notes; only memory, disk and headroom figures go into issue
#9 and `docs/LAUNCH-CHECKLIST.md`.

## Monitoring

`monitor/check.sh` (cron, every 10 minutes; read-only) alerts through
`ALERT_COMMAND` when the app container is not healthy, an unfinished
transition is older than 30 minutes, `sweep-lockouts` has not succeeded in
26 h, `retry-document-delivery` in 2 h, the backup in 26 h, the disk is
above 85 % or `MemAvailable` below 10 %. Also wanted: an external uptime check
on `https://sazejchytre.cz/healthz` and `/`, and the D-025 observer health
check (SC-023).

Logs: container logs json-file with rotation (10 MB × 3–5, compressed);
`deploy.log`, `logs/jobs.log` and `logs/backup.log` rotate at ~5 MB.

## Local verification

```bash
bash deploy/tests/run.sh                               # deploy/jobs/backup regression tests (Docker or --inside on Linux)
bash deploy/tests/tools-integration.sh <tools image> <migrator image>  # roles, signed backup, restore checks on a real PostgreSQL
bash deploy/tests/gate-integration.sh <runner image> <migrator image>  # start gate and stop on real containers
bash deploy/tests/admin-integration.sh <migrator image>                # administrator command, its network and secrets
docker build --target runner -t sazejchytre-web:smoke \
  --build-arg NEXT_PUBLIC_SERVER_URL=http://localhost:3999 \
  --build-arg NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_smoke_only_not_a_real_key_0000000 .
docker build --target migrator -t sazejchytre-web:smoke-migrator .
bash deploy/smoke/inspect-image.sh sazejchytre-web:smoke
bash deploy/smoke/smoke.sh                             # contract checks; load figures are ERROR PATH only
SYNTH_TIPS=1500 CAPACITY_GATE=1 bash deploy/smoke/synthetic-smoke.sh   # HTTP 200 render, capacity gate
```

The regression tests run in the pull-request check of `image.yml` with stub
`docker` and `gh` (`deploy/tests/stubs`); they exercise the control flow,
not GitHub's or Sigstore's cryptography, which only a real release on
staging can show. `tools-integration.sh` runs the tools image against a
disposable PostgreSQL migrated by the migrator image: role separation,
snapshot-consistent signed backups, restore verification and its negative
controls (unsigned, wrong signer, tampered, forged, edited inventory,
disabled integrity trigger), and the `migrate:status` verdict on real
Payload output. Both run in the pull-request check.

## Open decisions and remaining assumptions

- **Host isolation (F8):** rootless Docker per environment user is
  implemented in the scripts and required (no rootful fallback). Setting it up
  on the server (packages, cgroup delegation, users) is an owner action, and
  whether the hosting provider supports it is unverified; separate
  infrastructure for staging remains the alternative.
- **Backup signing key model (F9):** implemented, pending owner approval.
- **Independent backup verifier (D3) and its watchdog:** required, designed,
  not provisioned (owner decision); `verify-archive` is its verification core.
- **Production backup bucket and backup tokens:** SC-016; the staging bucket
  exists.
- **Recovery resume:** fail-closed until SC-027 provides the reconciliation
  verifier.
- **Capacity:** not accepted; history rendering is O(n) (SC-024 / SC-007).
- **CI gate:** no release while `pnpm audit` fails (PR #42).
- **Never exercised for real yet:** attestation creation and verification
  against GitHub/Sigstore, GHCR publication, `gh` on the server, rootless
  Docker on the server, the role check against Neon, R2 with real tokens
  (jurisdiction endpoint, token scopes, lock). The first staging release and
  the SC-016 staging smoke tests must show each.
- **Trust anchors:** GitHub, Sigstore public-good, the protection of
  `rebuild/v2` and of the environments, the integrity of each environment's
  Unix user, and root on the host.
- **Database TLS:** the templates use `sslmode=require` (encrypted, server
  certificate not verified). `sslmode=verify-full&sslrootcert=system` would
  also authenticate Neon; it needs a check that the images' CA bundle and
  libpq version support it (owner decision, then one test against Neon).
- **`restore-verify.sh --tools-image`** accepts any image the owner names on
  their own machine; use the digest from `state/current-release`.
