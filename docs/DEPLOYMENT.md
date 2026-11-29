# Deployment

Target: self-managed VPS at Váš Hosting. Vercel is no longer the target;
`vercel.json` stays until the VPS cron replacement is live, then it is
removed in the same PR that adds the replacement.

**Nothing in this document has been executed on any server.** No agent
installs software, runs migrations or deploys to production without explicit
product-owner approval.

## The server (chosen in D-004, capacity check pending)

Production runs on the existing VPS. The concrete server (hostname, address,
plan, other workloads) is kept out of this public repository and recorded in
the operator's private notes. What matters for the design, observed read-only
on 2026-11-27:

- **Small, shared VPS.** 4 GB RAM, most of it already in use by another
  workload, managed through the hosting provider's VPS Centrum panel.
- **Do not build images on the server.** `next build` for this application
  needs more memory than is free. Build in GitHub Actions, push to GHCR, pull
  on the server.
- **Memory is the bottleneck, and the capacity check is a launch condition.**
  D-004 accepted this server on the condition that SC-009 measures real
  headroom rather than assuming it. Required measurements, recorded in
  `docs/LAUNCH-CHECKLIST.md` with numbers: resident memory of the application
  container at rest and under a short load test of the history page; free
  memory on the host with both workloads running; what happens when the
  container hits its memory limit; and whether a deploy, which runs the old
  and the new container briefly together, fits. If headroom is thin, the
  options are a hard memory limit plus swap, fewer server workers, a RAM
  upgrade, or a separate server, and that choice goes back to the owner with
  the numbers.
- **Coolify is not recommended here.** It expects to own Docker, ports 80/443
  and its own proxy, which conflicts with VPS Centrum and the existing
  workload. Use Docker Compose bound to `127.0.0.1`, with VPS Centrum's web
  server as the public reverse proxy and TLS. Verify that this pattern works
  in VPS Centrum before relying on it (SC-009).

## Target layout

```
GitHub Actions ── build image (linux/amd64, node:24-slim, output standalone)
      │            tag: ghcr.io/sazejchytre/sazejchytre-web:<sha>
      ▼
VPS: /srv/sazejchytre/{staging,production}/
      compose.yml        app service, restart: unless-stopped, healthcheck /healthz,
                         127.0.0.1:<port>:3000, mem_limit, read-only fs where possible
      .env               chmod 600, owned by the deploy user, never in git
      deploy.sh          pull <sha>, run migrations (approved only), up -d, wait for /healthz,
                         keep previous tag for rollback
VPS Centrum: domain/subdomain → reverse proxy to 127.0.0.1:<port>, Let's Encrypt TLS
      staging.sazejchytre.cz  → staging port
      sazejchytre.cz          → production port
Database: Neon, one branch per environment (production, staging). Never share.
```

### Build-time vs run-time variables

`NEXT_PUBLIC_SERVER_URL` and `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` are inlined
at build time, so staging and production need separate image builds (build
args) or the same values. Everything in `src/lib/env.ts` is read at run time
from `.env`.

### Required variables (from `src/lib/env.ts`, `src/lib/env.public.ts`)

`DATABASE_URL`, `PAYLOAD_SECRET`, `NEXT_PUBLIC_SERVER_URL`,
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`,
`R2_DOCUMENTS_BUCKET`, `R2_PUBLIC_BASE_URL`, `UPSTASH_REDIS_REST_URL`,
`UPSTASH_REDIS_REST_TOKEN`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
`RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `STRIPE_SECRET_KEY`,
`STRIPE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`,
`STRIPE_WEBHOOK_SECRET`, `CRON_SECRET`, `FAKTUROID_CLIENT_ID`,
`FAKTUROID_CLIENT_SECRET`, `FAKTUROID_SLUG`, `FAKTUROID_USER_AGENT`,
`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `ECOMAIL_API_KEY`,
`ECOMAIL_LIST_ID`. Defaults exist for `NODE_ENV`, `BILLING_PROVIDER`
(STRIPE), `ACCOUNTING_PROVIDER` (FAKE), `SUPPORTED_BILLING_COUNTRIES` (CZ).

Phase A (no payments) still needs Stripe variables to boot: use `sk_test_` /
`pk_test_` keys and keep `ACCOUNTING_PROVIDER=FAKE` until Phase B.

## Cron replacement for `vercel.json`

| Route                               | Schedule (UTC) | Replacement                                                                                                                                         |
| ----------------------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/cron/sweep-lockouts`          | `17 3 * * *`   | VPS Centrum cron (or a tiny scheduler container) running `curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/sweep-lockouts` |
| `/api/cron/retry-document-delivery` | `23 * * * *`   | same pattern                                                                                                                                        |

Routes already authorise by bearer only, so no code change is required.
Cron output goes to a log file; a failed run must alert (see Monitoring).

## Reverse proxy and client IP

The proxy must pass the real client address in headers it **overwrites**
rather than appends (`X-Real-IP $remote_addr`, and `X-Forwarded-For
$remote_addr`). How the application consumes them is in scope of SC-004 and
must be verified on staging before production. If Cloudflare proxies the
domain, restrict origin access to Cloudflare's address ranges.

## Health, monitoring, restart

- Docker healthcheck on `/healthz` (returns 503 when the DB is unreachable).
- `restart: unless-stopped`.
- External uptime monitor on `/healthz` and `/` for production (free tier of
  any uptime service; choice is D-007 if paid).
- Alert on: health down for 2 minutes, cron failure, disk above 85 %, memory
  above 90 %.
- Application errors: stdout logs via `docker logs` with rotation
  (`max-size`, `max-file`). Error tracking service is optional, D-007.

## Migrations in production

1. Product owner approves the release.
2. Take a Neon restore point (or confirm PITR window) and run the nightly
   dump job once manually.
3. `pnpm migrate:status` against production, review the pending list.
4. Run `pnpm migrate` (then `pnpm auth:migrate` if better-auth changed) from
   the new image as a one-off container.
5. Start the new app container, wait for `/healthz` 200. On a database without
   a usable administrator the container does not become healthy: it exits
   with code 78 and logs `[admin-presence] Refusing to start`. That is the
   intended state of a fresh install; follow "First administrator" below.

## First administrator (private initialization and recovery)

A production server runs only while at least one **usable administrator**
exists. Every user in Payload's `users` collection is a full administrator.

### What "usable" means

An account is usable when it has a well-formed email, a stored password salt
and hash, a **valid lockout state** (below), **and** a credential binding that
matches them. A binding is a digest of the account id, salt and hash, kept in
Payload's internal key-value table (`payload_kv`, no API access).

A binding is written only inside a transaction that holds the account's row
lock, after all of these hold:

- the password meets the administrator password policy (below);
- the application has checked the password itself (PBKDF2, as Payload stores
  it) against exactly the salt and hash being bound, not only Payload;
- for a sign-in: the committed credential is still the one Payload
  authenticated. A password change, reset or recovery that commits while a
  sign-in is in flight makes that sign-in fail with 409, so a sign-in with an
  old password can never write the old credential back and bind it;
- the write is conditional on that salt and hash and affects exactly one row;
  if not, the whole operation fails.

This happens on a successful sign-in, a password reset, a password change
through Payload (panel or REST: re-verified with Payload's sign-in in the
same transaction, or the change does not commit) and in the private command.

Any other change to the salt or hash (SQL, a corrupted or partial restore, a
hand-edited row) no longer matches the binding, so the account stops
counting. A binding proves the stored credential accepted a password and has
not changed since; **it does not prove anyone still knows that password.**

A temporarily locked account (5 failed sign-ins, 10 minutes) **stays usable**
and does not stop the server: the lock expires by itself, and treating it as
absence would let anyone stop the site by failing to sign in. Locks are
logged separately (`[admin-presence] … temporarily locked out`). A lock that
Payload cannot have set is **not** temporary and the account is not usable:
one ending more than one lock period (10 minutes, plus 60 s allowance for
clock difference) from now, or a missing or negative failure count (which
would stop or delay locking). Such an account also cannot keep another one
from being removed. `recover` resets it.

**Password policy.** Every administrator password, wherever it is set
(private command, panel, REST, Local API, password reset), has at least 16
characters, at most 200, is not whitespace only and is not on the
common-password list. A password Payload's reset would accept but its sign-in
input refuses (for example three spaces) is refused before anything is
written. Outside explicit development, a sign-in with a password below the
policy is refused (409); under `next dev` it signs in without a binding.

**Concurrent changes.** Payload's account operations (update, token
refresh, logout, password reset, sign-in) read and rewrite the account row.
To keep concurrent changes to one account consistent, the hooks lock the row
before Payload reads it in every operation that reads inside its own
transaction; a sign-in is checked against the committed credential instead
(above). Each of these transactions also carries a 10 s statement and 5 s
lock-wait limit set in the database.

### What the application enforces

| Situation                                                                                                        | Result                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server starts with no usable administrator (fresh install, empty restore, wrong database, corrupted credentials) | `next start` exits with code **78** before serving any request. Log: `[admin-presence] Refusing to start: …`                                                 |
| Server running; no usable administrator remains (any route: SQL, restore, database replaced)                     | Process exits with code 78 within **8 s** of the change, while the database answers. Log: `[admin-presence] Stopping the server: …`                          |
| Server running; database unreachable, locked or too slow                                                         | Process exits with code 78 at most **15 s** after the start of the last check that confirmed a usable administrator                                          |
| Removing the last usable administrator in the panel or through the REST API                                      | Refused with 409, in every environment                                                                                                                       |
| Bulk delete that includes every usable administrator                                                             | Payload deletes and commits every other matching record; the one that would remove the last usable administrator is kept and reported in `errors` (HTTP 400) |
| Creating a user without being a signed-in administrator, outside explicit development                            | Refused with 403, whichever route the request comes through. A missing or unknown `NODE_ENV` gets these rules too                                            |
| Changing the password of an account that is locked out                                                           | Refused with 409 (the new password cannot be verified while locked); use `recover`                                                                           |
| Setting a password below the policy (create, change, reset)                                                      | Refused with 400 on the `password` field; nothing is written                                                                                                 |
| A sign-in that races a password change, reset or recovery of the same account                                    | The sign-in is refused with 409 and rolls back; the change stands                                                                                            |
| `next dev` (`NODE_ENV=development` exactly)                                                                      | Presence is not enforced, and Payload's own setup flow works on a fresh local database (with a password that meets the policy). The other rules still apply  |

**Timing.** All durations are measured on a monotonic clock
(`performance.now()`); changing the system clock in either direction does
not move any bound. A check starts every 5 s (start to start). Each check has a hard
3 s deadline covering connection and query; the query also carries a 2.5 s
server-side statement and lock timeout. A check that misses its deadline is
abandoned and its connection destroyed, so checks never overlap or pile up.
A separate watchdog timer (every 250 ms) stops the server between 14.5 s and
15 s after the last confirmation (the extra 250 ms absorbs a late timer); it does not wait for any check, so a hung database
cannot hold it off. Nothing is cached between checks. Measured locally: see
the PR for SC-019. **Limit:** both timers run on the Node.js event loop. If
the loop is blocked by a long synchronous task, they fire late by that much;
a blocked loop serves no requests either, and Node runs due timers before it
reads new connections.

**Connection overhead.** The check keeps one connection of its own
(`application_name = sazejchytre-admin-presence`), reused across checks, and
sends one short round trip every 5 s. The limits are set with `SET LOCAL`
inside the probe's transaction, which is safe behind a transaction-mode
connection pooler. Querying every 5 s keeps a scale-to-zero database compute
awake.

With `restart: unless-stopped` a stopped container is restarted and runs the
boot check again, so it keeps refusing until an administrator is usable.

### The private command

`src/scripts/admin-access.ts` runs from a shell on the server, with the web
application running or stopped. It is not reachable over HTTP and does not
use email. Each command is **one database transaction** under the same lock
as the panel, in every environment: it completes or leaves nothing behind.
After any interruption (Ctrl-C, a killed container, a lost connection) simply
run it again.

**Confirmed outcome.** The command does not rely on the database adapter's
commit result. It records its transaction id, asks PostgreSQL afterwards
whether that transaction committed (`pg_xact_status`), and then reads back, in one
statement, that exactly the account it changed is usable with exactly the
binding it wrote. Only then does it print success. The transaction carries a
10 s statement and 5 s lock-wait limit enforced by the database, and the
whole run a 60 s deadline: when it passes, the process exits and the
database rolls back the open transaction of the closed connection, so
nothing can be written afterwards.

| Command                                                                  | What it does                                                                                                                                 |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                                                 | Per account id: `usable`, `unbound`, `stale`, `no-credential` or `invalid-lock`, and whether it is temporarily locked. Prints no credentials |
| `init --email <a> --name <n>`                                            | Creates the first administrator, only while no usable one exists, and verifies it                                                            |
| `verify --email <a>`                                                     | Verifies the current password of an existing account and binds it (for example an account created before this rule existed)                  |
| `recover --email <a>` or `recover --id <n> [--email <new>] [--name <n>]` | Sets a new password on an existing account in any state, clears its lockout and reset token, revokes all its sessions, verifies and binds it |

Passwords come from a hidden prompt (asked twice when a new one is set), or
from standard input with `--password-stdin`; never from an argument or a
variable. A new password needs at least 16 characters and is checked against
the common-password list. The command prints no password, salt, hash, token
or connection string, and reduces database errors to their class and
SQLSTATE. Exit codes: 0 done and confirmed · 2 refused · 3 refused because
the account is temporarily locked out · 1 other error, including a commit
the database rolled back · 4 the outcome could not be confirmed (the commit
did not answer, or the account was changed by something else right after
the commit): run `status`. In every case except 4, nothing was changed.

Recovery needs shell access to the server and the database credentials;
that is the trust boundary. It adds no HTTP route and does not bypass the
public sign-in lockout. Failed `verify` attempts count towards the lockout
like any failed sign-in.

### Procedure: fresh install

Run this **before the host is reachable from the internet**, from the same
one-off tooling container used for migrations (it needs the source tree and
`tsx`, as `pnpm migrate` does; SC-009 defines the image and the service name,
written `tools` here):

1. ```bash
   cd /srv/sazejchytre/production
   docker compose run --rm -it tools \
     node --no-deprecation --import tsx src/scripts/admin-access.ts \
       init --email 'owner@example.cz' --name 'Owner Name'
   ```

   Locally, against a disposable database:

   ```bash
   node --env-file-if-exists=.env --no-deprecation --import tsx \
     src/scripts/admin-access.ts init --email 'owner@example.test' --name 'Owner'
   ```

2. Check the first line names the database you expect. Expected output:

   ```
   admin-access: database "<name>"
   admin-access: administrator created (id <n>)
   admin-access: password verified with Payload sign-in and checked independently; credential bound; commit confirmed
   admin-access: usable administrators: 1
   ```

3. Start the application container. The log shows
   `[admin-presence] usable administrator present; checking every 5 s` and
   `/healthz` answers 200.
4. Sign in at `/admin` through the access path restricted to the operator
   (SC-009). Record the date and the output of step 2, without the email
   address, in the private tracker.

Further administrators are created by a signed-in administrator in the panel.

### Procedure: restore, damaged or inaccessible account

Bindings are rows in `payload_kv`, so a full dump and restore carries them
with the accounts. If the server stops with code 78 after a restore, or an
administrator cannot sign in:

1. Keep the host closed. Run `status` to see each account's state.
2. If the password is known and the account is `unbound`: `verify`.
3. Otherwise (`stale`, `no-credential`, `invalid-lock`, forgotten
   password, lockout that cannot wait): `recover`. It revokes every session
   and pending reset token of that account.
4. If a command exits with 4, run `status` before anything else.
5. Start the container again and check the log line from step 3 above.

`init` refuses while any usable administrator exists and never reuses an
existing account; damaged accounts are repaired with `recover`. Payload's
"forgot password" email is not a recovery route here: no email adapter is
configured for administrators.

### Remaining limitations

- A binding is evidence about the stored credential, not about who knows the
  password. A second factor is SC-026 (D-015); its verification sign-ins
  inside the commands above discard their sessions in the same transaction
  and issue nothing to the caller.
- The bounds hold while the event loop is responsive (see "Timing").
- The independent password check follows Payload 3.90's storage format. If
  an upgrade changes it, sign-ins stop binding (the DB suite fails) instead
  of binding anything unchecked.
- Each administrator sign-in opens one short-lived extra connection to read
  the committed credential, and computes the password hash once more.
- Not yet run on the VPS. The `docker compose run … tools` wrapper assumes the
  tooling image SC-009 defines; the restart loop depends on the compose
  restart policy.

## Backups and restore

- Neon point-in-time restore (plan-dependent window).
- Nightly `pg_dump --format=custom` from a one-off container to a private R2
  bucket, 30 days retention.
- R2 documents bucket: enable object versioning or a daily copy.
- **Restore drill before launch:** restore last night's dump into a new Neon
  branch, point staging at it, open history and an invoice. Record the date
  and duration in `docs/LAUNCH-CHECKLIST.md`. The staging server starts only
  if the restored data contains a usable administrator (see "First
  administrator").

## Rollback

`deploy.sh rollback` starts the previous image tag. Migrations are
forward-only; a release with a migration that is not backwards compatible
must say so in its PR and needs a restore plan instead of a tag rollback.

## Secrets

Production secrets live only in the server's `.env` (mode 600) and in a
password manager. GitHub Actions gets only what it needs to push images and
deploy (GHCR token, SSH deploy key restricted to the deploy user). Rotate
anything that was ever pasted into a chat or a ticket.
