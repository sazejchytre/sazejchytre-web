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
- **Observer evidence (D-025), SQL only, not Payload collections:**
  `record_settings`, `observer_run_lock`, `observer_runs`,
  `record_observations`, `cancellation_applications`, `event_history`,
  `restoration_log`.

## Invariants enforced by the database

These are the guarantees. Code mirrors them; the database is what holds.

| Kind                   | Name                                                                                                                                    | Guarantees                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| trigger                | `tips_immutable_after_publication`                                                                                                      | a published tip is compared as a whole row: only `status` and `settled_at` (once, with the final status) may change. DRAFT → PUBLISHED → SETTLED, VOIDED or CANCELLED; the last three are terminal. Publication is checked (see "The published record") and writes the snapshot. SETTLED needs every leg decided                                                                |
| trigger                | `tips_publication_deadline_at_commit`                                                                                                   | deferred constraint trigger: the publication deadline is checked again at commit, an honest-path layer with the limits under "Deadline integrity"                                                                                                                                                                                                                               |
| trigger                | `tips_publication_honest_path`, `tip_audit_events_request_honest_path`                                                                  | a publication or a cancellation request is refused within the margin of its deadline, or while the observer heartbeat is stale (Czech messages); see "The independent observer"                                                                                                                                                                                                 |
| trigger                | `tips_settlement_awaits_cancellation`, `tip_selections_settlement_awaits_cancellation`                                                  | no settlement, void or leg outcome while the tip's single cancellation request is unobserved, or accepted and not yet applied                                                                                                                                                                                                                                                   |
| trigger                | `<table>_writes_frozen` on `tips`, `tip_selections`, `tip_audit_events`, `tip_corrections`, `sporting_events`, `competitions`, `sports` | while `record_settings.writes_frozen` is set, every write to the record is refused                                                                                                                                                                                                                                                                                              |
| trigger                | `record_settings_validate`, `record_settings_validate_freeze`                                                                           | the settings are owner-only, checked against the production or (both markers only) fixture constraints; setting and clearing the freeze is logged, and clearing needs a reconciled, signed-off restore                                                                                                                                                                          |
| trigger                | `<evidence>_prepare`, `<evidence>_append_only`, `<evidence>_no_truncate`                                                                | every evidence table is append-only without exception; times, roles, verdicts and decisions are set by the database, and inserts come only from the owner's own functions                                                                                                                                                                                                       |
| trigger                | `sporting_events_record_history`, `sporting_events_attribution_scope`, `sporting_events_status_rules`                                   | every insert of an event and change of its start or status is in `event_history`, attributed; FINISHED is terminal; POSTPONED or CANCELLED after the deadline needs a recorded reason                                                                                                                                                                                           |
| trigger                | `tips_insert_as_draft`                                                                                                                  | a tip is inserted as DRAFT; publication is always the checked transition                                                                                                                                                                                                                                                                                                        |
| trigger                | `tips_closure_requires_record`                                                                                                          | PUBLISHED → VOIDED only with a VOIDED audit event written in the same transaction; PUBLISHED → CANCELLED only by the observer applying an accepted request (application row of the current run and a CANCELLED event)                                                                                                                                                           |
| trigger                | `tips_no_delete_after_publication`                                                                                                      | published tips cannot be deleted                                                                                                                                                                                                                                                                                                                                                |
| trigger                | `tip_selections_immutable_after_publication`, `..._no_insert_...`, `..._no_delete_...`                                                  | the legs of a published tip cannot be added, removed, moved in or out (both parents are checked) or changed, snapshot included. The result moves one way while the tip is PUBLISHED; any other result change must match a correction recorded in the same transaction                                                                                                           |
| trigger                | `sporting_events_guard_published_dependency`, `competitions_guard_published_dependency`, `sports_guard_published_dependency`            | a row a published tip depends on cannot be deleted and its parent reference cannot be re-pointed (an event's competition, a competition's sport, an existing provider id in `external_refs`). Everything else on these rows is editable                                                                                                                                         |
| trigger                | `sporting_events_observe_start`                                                                                                         | the first time an event is recorded as LIVE or FINISHED, `start_observed_at` is set, and it never changes again                                                                                                                                                                                                                                                                 |
| trigger                | `tip_audit_events_prepare`, `tip_audit_events_apply_closure`                                                                            | every audit event is stamped by the database (`recorded_at`, `database_role`, `transaction_id`, derived `actor`); a VOIDED event is checked and applies the status change in the same statement; a CANCELLATION_REQUESTED event is checked (one per tip, published and unsettled, a cancellation reason) and changes nothing; a CANCELLED event is written only by the observer |
| unique index           | `tip_audit_events_one_cancellation_request`                                                                                             | one cancellation request per tip, ever                                                                                                                                                                                                                                                                                                                                          |
| trigger                | `tip_corrections_prepare`, `tip_corrections_apply`, `tip_corrections_refuse_cancelled`                                                  | inserting a correction records the true previous value, author, reason, database role, transaction and time, and applies the change in the same statement; a cancelled tip takes none                                                                                                                                                                                           |
| trigger                | `tip_audit_events_no_update`, `tip_audit_events_no_delete`, `tip_corrections_no_update`, `tip_corrections_no_delete`                    | the audit trail and the corrections are append-only                                                                                                                                                                                                                                                                                                                             |
| trigger                | `tips_no_truncate`, `tip_selections_no_truncate`, `tip_audit_events_no_truncate`, `tip_corrections_no_truncate`                         | the record cannot be truncated, also through `TRUNCATE ... CASCADE`                                                                                                                                                                                                                                                                                                             |
| foreign key            | `tip_corrections_*_fk`, `tip_audit_events_author_id_users_id_fk`                                                                        | `ON DELETE RESTRICT`: a leg, tip or administrator the audit trail names cannot be deleted                                                                                                                                                                                                                                                                                       |
| trigger                | `credit_notes_total_within_invoice`                                                                                                     | credits never exceed the invoice                                                                                                                                                                                                                                                                                                                                                |
| check                  | `invoices_totals_add_up`                                                                                                                | total = parts                                                                                                                                                                                                                                                                                                                                                                   |
| check                  | `invoices_no_vat_when_not_registered`                                                                                                   | no VAT while operator is not a VAT payer                                                                                                                                                                                                                                                                                                                                        |
| check                  | `entitlement_grants_exactly_one_target`, `entitlement_grants_window_ordered`                                                            | grant shape and time window                                                                                                                                                                                                                                                                                                                                                     |
| check                  | `subscriptions_period_ordered`                                                                                                          | period start before end                                                                                                                                                                                                                                                                                                                                                         |
| check                  | `consent_records_withdrawal_ordered`                                                                                                    | withdrawal after consent                                                                                                                                                                                                                                                                                                                                                        |
| unique/partial indexes | see migrations                                                                                                                          | one active price per plan + currency + interval; one webhook claim per event; one invoice per confirmed payment; refund idempotency on provider refund id                                                                                                                                                                                                                       |

All of the above are exercised by `pnpm test:db` (230 tests in 67 suites, all
passing on 2026-12-01 against fresh local PostgreSQL 16.14 and 17.10 fixture
databases with the roles below, one test file at a time; 336 active triggers
verified).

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

**Cancellations (D-022, D-025).** A cancellation is a request, not a status
change: one `tip_audit_events` row of type CANCELLATION_REQUESTED per tip,
ever (`PUBLISHED_IN_ERROR` or `MATERIAL_INFORMATION_CHANGED`, a public note
of at least 10 characters, the session attribution), on a published,
unsettled tip. The tip stays PUBLISHED. The application path is
`POST /api/tip-audit-events/cancellation-requests` (an administrator session
only), which returns the existing request when it is repeated. The observer
decides the request in the scan that observes it, terminally: ACCEPTED when
the publication verdict is VALID, the request was observed before the
deadline, no leg has an outcome and the tip is unsettled; REJECTED otherwise.
An accepted request is applied by the observer after the scan (it inserts the
`cancellation_applications` row and a CANCELLED audit event, and the status
follows); a tip whose row is locked is applied by a later run. While the
request is unobserved, or accepted and not applied, the tip cannot be
settled or voided and no leg outcome can be recorded. A rejected request is
disclosed on the record and the tip settles normally. A cancelled tip has
its own count (applied cancellations of VALID tips only) and stays public
with its reason.

**Events.** Every insert of an event and every change of its start or status
is in `event_history`, attributed like a correction, and shown with every
tip on that event. FINISHED is terminal for the status (the score stays
correctable). A change to POSTPONED or CANCELLED at or after the event's
deadline needs a new reason in `status_change_reason`. A SETTLED tip never
becomes VOIDED.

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
| observer (`<db>_observer`)  | no*     | only `EXECUTE` on `observe_records()`; no table privilege at all; carries `statement_timeout` = B, `lock_timeout`, and on 17 `transaction_timeout` = B            | the scheduled job (pg_cron on Neon)    |

\* Whether the observer role can stay `NOLOGIN` under pg_cron is checked on
Neon staging (S2). Locally and in the tests it logs in. No observer
credential is ever in the application's environment.

The observer role, once per database (as the owner; B is
`observer_run_bound_seconds`, 10 in production):

```sql
CREATE ROLE app_observer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE app_observer SET statement_timeout = '10s';
ALTER ROLE app_observer SET lock_timeout = '2s';
-- PostgreSQL 17 and later only:
-- ALTER ROLE app_observer SET transaction_timeout = '10s';
GRANT CONNECT ON DATABASE app TO app_observer;
GRANT EXECUTE ON FUNCTION observe_records() TO app_observer;
-- The job, as one statement, every 15 seconds (pg_cron on Neon; staging S1, S2):
-- SELECT cron.schedule('observe-records', '15 seconds', 'SELECT observe_records()');
```

The runtime role gets, from the migrations, SELECT on exactly
`record_observations`, `cancellation_applications`, `event_history` and
`restoration_log`, and EXECUTE on `sc023_observer_heartbeat_fresh()`, which
returns only a boolean. Nothing else on any evidence object.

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

No check inside a client's own transaction can prove when that transaction
committed: a client can fire the deferred commit check early with
`SET CONSTRAINTS ALL IMMEDIATE`, hold the transaction open, and change every
timeout that is only a role default (verified on PostgreSQL 16.14 and
17.10). The layers below therefore protect the **honest path** only:

- **The statement check** reads `clock_timestamp()` after the row locks and
  refuses at or after the earliest start, or an event no longer SCHEDULED.
- **The commit check**, a deferred constraint trigger, repeats it at commit,
  and refuses a publication committed more than 15 seconds after its stamped
  time.
- **The margin and heartbeat refusals** (below).
- **Session timeouts on the runtime role**, operational safeguards, not a
  security control.

**The guarantee is the independent observer** (D-025): a tip is shown only
when the observer has recorded, in a committed run, that it saw the tip
committed at least one run bound before its deadline.

## The independent observer (D-025)

Migrations `…_sc_023_observer_evidence` through `…_sc_023_marker_false_not_null`.
Tests: `src/lib/tips/observer.db-test.ts`,
`src/lib/tips/observer-acceptance.db-test.ts`,
`src/lib/tips/record-diagnostics.db-test.ts`, and the other tips DB files,
which run a background observer as production does.

**The function.** `observe_records()` is SECURITY DEFINER, owned by the
owner, with a fixed `search_path`, EXECUTE revoked from PUBLIC and granted
to the observer role. The job runs it as exactly one statement,
`SELECT observe_records()`. It refuses, before doing anything, unless the
prevailing `statement_timeout` equals B and is not 0, the transaction is
READ COMMITTED and the server is not in recovery; while `writes_frozen` is
set it returns without a run row. A run, inside the one call:

1. the run lock, `FOR UPDATE NOWAIT` on `observer_run_lock` (no advisory
   lock); busy means return;
2. `scan_started_at := clock_timestamp()`;
3. **one scanning statement**, with its own snapshot taken after step 2,
   observing every committed subject without an observation: publications,
   cancellation requests and event changes, together. No LIMIT, no SKIP
   LOCKED, no window. Rows written by the run's own transaction are skipped.
   Deadlines are read in the same snapshot as the history, so a postponement
   and the tips it affects are judged together;
4. accepted cancellations are applied, `FOR NO KEY UPDATE ... SKIP LOCKED`,
   the only place anything is skipped;
5. the run row in `observer_runs`.

A failed, timed-out or rolled-back run leaves nothing. Proof of absence
(`not_before`, gaps, PROVEN_AFTER_DEADLINE) uses only `observer_runs`.

**The bound B** is the observer role's own `statement_timeout` (and on 17
`transaction_timeout`), which prevails when the session receives the
statement. A `SET` clause on the function or a `SET LOCAL` inside it bounds
nothing (verified, T24 a). B bounds the **execution of the statement**, not
commit latency, and nothing here proves when a page became visible to a
customer.

**Deadline D** of a tip: the earliest over its legs of the snapshot start,
the current start, every start in the event's history except an original
start replaced by a postponement observed at least 3600 s before it, and the
recorded time of any change to LIVE or FINISHED (`sc023_event_deadline`,
`sc023_tip_deadline`).

**Verdicts**, written once with the observation: VALID when
`observed_at + B < D`; LATE `PROVEN_AFTER_DEADLINE` when the previous
completed run started its scan at or after D; OBSERVER_GAP when that run is
missing or further back than the gap tolerance (no claim about lateness);
LATE `NOT_DETERMINED` otherwise; PRE_VERIFICATION for tips published before
the observer existed (basis MIGRATION). An observation never exists without
its verdict.

**The projection** (`src/lib/tips/loader.ts`) returns tip content only for a
committed VALID verdict. Other verdicts appear only as audit entries
(`loadRecordAudit`): no title, slug, stake, analysis body or premium field,
and the claim only after D. The public time is `observed_at`
("uloženo nejpozději"); the free delay counts from `observed_at + B`. While
frozen, the projection raises `RecordMaintenanceError`.

**Settings** (`record_settings`, one row, owner only):

| Setting                       | Production | Fixture (both markers only) | Constraint                                              |
| ----------------------------- | ---------- | --------------------------- | ------------------------------------------------------- |
| `observer_interval_seconds`   | 15         | 2                           | 1 to 60                                                 |
| `observer_run_bound_seconds`  | 10         | 1                           | below the interval                                      |
| `publication_margin_seconds`  | 120        | 6                           | ≥ 2 × (interval + B) + 30; fixture ≥ 2 × (interval + B) |
| `heartbeat_max_age_seconds`   | 60         | 5                           | ≥ 2 × interval + B                                      |
| `gap_tolerance_seconds`       | 45         | 6                           | 3 × interval                                            |
| `postponement_notice_seconds` | 3600       | 3600                        | fixed                                                   |
| `fixture_run_delay_ms`        | 0          | any                         | 0 without both markers                                  |
| `writes_frozen`               | false      | false                       | clearing is guarded (recovery runbook)                  |

The only fixture exceptions, each needing both SC-022 markers read live:
F1 a back-dated publication (with the seed's session flag), F2 its FIXTURE
observation, F3 the relaxed settings above, F4 a delay injected into a run.
With either marker missing, `sc023_is_disposable_database()` is false (never
NULL) and the production constraints apply.

**Honest-path refusals**, on the clock read after the tip and event locks:
a publication or a cancellation request within `publication_margin_seconds`
of D, or while the last completed run finished longer ago than
`heartbeat_max_age_seconds`. Each message is in Czech. F1 is exempt.

**What is not claimed.**

- No strict one-interval settlement bound: scheduler delays, failed or
  cancelled runs and lock contention can each delay a decision or an
  application by more than one interval. Settlement then waits, which is
  fail closed, and health alerts.
- No proof of customer-visible availability.
- The owner can disable these triggers (verified, T9). The guarantees hold
  against the runtime role, the observer role and the application.
- A runtime session that holds `SELECT ... FOR UPDATE` (or a DELETE) on an
  unobserved published tip makes the scan wait on the foreign-key check of
  its observation until B cancels the run. The result is a gap and a stale
  heartbeat, never a false VALID; ordinary writes take `FOR NO KEY UPDATE`,
  which does not conflict.

## Read-only diagnostics (D-020, D-025)

```bash
node --no-deprecation --import tsx --env-file-if-exists=.env src/scripts/record-diagnostics.ts [--mode=record|health|recovery|compare]
```

Every mode runs in `READ ONLY` transactions that are rolled back (SQLSTATE
25006 on any write) and needs only `DATABASE_URL` (and
`COMPARE_DATABASE_URL` for `compare`). No package script.

- `--mode=record` (default): JSON with the time, the database identity
  (name, server, version, role, whether it carries the disposable marker)
  and counts of rows the rules cannot vouch for. Run it against production
  or a restored copy before a migration; the owner decides any non-zero
  count.
- `--mode=health`, **as the owner** (it reads the settings and the runs):
  one line naming the runbook entry, then JSON with every finding. Optional
  `--window-seconds=<n>` (default 900) for the gap check.
- `--mode=recovery`: exit 0 only when the latest restore has all five
  RECONCILED areas and a clean publication-evidence comparison; 17 naming
  what is missing.
- `--mode=compare`: the restored database (`DATABASE_URL`) against a
  read-only connection holding the pre-restore state
  (`COMPARE_DATABASE_URL`). Published tips and their legs, audit events,
  corrections, observations, cancellation applications, observer runs, event
  history and the restoration log by key and content hash: **exit 14** when
  any is missing or different. Accounts and billing by id and status only:
  **exit 15**, input for the billing task. Rows only the restored database
  has (the restore's own log) are not a difference.

### Alert runbook (observer health)

The owner's alert step turns exits 10 to 13 and 16 into a notification
(staging S6). The exit is the most severe finding: 16, 13, 10, 11, 12.

| Exit | Entry                      | What it means                                                                                                                                                         | What to do                                                                                                                                                          |
| ---- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `ok`                       | runs complete, nothing waits                                                                                                                                          | nothing                                                                                                                                                             |
| 10   | `observer-stale-heartbeat` | no completed run within `heartbeat_max_age_seconds`; publication and cancellation requests are being refused                                                          | check the job (`cron.job`, `cron.job_run_details`), the compute (scale to zero) and the observer role's settings; publication resumes after the first completed run |
| 11   | `observer-missed-runs`     | failed job runs, or gaps between completed runs beyond the tolerance                                                                                                  | the same; records judged across a gap get OBSERVER_GAP, which is disclosed, never presented as lateness                                                             |
| 12   | `observer-backlog`         | unobserved publications or requests, or accepted cancellations not applied, beyond 2 × interval                                                                       | a session holding a tip row lock delays an application; find it in `pg_stat_activity` and let it finish; a runtime `FOR UPDATE` can stall the scan                  |
| 13   | `observer-configuration`   | a setting differs from production, a fixture-only value or FIXTURE row without both markers, a forbidden runtime privilege, or a run row whose timeouts differ from B | restore the production setting or revoke the grant as the owner; a run row with wrong timeouts means the role settings were changed: fix them and record why        |
| 16   | `recovery-in-progress`     | `writes_frozen` is set                                                                                                                                                | follow the recovery runbook below                                                                                                                                   |
| 2    | `cannot-connect`           | nothing was read                                                                                                                                                      | check the endpoint and credentials                                                                                                                                  |

### Recovery runbook (fail closed until reconciled)

1. Stop the application on the server.
2. Restore. Neon keeps a backup branch.
3. **Immediately**, before anything else connects, as the owner:
   `ALTER ROLE <runtime> NOLOGIN` and terminate its sessions; set
   `writes_frozen`; insert `RESTORE_STARTED` into `restoration_log`. The
   restored state may predate both the freeze and the `NOLOGIN`, which is
   why this comes after the restore and why the application is stopped
   first.
4. Run `--mode=compare` against the pre-restore state. Re-apply every
   missing item verbatim in one owner transaction (the named triggers
   disabled, then re-enabled), logging each item as `REAPPLIED`. Record
   `RECONCILED` for `PUBLICATION_EVIDENCE` with the comparison output as the
   evidence and the comparison exit in `comparison_exit` (0 after the
   re-apply).
5. Billing reconciliation (SC-027, D-025 section 9): accounts from the
   backup branch with sessions invalidated, keeping the newer security state
   (lockouts, consumed backup codes, revoked credentials and disabled
   accounts never move back; a consumed MFA credential is never
   reactivated); Stripe events replayed from the restore point by event id,
   proven unable to create a duplicate invoice, send an unintended email or
   cause another external side effect; Fakturoid by external id, no number
   reused; absence of provider activity proven, not assumed. Record
   `RECONCILED` for `ACCOUNTS`, `SUBSCRIPTIONS`, `PAYMENTS` and `INVOICES`,
   each naming that task's report.
6. `--mode=recovery` exits 0. Record `SIGNED_OFF`, then clear
   `writes_frozen`. The settings trigger refuses the clear unless a
   RESTORE_STARTED entry follows the latest FREEZE_SET, all five areas are
   RECONCILED after it (publication evidence with comparison exit 0) and a
   SIGNED_OFF entry follows them.
7. Re-enable the runtime role's `LOGIN`. Start the application. Publish the
   restore notice.

While frozen: every record write is refused, the observer writes nothing and
the projection raises a maintenance error. **Honest limits:** `ALTER ROLE`
cannot be guarded by a trigger, so the owner could re-enable `LOGIN` early;
the freeze still keeps the record unwritable and the projection refusing.
Billing tables are not covered by the freeze, which is why `NOLOGIN` is in
the runbook. A restore cannot reach `SIGNED_OFF` before the billing
reconciliation of SC-027 (#40) exists; its first stage is a prerequisite for
the public launch.

## Migrations, rollback and existing data

- Rows published before the snapshot existed get one reconstructed from live
  data at migration time, marked `snapshot_reconstructed`. It is not a value
  at publication; the loader omits it rather than presenting it as one.
  Events already LIVE or FINISHED are marked observed at migration time.
- Each SC-023 migration logs the counts it cannot vouch for. It changes no
  row to make old data fit.
- Tips already published when the observer migration runs are recorded as
  PRE_VERIFICATION (basis MIGRATION), and events get a BASELINE history row.
  Neither is ever presented as verified.
- **A rollback refuses rather than destroys.** The newest SC-023 migration
  refuses its `down`, before anything is changed, on any database holding
  observer evidence, and on any database without both disposable markers
  that holds accounts, published tips, audit records, corrections or
  observations. The others refuse while the data they would drop exists. On
  an empty disposable database without auth tables the whole chain goes
  down and up again (verified 2026-12-01: 30 migrations).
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
`backdate`.

The observer tests need two more logins on the same disposable database,
checked with the same SC-022 rules before anything connects:
`DB_TEST_OBSERVER_URL` (an observer role with `statement_timeout` and, on
17, `transaction_timeout` set to the fixture B of 1 s, and EXECUTE on
`observe_records()`) and `DB_TEST_OWNER_URL` (the migration login). The
tips DB test files take one advisory lock each, so they run one after
another; the observer is global. See [TESTING.md](TESTING.md#running-db-tests-locally) for
execution and retirement.

## Backups

Neon provides point-in-time restore within its plan's history window. In
addition, a nightly `pg_dump` to a private R2 bucket is planned (SC-009) so a
restore does not depend on a single provider. A restore must be tested before
launch (`docs/LAUNCH-CHECKLIST.md`).
