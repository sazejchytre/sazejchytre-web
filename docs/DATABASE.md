# Database

Postgres (Neon in production). Two schemas with two owners. Verified on
2026-11-27 by running every migration against an empty Postgres 16.

## Schemas and owners

| Schema   | Owner       | Migrated by         | Tables                                                    |
| -------- | ----------- | ------------------- | --------------------------------------------------------- |
| `public` | Payload     | `pnpm migrate`      | see below                                                 |
| `auth`   | better-auth | `pnpm auth:migrate` | `user`, `session`, `account`, `verification`, `twoFactor` |

Order on an empty database: `pnpm migrate`, then `pnpm auth:migrate`, then
`pnpm seed` (plans and prices). The reasoning is in README, "Database
ownership".

## `public` tables by domain

- **Admin/CMS:** `users`, `users_sessions`, `media`, `site_settings`,
  `site_settings_social_links`, `legal_pages`, `faq_entries`,
  `contact_submissions`, `payload_*` internals.
- **Auth support:** `auth_lockouts`.
- **Billing:** `customers`, `billing_provider_refs`, `plans`,
  `plans_features`, `prices`, `subscriptions`, `subscription_events`,
  `entitlement_grants`, `webhook_events`, `disputes`, `consent_records`.
- **Accounting:** `invoices`, `credit_notes`.
- **Tips:** `sports`, `competitions`, `sporting_events`, `tips`,
  `tip_selections`, `tip_audit_events`, `tip_corrections`.

## Invariants enforced by the database

These are the guarantees. Code mirrors them; the database is what holds.

| Kind                   | Name                                                                                                                         | Guarantees                                                                                                                                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| trigger                | `tips_immutable_after_publication`                                                                                           | a published tip is compared as a whole row: only `status` and `settled_at` (once, with the final status) may change. DRAFT → PUBLISHED → SETTLED, VOIDED or CANCELLED; the last three are terminal. Publication is checked (see "The published record") and writes the snapshot. SETTLED needs every leg decided |
| trigger                | `tips_publication_deadline_at_commit`, `tips_cancellation_deadline_at_commit`                                                | deferred constraint triggers: the publication and cancellation deadlines are checked again at commit, with the limits under "Deadline integrity"                                                                                                                                                                 |
| trigger                | `tips_insert_as_draft`                                                                                                       | a tip is inserted as DRAFT; publication is always the checked transition                                                                                                                                                                                                                                         |
| trigger                | `tips_closure_requires_record`                                                                                               | PUBLISHED → VOIDED or CANCELLED only with the matching audit event written in the same transaction                                                                                                                                                                                                               |
| trigger                | `tips_no_delete_after_publication`                                                                                           | published tips cannot be deleted                                                                                                                                                                                                                                                                                 |
| trigger                | `tip_selections_immutable_after_publication`, `..._no_insert_...`, `..._no_delete_...`                                       | the legs of a published tip cannot be added, removed, moved in or out (both parents are checked) or changed, snapshot included. The result moves one way while the tip is PUBLISHED; any other result change must match a correction recorded in the same transaction                                            |
| trigger                | `sporting_events_guard_published_dependency`, `competitions_guard_published_dependency`, `sports_guard_published_dependency` | a row a published tip depends on cannot be deleted and its parent reference cannot be re-pointed (an event's competition, a competition's sport, an existing provider id in `external_refs`). Everything else on these rows is editable                                                                          |
| trigger                | `sporting_events_observe_start`                                                                                              | the first time an event is recorded as LIVE or FINISHED, `start_observed_at` is set, and it never changes again                                                                                                                                                                                                  |
| trigger                | `tip_audit_events_prepare`, `tip_audit_events_apply_closure`                                                                 | every audit event is stamped by the database (`recorded_at`, `database_role`, `transaction_id`, derived `actor`); a VOIDED or CANCELLED event is checked and applies the status change in the same statement                                                                                                     |
| trigger                | `tip_corrections_prepare`, `tip_corrections_apply`, `tip_corrections_refuse_cancelled`                                       | inserting a correction records the true previous value, author, reason, database role, transaction and time, and applies the change in the same statement; a cancelled tip takes none                                                                                                                            |
| trigger                | `tip_audit_events_no_update`, `tip_audit_events_no_delete`, `tip_corrections_no_update`, `tip_corrections_no_delete`         | the audit trail and the corrections are append-only                                                                                                                                                                                                                                                              |
| trigger                | `tips_no_truncate`, `tip_selections_no_truncate`, `tip_audit_events_no_truncate`, `tip_corrections_no_truncate`              | the record cannot be truncated, also through `TRUNCATE ... CASCADE`                                                                                                                                                                                                                                              |
| foreign key            | `tip_corrections_*_fk`, `tip_audit_events_author_id_users_id_fk`                                                             | `ON DELETE RESTRICT`: a leg, tip or administrator the audit trail names cannot be deleted                                                                                                                                                                                                                        |
| trigger                | `credit_notes_total_within_invoice`                                                                                          | credits never exceed the invoice                                                                                                                                                                                                                                                                                 |
| check                  | `invoices_totals_add_up`                                                                                                     | total = parts                                                                                                                                                                                                                                                                                                    |
| check                  | `invoices_no_vat_when_not_registered`                                                                                        | no VAT while operator is not a VAT payer                                                                                                                                                                                                                                                                         |
| check                  | `entitlement_grants_exactly_one_target`, `entitlement_grants_window_ordered`                                                 | grant shape and time window                                                                                                                                                                                                                                                                                      |
| check                  | `subscriptions_period_ordered`                                                                                               | period start before end                                                                                                                                                                                                                                                                                          |
| check                  | `consent_records_withdrawal_ordered`                                                                                         | withdrawal after consent                                                                                                                                                                                                                                                                                         |
| unique/partial indexes | see migrations                                                                                                               | one active price per plan + currency + interval; one webhook claim per event; one invoice per confirmed payment; refund idempotency on provider refund id                                                                                                                                                        |

All of the above are exercised by `pnpm test:db` (197 tests in 52 suites, all passing on 2026-11-30 against a
fresh local PostgreSQL 16.14 fixture database with the three roles below).

## The published record

What holds once a tip leaves DRAFT, whoever writes it: Payload with or
without access control, a script, a migration or a `psql` session as the
runtime role. Migrations: `20261015_201500_tip_immutability_triggers` and the
`*_sc_023_*` migrations after it, which replace its functions under the same
names. Tests: `src/lib/tips/immutability.db-test.ts`,
`src/lib/tips/record-invariants.db-test.ts` and
`src/lib/tips/record-diagnostics.db-test.ts`.

**Publication.** A tip is inserted as a DRAFT and published by a status
change the database checks under the tip row lock, at READ COMMITTED only:

- the publication time is the database's own: `published_at` is stamped with
  `clock_timestamp()` read after the locks, and a caller-supplied value is
  refused. A disposable fixture database is the one exception (below);
- at least one leg, no leg already decided, no `settled_at`;
- every event SCHEDULED, and the publication time before the earliest start;
- outside a disposable database, no row of the tip carries a fixture marker;
- `public_at` defaults to 24 hours after the publication time.

**The snapshot (D-019).** In the same statement, under the same locks, the
database writes onto the tip the sport code and name, and onto each leg the
team names, the scheduled start and the competition name, as they read at
that moment. The snapshot is frozen with the tip exactly as the odds are. The
public loader (`src/lib/tips/loader.ts`) reads the snapshot, never the live
rows, so live reference data stays editable: a renamed league, a corrected
typo, a rescheduled kick-off. A row a published tip depends on cannot be
deleted, and its parent reference cannot be re-pointed; a new provider id may
be added, an existing one cannot change.

**What may still change.** The status along its transitions. A leg's result
while the tip is PUBLISHED: the outcome from PENDING to a decided value, the
closing price and `settled_at` from empty to a value. Nothing about the result
moves once the tip is SETTLED, VOIDED or CANCELLED, except by a correction.

**Corrections.** A recorded result changes only by inserting a row into
`tip_corrections` (admin collection "Opravy výsledků", or SQL). The insert
locks the leg and its tip, copies the current outcome and closing price as
the previous value, stamps the database witness and applies the new value in
the same statement. The leg trigger accepts a rewritten result only when it
matches the latest correction for that leg in the current transaction, so a
correction cannot be replayed and a rollback removes both. A correction never
settles a pending leg, never returns a decided one to PENDING and cannot
clear a closing price. The public loader discloses every correction on the
tip it belongs to.

**Voids.** A published tip becomes VOIDED only through a `tip_audit_events`
row of type VOIDED with a reason from a closed set (`EVENT_POSTPONED`,
`EVENT_CANCELLED`, `MARKET_VOIDED`) and a public note. The database refuses
it when a leg is decided won or lost, when a leg can still produce a result,
and when the reason is not corroborated by the recorded state (an event
status, or a leg recorded as VOID). Pending legs are never a reason.

**Cancellations (D-022).** A published tip becomes CANCELLED only through a
`tip_audit_events` row of type CANCELLED (`PUBLISHED_IN_ERROR` or
`MATERIAL_INFORMATION_CHANGED`, a public note), and only before its earliest
event can have started: judged by `clock_timestamp()` against the earlier of
the snapshot start and the current start, so a later kick-off never reopens
it, and refused once any event has been observed as started. A cancelled tip
is excluded from every performance figure, has its own count
(`trackRecord(...).cancelled`, `loadCancelledTips`) and stays public with its
reason.

## Attribution and the trust boundary

Every correction and audit event stores three separate things:

- `author_id`, the stable id of the administrator, set by the application
  only from a verified, signed-in administrator session. A value the caller
  sends is ignored; a correction, void or cancellation through Payload
  without such a session is refused;
- `actor`, the display identity, derived by the database: the administrator's
  name, or `Administrátor #<id>` when the name is empty or looks like an
  email address. An email address is never stored as the actor and no public
  projection carries an administrator's identity. Without an `author_id`,
  the actor is `db:<session_user>`;
- `database_role`, the PostgreSQL login that wrote the row, the database's
  own witness.

What this means:

- A write through the administration panel is attributable to an
  administrator. A direct SQL write has no session: it is stored as
  `db:<role>` with an empty `author_id`, so it stays distinguishable.
- The runtime role is trusted to assert `author_id`. A session holding that
  role directly can claim any existing administrator id; only its
  `database_role` is beyond its control. Keep direct SQL to named roles.
- An automated process uses its own named login role, and its writes show as
  `db:<that role>`. It never borrows an administrator's identity.
- **A role that owns the tables can disable or replace every trigger here**
  (verified: as the owner, `ALTER TABLE tips DISABLE TRIGGER ...` succeeds).
  The guarantees in this file hold against the runtime role and against the
  application, not against the owner. That is why nothing connects as the
  owner at runtime.

## Database roles

| Role                        | Logs in | Can                                                                                                                                                               | Used by                                |
| --------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| owner (`<db>_owner`)        | no      | owns the database, schemas and every object; can alter them and disable triggers; sets the disposable marker                                                      | nobody at runtime                      |
| migration (`<db>_migrator`) | yes     | member of the owner, with `role` defaulting to it, so every object it creates is owned by the owner                                                               | `pnpm migrate`, `pnpm auth:migrate`    |
| runtime (`<db>_app`)        | yes     | reads and writes rows; no ownership, no CREATE, no TRUNCATE, no role membership; cannot set the database comment, `session_replication_role` or replace a trigger | the application, seeds, `pnpm test:db` |

Setup, once per cluster and then per database (as a superuser or the
database creator; names are examples):

```sql
CREATE ROLE app_owner NOLOGIN;
CREATE ROLE app_migrator LOGIN IN ROLE app_owner;
ALTER ROLE app_migrator SET role = 'app_owner';
CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE app_runtime SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE app_runtime SET statement_timeout = '60s';
-- PostgreSQL 17 and later only:
-- ALTER ROLE app_runtime SET transaction_timeout = '120s';

CREATE DATABASE app OWNER app_owner;
GRANT CONNECT ON DATABASE app TO app_migrator, app_runtime;
-- connected to that database, as app_migrator:
GRANT USAGE ON SCHEMA public TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE ON SCHEMAS TO app_runtime;
```

With default privileges set, a table a later migration creates is usable by
the runtime role without a manual grant. **On a database whose grants were
given by hand before this**, the runtime role cannot use the new SC-023
tables (verified: `permission denied for table tip_corrections`). The
`…_sc_023_constraints_and_grants` migration logs every such role. The fix,
as the owner: grant on `ALL TABLES` and `ALL SEQUENCES IN SCHEMA public` to
the runtime role, then set the default privileges above. The deployment step
belongs to `docs/DEPLOYMENT.md`.

## Locking and concurrency

One order for every path that touches a published record:

1. a leg row (taken by the statement that writes it), then
2. the tip row, `FOR NO KEY UPDATE` (both parents in id order when a leg
   moves), then
3. events, competitions and sports, each by id (`FOR NO KEY UPDATE` at
   publication, `FOR SHARE` for a void or a cancellation).

Publication, settlement, correction, void and cancellation all follow it,
so a leg write and a publication of the same tip never interleave, and
concurrent publications that share rows queue. A transaction that writes
**several legs of one tip** must lock the tip row first
(`SELECT 1 FROM tips WHERE id = $1 FOR NO KEY UPDATE`); without that, two
such writers in opposite order can deadlock, which PostgreSQL detects and
resolves by aborting one, leaving nothing half applied. Publication, and a
delete or re-pointing of a depended-on event, competition or sport, are
refused outside READ COMMITTED; a correcting transaction at REPEATABLE READ
behind another fails with a serialisation error.

## Deadline integrity

What the publication and cancellation deadlines guarantee, layer by layer:

- **The statement check** reads `clock_timestamp()` after the row locks and
  refuses at or after the earliest start, or an event no longer SCHEDULED.
- **The commit check**, a deferred constraint trigger, repeats it at commit,
  and refuses a publication committed more than 15 seconds after its stamped
  time.
- **Session timeouts on the runtime role** bound an idle transaction and a
  statement. On PostgreSQL 17 a transaction timeout is available too;
  PostgreSQL 16 has none.
- **The diagnostics** list publications whose timing looks implausible.

What it does not guarantee: a client can run `SET CONSTRAINTS ALL IMMEDIATE`
to fire the commit check early and then keep its transaction open, and every
timeout above is a role default that the session itself may change
(verified on PostgreSQL 16.14 and 17.10). A publication can therefore commit
after kick-off with a stamped time before it, through a deliberately held
runtime session. The timeouts are operational safeguards, not a security
control. Closing this needs a commit-time witness (for example
`track_commit_timestamp`), which is an open decision, not part of this
schema.

## Read-only diagnostics (D-020)

```bash
node --no-deprecation --import tsx --env-file-if-exists=.env src/scripts/record-diagnostics.ts
```

Prints JSON with the time, the database identity (name, server, version,
role, whether it carries the disposable marker) and counts of rows the rules
cannot vouch for, each with what it counts and what it does not. It runs in
one `READ ONLY` transaction that is rolled back, needs only `DATABASE_URL`,
and works before and after the SC-023 migrations. Run it against production
or a restored copy before the migration; the owner decides any non-zero
count.

## Migrations, rollback and existing data

- Rows published before the snapshot existed get one reconstructed from live
  data at migration time, marked `snapshot_reconstructed`. It is not a value
  at publication; the loader omits it rather than presenting it as one.
  Events already LIVE or FINISHED are marked observed at migration time.
- Each SC-023 migration logs the counts it cannot vouch for. It changes no
  row to make old data fit.
- **A rollback refuses rather than destroys.** The newest SC-023 migration
  refuses its `down` while any correction, void or cancellation exists; the
  others refuse while the data they would drop exists (snapshots, attributed
  events). On a database without that data the whole chain goes down and up
  again (verified: 22 migrations down, newest first, and up).
- Roll back with `payload migrate:down`, never `migrate:reset`: Payload
  3.90.2's `migrate:reset` runs the down functions oldest first.
- The `create_auth_schema` down cannot drop the `auth` schema while the
  better-auth tables are in it; `pnpm auth:migrate` has no rollback.

## Rules for changes

1. Never edit a committed migration. Add a new one with
   `pnpm migrate:create <name>`. One exception was approved by the owner on
   2026-11-30: redundant `DROP CONSTRAINT` statements in generated down
   functions use `IF EXISTS`.
2. A migration that touches a table with a trigger above needs Codex review
   and a DB test proving the trigger still fires.
3. Keep immutability triggers active throughout development and testing.
   Retire local fixture databases using the workflow in [TESTING.md](TESTING.md#checking-and-retiring-a-fixture-database).
4. Production migrations run only after explicit product-owner approval, from
   the deploy procedure in `docs/DEPLOYMENT.md`, after a fresh backup and
   after the read-only diagnostics.
5. Use a local fixture database for sample tips and DB tests.

## Local fixture database

Create a fresh database from `template0` in the verified local cluster for
each test lifecycle, with the three roles above. Pick an unused name starting
with `sc_fixture_`, followed by 1–40 lowercase letters, digits or
underscores. The example uses `sc_fixture_example` and the roles
`sc_fixture_owner`, `sc_fixture_migrator` and `sc_fixture_app`, created once
per local cluster as shown under "Database roles" (set the passwords
interactively with `\password`). Stop on the first SQL error
(`psql -v ON_ERROR_STOP=1`). Only label a database you just created for this
purpose.

```sql
CREATE DATABASE sc_fixture_example TEMPLATE template0 OWNER sc_fixture_owner;
SET ROLE sc_fixture_owner;
COMMENT ON DATABASE sc_fixture_example IS 'sazejchytre:disposable:v1:sc_fixture_example';
REVOKE ALL ON DATABASE sc_fixture_example FROM PUBLIC;
GRANT CONNECT ON DATABASE sc_fixture_example TO sc_fixture_migrator, sc_fixture_app;
```

Connected to that database as the migration login, set the default
privileges from "Database roles", then run `pnpm migrate` and
`pnpm auth:migrate` with that login's `DATABASE_URL`. Use the runtime login
for billing seed, tip fixtures and tests. Give it no role memberships, object
ownership, schema creation or table truncation rights. The local URL must
include credentials, `127.0.0.1`, an explicit port and the database name. The
optional query string is `?sslmode=disable`. The database comment is the
owner's positive designation of this database; only the owner can set it, and
both the test process and every publication read it from the live catalog. A
back-dated publication (the tip seed) is accepted only in such a database,
and only when the transaction sets `sazejchytre.fixture_publication` to
`backdate`. See [TESTING.md](TESTING.md#running-db-tests-locally) for
execution and retirement.

## Backups

Neon provides point-in-time restore within its plan's history window. In
addition, a nightly `pg_dump` to a private R2 bucket is planned (SC-009) so a
restore does not depend on a single provider. A restore must be tested before
launch (`docs/LAUNCH-CHECKLIST.md`).
