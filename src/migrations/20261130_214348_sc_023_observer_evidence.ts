import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-025: observer evidence, settings and event history.
 *
 * SQL-only tables, not Payload collections:
 *
 *  - `record_settings`: one row, written only by the owner. The fixture
 *    timing column applies only while BOTH SC-022 markers hold (the
 *    `sc_fixture_` name and the disposable comment), read live on every
 *    write; anywhere else the production constraints apply;
 *  - `observer_run_lock`: the row an observer run locks; no other role can;
 *  - `observer_runs`, `record_observations`, `cancellation_applications`,
 *    `event_history`, `restoration_log`: the evidence. Append-only without
 *    exception, TRUNCATE refused, RESTRICT foreign keys, times and roles set
 *    by the database. Inserts are accepted only with the owner's identity
 *    (the observer function, the event trigger, a migration, or the owner
 *    for the restoration log), so a grant to another role can never become a
 *    way to forge evidence.
 *
 * The runtime gets SELECT on exactly `record_observations`,
 * `cancellation_applications`, `event_history` and `restoration_log`, and
 * nothing else on any evidence object.
 *
 * Every event gets a history row on insert and on each change of its start
 * or status, attributed to the administrator in `changed_by_id` (set by the
 * application from the session) and to the writing database role. Events
 * that exist already get one BASELINE row, written by this migration.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

/** Tables of observer evidence. The first four are readable by the runtime. */
const RUNTIME_READABLE = [
  'record_observations',
  'cancellation_applications',
  'event_history',
  'restoration_log',
] as const
const OBSERVER_ONLY = ['observer_runs', 'record_settings', 'observer_run_lock'] as const
const EVIDENCE = [...RUNTIME_READABLE, 'observer_runs'] as const

const TABLES = `
  CREATE TABLE "record_settings" (
    "id" integer PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
    "observer_interval_seconds" integer NOT NULL,
    "observer_run_bound_seconds" integer NOT NULL,
    "publication_margin_seconds" integer NOT NULL,
    "heartbeat_max_age_seconds" integer NOT NULL,
    "gap_tolerance_seconds" integer NOT NULL,
    "postponement_notice_seconds" integer NOT NULL,
    "fixture_run_delay_ms" integer NOT NULL DEFAULT 0,
    "writes_frozen" boolean NOT NULL DEFAULT false,
    "updated_at" timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE "observer_run_lock" ("id" integer PRIMARY KEY CHECK ("id" = 1));
  INSERT INTO "observer_run_lock" ("id") VALUES (1);

  CREATE TABLE "observer_runs" (
    "run_id" bigint PRIMARY KEY,
    "scan_started_at" timestamptz NOT NULL,
    "scanned_at" timestamptz NOT NULL,
    "finished_at" timestamptz NOT NULL,
    "statement_timeout" text NOT NULL,
    "lock_timeout" text NOT NULL,
    "transaction_timeout" text,
    "observed_count" integer NOT NULL,
    "accepted_count" integer NOT NULL,
    "rejected_count" integer NOT NULL,
    "applied_count" integer NOT NULL,
    "observer_role" text NOT NULL,
    CHECK ("scan_started_at" <= "scanned_at" AND "scanned_at" <= "finished_at")
  );
  CREATE SEQUENCE "observer_runs_run_id_seq" OWNED BY "observer_runs"."run_id";

  CREATE TABLE "event_history" (
    "id" bigserial PRIMARY KEY,
    "event_id" integer NOT NULL REFERENCES "sporting_events"("id") ON DELETE RESTRICT,
    "change_kind" text NOT NULL
      CHECK ("change_kind" IN ('INSERT', 'START', 'STATUS', 'START_AND_STATUS', 'BASELINE')),
    "old_starts_at" timestamptz,
    "new_starts_at" timestamptz,
    "old_status" text,
    "new_status" text,
    "reason" text,
    "administrator_id" integer REFERENCES "users"("id") ON DELETE RESTRICT,
    "database_role" text NOT NULL,
    "transaction_id" text NOT NULL,
    "recorded_at" timestamptz NOT NULL,
    "origin" text NOT NULL CHECK ("origin" IN ('TRIGGER', 'MIGRATION'))
  );
  CREATE INDEX "event_history_event_idx" ON "event_history" ("event_id", "id");

  CREATE TABLE "record_observations" (
    "id" bigserial PRIMARY KEY,
    "subject_kind" text NOT NULL
      CHECK ("subject_kind" IN ('PUBLICATION', 'CANCELLATION_REQUEST', 'EVENT_CHANGE')),
    "tip_id" integer REFERENCES "tips"("id") ON DELETE RESTRICT,
    "audit_event_id" integer REFERENCES "tip_audit_events"("id") ON DELETE RESTRICT,
    "event_history_id" bigint REFERENCES "event_history"("id") ON DELETE RESTRICT,
    "observed_run_id" bigint REFERENCES "observer_runs"("run_id") ON DELETE RESTRICT
      DEFERRABLE INITIALLY DEFERRED,
    "observed_at" timestamptz NOT NULL,
    "not_before" timestamptz,
    "deadline_at" timestamptz,
    "verdict" text NOT NULL
      CHECK ("verdict" IN ('VALID', 'LATE', 'OBSERVER_GAP', 'PRE_VERIFICATION', 'RECORDED')),
    "finding" text CHECK ("finding" IN ('PROVEN_AFTER_DEADLINE', 'NOT_DETERMINED')),
    "basis" text NOT NULL CHECK ("basis" IN ('OBSERVER', 'MIGRATION', 'FIXTURE')),
    "decision" text CHECK ("decision" IN ('ACCEPTED', 'REJECTED')),
    "observer_role" text NOT NULL,
    CHECK (
      ("subject_kind" = 'PUBLICATION' AND "tip_id" IS NOT NULL
         AND "audit_event_id" IS NULL AND "event_history_id" IS NULL)
      OR ("subject_kind" = 'CANCELLATION_REQUEST' AND "tip_id" IS NOT NULL
         AND "audit_event_id" IS NOT NULL AND "event_history_id" IS NULL)
      OR ("subject_kind" = 'EVENT_CHANGE' AND "event_history_id" IS NOT NULL
         AND "tip_id" IS NULL AND "audit_event_id" IS NULL)),
    CHECK (("decision" IS NOT NULL) = ("subject_kind" = 'CANCELLATION_REQUEST')),
    CHECK (("finding" IS NOT NULL) = ("verdict" = 'LATE')),
    CHECK (("basis" = 'OBSERVER') = ("observed_run_id" IS NOT NULL)),
    CHECK ("verdict" <> 'RECORDED' OR "subject_kind" = 'EVENT_CHANGE'),
    CHECK ("verdict" <> 'PRE_VERIFICATION' OR "basis" = 'MIGRATION')
  );
  CREATE UNIQUE INDEX "record_observations_publication_key"
    ON "record_observations" ("tip_id") WHERE "subject_kind" = 'PUBLICATION';
  CREATE UNIQUE INDEX "record_observations_request_key"
    ON "record_observations" ("audit_event_id") WHERE "subject_kind" = 'CANCELLATION_REQUEST';
  CREATE UNIQUE INDEX "record_observations_event_change_key"
    ON "record_observations" ("event_history_id") WHERE "subject_kind" = 'EVENT_CHANGE';
  CREATE INDEX "record_observations_run_idx" ON "record_observations" ("observed_run_id");

  CREATE TABLE "cancellation_applications" (
    "id" bigserial PRIMARY KEY,
    "tip_id" integer NOT NULL UNIQUE REFERENCES "tips"("id") ON DELETE RESTRICT,
    "observation_id" bigint NOT NULL UNIQUE
      REFERENCES "record_observations"("id") ON DELETE RESTRICT,
    "run_id" bigint NOT NULL REFERENCES "observer_runs"("run_id") ON DELETE RESTRICT
      DEFERRABLE INITIALLY DEFERRED,
    "applied_at" timestamptz NOT NULL,
    "database_role" text NOT NULL
  );

  CREATE TABLE "restoration_log" (
    "id" bigserial PRIMARY KEY,
    "entry_kind" text NOT NULL CHECK ("entry_kind" IN
      ('RESTORE_STARTED', 'REAPPLIED', 'RECONCILED', 'SIGNED_OFF', 'FREEZE_SET', 'FREEZE_CLEARED')),
    "area" text CHECK ("area" IN
      ('PUBLICATION_EVIDENCE', 'ACCOUNTS', 'SUBSCRIPTIONS', 'PAYMENTS', 'INVOICES')),
    "evidence_ref" text,
    "comparison_exit" integer,
    "detail" jsonb,
    "recorded_at" timestamptz NOT NULL,
    "database_role" text NOT NULL,
    CHECK ("entry_kind" <> 'RECONCILED' OR ("area" IS NOT NULL AND "evidence_ref" IS NOT NULL)),
    CHECK ("area" IS NULL OR "entry_kind" = 'RECONCILED'),
    CHECK ("comparison_exit" IS NULL OR "area" = 'PUBLICATION_EVIDENCE')
  );
`

const FUNCTIONS = `
  -- True when this transaction runs with the owner's identity: as the owner,
  -- or inside a SECURITY DEFINER function the owner owns. Never true for the
  -- runtime or the observer role in their own right, whatever they are
  -- granted.
  CREATE OR REPLACE FUNCTION sc023_acting_as_owner(relation regclass)
  RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT current_user = pg_catalog.pg_get_userbyid(c.relowner)
      FROM pg_catalog.pg_class c WHERE c.oid = relation
  $$;

  CREATE OR REPLACE FUNCTION record_settings_validate()
  RETURNS TRIGGER AS $$
  DECLARE
    fixture boolean := sc023_is_disposable_database();
    i integer := NEW.observer_interval_seconds;
    b integer := NEW.observer_run_bound_seconds;
  BEGIN
    IF NOT sc023_acting_as_owner(TG_RELID) THEN
      RAISE EXCEPTION 'record_settings can only be changed by the schema owner'
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Production constraints, unless BOTH SC-022 markers hold right now.
    IF i < 1 OR i > 60 THEN
      RAISE EXCEPTION 'observer_interval_seconds must be between 1 and 60' ${REFUSE};
    END IF;
    IF b < 1 OR b >= i THEN
      RAISE EXCEPTION 'observer_run_bound_seconds must be at least 1 and below the interval' ${REFUSE};
    END IF;
    IF NEW.gap_tolerance_seconds <> 3 * i THEN
      RAISE EXCEPTION 'gap_tolerance_seconds must be 3 x the interval' ${REFUSE};
    END IF;
    IF NEW.heartbeat_max_age_seconds < 2 * i + b THEN
      RAISE EXCEPTION 'heartbeat_max_age_seconds must be at least 2 x interval + B' ${REFUSE};
    END IF;
    IF NEW.postponement_notice_seconds <> 3600 THEN
      RAISE EXCEPTION 'postponement_notice_seconds is fixed at 3600 by D-025' ${REFUSE};
    END IF;

    IF fixture THEN
      IF NEW.publication_margin_seconds < 2 * (i + b) THEN
        RAISE EXCEPTION 'publication_margin_seconds must be at least 2 x (interval + B)' ${REFUSE};
      END IF;
    ELSE
      IF NEW.publication_margin_seconds < 2 * (i + b) + 30 THEN
        RAISE EXCEPTION
          'publication_margin_seconds must be at least 2 x (interval + B) + 30 outside a disposable database'
          ${REFUSE};
      END IF;
      IF NEW.fixture_run_delay_ms <> 0 THEN
        RAISE EXCEPTION 'fixture_run_delay_ms must be 0 outside a disposable database' ${REFUSE};
      END IF;
    END IF;

    NEW.updated_at := now();
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  -- Every evidence table: append-only without exception.
  CREATE OR REPLACE FUNCTION record_evidence_append_only()
  RETURNS TRIGGER AS $$
  BEGIN
    RAISE EXCEPTION '% is append-only (attempted %)', TG_TABLE_NAME, TG_OP ${REFUSE};
  END;
  $$ LANGUAGE plpgsql;

  -- Who may insert, and what the database stamps regardless of the caller.
  CREATE OR REPLACE FUNCTION record_evidence_prepare()
  RETURNS TRIGGER AS $$
  DECLARE
    run_text text := current_setting('sazejchytre.observer_run', true);
    basis_text text := current_setting('sazejchytre.observer_basis', true);
  BEGIN
    IF NOT sc023_acting_as_owner(TG_RELID) THEN
      RAISE EXCEPTION '% is written only by the database (observer, migration or trigger), not by %',
        TG_TABLE_NAME, current_user USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF TG_TABLE_NAME = 'restoration_log' THEN
      NEW.recorded_at := clock_timestamp();
      NEW.database_role := session_user;
      RETURN NEW;
    END IF;

    IF TG_TABLE_NAME = 'event_history' THEN
      IF COALESCE(current_setting('sazejchytre.event_history_writer', true), '') <> 'on'
         AND COALESCE(basis_text, '') <> 'MIGRATION' THEN
        RAISE EXCEPTION 'event_history is written only by the event trigger' ${REFUSE};
      END IF;
      NEW.recorded_at := clock_timestamp();
      NEW.database_role := session_user;
      NEW.transaction_id := pg_current_xact_id()::text;
      NEW.origin := CASE WHEN COALESCE(basis_text, '') = 'MIGRATION' THEN 'MIGRATION' ELSE 'TRIGGER' END;
      RETURN NEW;
    END IF;

    IF TG_TABLE_NAME = 'record_observations' THEN
      IF NEW.basis = 'OBSERVER' THEN
        IF run_text IS NULL OR run_text = '' OR NEW.observed_run_id::text <> run_text THEN
          RAISE EXCEPTION 'an observer observation is written only inside its observer run' ${REFUSE};
        END IF;
      ELSIF NEW.basis = 'MIGRATION' THEN
        IF COALESCE(basis_text, '') <> 'MIGRATION' THEN
          RAISE EXCEPTION 'a migration observation is written only by its migration' ${REFUSE};
        END IF;
      ELSIF NEW.basis = 'FIXTURE' THEN
        IF NOT sc023_is_disposable_database()
           OR COALESCE(current_setting('sazejchytre.fixture_publication', true), '') <> 'backdate'
           OR COALESCE(basis_text, '') <> 'FIXTURE' THEN
          RAISE EXCEPTION 'a fixture observation needs both disposable-database markers and the fixture flag' ${REFUSE};
        END IF;
      END IF;
      NEW.observer_role := session_user;
      RETURN NEW;
    END IF;

    -- observer_runs and cancellation_applications: only inside a run.
    IF run_text IS NULL OR run_text = '' THEN
      RAISE EXCEPTION '% is written only inside an observer run', TG_TABLE_NAME ${REFUSE};
    END IF;
    IF TG_TABLE_NAME = 'observer_runs' THEN
      IF NEW.run_id::text <> run_text THEN
        RAISE EXCEPTION 'observer run row % does not belong to run %', NEW.run_id, run_text ${REFUSE};
      END IF;
      NEW.observer_role := session_user;
      NEW.finished_at := clock_timestamp();
    ELSE
      IF NEW.run_id::text <> run_text THEN
        RAISE EXCEPTION 'cancellation application does not belong to run %', run_text ${REFUSE};
      END IF;
      NEW.applied_at := clock_timestamp();
      NEW.database_role := session_user;
    END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  -- Every insert of an event, and every change of its start or status.
  CREATE OR REPLACE FUNCTION sporting_events_record_history()
  RETURNS TRIGGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  DECLARE
    kind text;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      kind := 'INSERT';
    ELSIF NEW.starts_at IS DISTINCT FROM OLD.starts_at
          AND NEW.status IS DISTINCT FROM OLD.status THEN
      kind := 'START_AND_STATUS';
    ELSIF NEW.starts_at IS DISTINCT FROM OLD.starts_at THEN
      kind := 'START';
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
      kind := 'STATUS';
    ELSE
      RETURN NULL;
    END IF;

    PERFORM set_config('sazejchytre.event_history_writer', 'on', true);
    INSERT INTO "event_history"
      (event_id, change_kind, old_starts_at, new_starts_at, old_status, new_status,
       reason, administrator_id, database_role, transaction_id, recorded_at, origin)
    VALUES
      (NEW.id, kind,
       CASE WHEN TG_OP = 'UPDATE' THEN OLD.starts_at END, NEW.starts_at,
       CASE WHEN TG_OP = 'UPDATE' THEN OLD.status::text END, NEW.status::text,
       CASE WHEN TG_OP = 'UPDATE' AND NEW.status_change_reason IS DISTINCT FROM OLD.status_change_reason
            THEN NEW.status_change_reason
            WHEN TG_OP = 'INSERT' THEN NEW.status_change_reason END,
       NEW.changed_by_id, session_user, '', clock_timestamp(), 'TRIGGER');
    PERFORM set_config('sazejchytre.event_history_writer', '', true);

    RETURN NULL;
  END;
  $$;
  REVOKE ALL ON FUNCTION sporting_events_record_history() FROM PUBLIC;

  -- An attribution belongs to the write that sets it. The application stamps
  -- updated_at on every write and sets changed_by_id from the session; a write
  -- that leaves updated_at untouched did not come through it, so a stale
  -- administrator id from an earlier write is cleared instead of being copied
  -- into the history of this change.
  CREATE OR REPLACE FUNCTION sporting_events_attribution_scope()
  RETURNS TRIGGER AS $$
  BEGIN
    IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
      NEW.changed_by_id := NULL;
    END IF;
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

const TRIGGERS = `
  CREATE TRIGGER record_settings_validate
  BEFORE INSERT OR UPDATE ON "record_settings"
  FOR EACH ROW EXECUTE FUNCTION record_settings_validate();

  CREATE TRIGGER record_settings_no_delete
  BEFORE DELETE ON "record_settings"
  FOR EACH ROW EXECUTE FUNCTION record_evidence_append_only();

  CREATE TRIGGER record_settings_no_truncate
  BEFORE TRUNCATE ON "record_settings"
  FOR EACH STATEMENT EXECUTE FUNCTION tip_record_block_truncate();

  CREATE TRIGGER sporting_events_attribution_scope
  BEFORE UPDATE ON "sporting_events"
  FOR EACH ROW EXECUTE FUNCTION sporting_events_attribution_scope();

  CREATE TRIGGER sporting_events_record_history
  AFTER INSERT OR UPDATE ON "sporting_events"
  FOR EACH ROW EXECUTE FUNCTION sporting_events_record_history();
` +
  EVIDENCE.map(
    (table) => `
  CREATE TRIGGER ${table}_prepare
  BEFORE INSERT ON "${table}"
  FOR EACH ROW EXECUTE FUNCTION record_evidence_prepare();

  CREATE TRIGGER ${table}_append_only
  BEFORE UPDATE OR DELETE ON "${table}"
  FOR EACH ROW EXECUTE FUNCTION record_evidence_append_only();

  CREATE TRIGGER ${table}_no_truncate
  BEFORE TRUNCATE ON "${table}"
  FOR EACH STATEMENT EXECUTE FUNCTION tip_record_block_truncate();
`,
  ).join('')

/**
 * The runtime gets SELECT on exactly the four readable evidence tables and
 * nothing else on any evidence object. Default privileges hand every new
 * table to it in full, so this takes all of that back from every role but
 * the owner, then gives SELECT back to the roles that write tips.
 */
const PRIVILEGES = `
  DO $$
  DECLARE
    rel text;
    grantee text;
  BEGIN
    FOREACH rel IN ARRAY ARRAY[${[...RUNTIME_READABLE, ...OBSERVER_ONLY]
      .map((t) => `'${t}'`)
      .join(', ')}, 'observer_runs_run_id_seq',
      'event_history_id_seq', 'record_observations_id_seq',
      'cancellation_applications_id_seq', 'restoration_log_id_seq'] LOOP
      EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', rel);
      FOR grantee IN
        SELECT DISTINCT pg_catalog.pg_get_userbyid(a.grantee)
          FROM pg_catalog.pg_class c, LATERAL aclexplode(c.relacl) a
         WHERE c.oid = rel::regclass AND a.grantee <> c.relowner AND a.grantee <> 0
      LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', rel, grantee);
      END LOOP;
    END LOOP;

    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_roles r
       WHERE NOT r.rolsuper AND r.rolname !~ '^pg_'
         AND r.oid <> (SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.tips'::regclass)
         AND pg_catalog.has_table_privilege(r.oid, 'public.tips', 'INSERT')
    LOOP
      ${RUNTIME_READABLE.map((t) => `EXECUTE format('GRANT SELECT ON %I TO %I', '${t}', grantee);`).join('\n      ')}
    END LOOP;
  END
  $$;
`

export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TABLE "sporting_events" ADD COLUMN "status_change_reason" varchar;
  ALTER TABLE "sporting_events" ADD COLUMN "changed_by_id" integer;
  ALTER TABLE "sporting_events" ADD CONSTRAINT "sporting_events_changed_by_id_users_id_fk" FOREIGN KEY ("changed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  CREATE INDEX "sporting_events_changed_by_idx" ON "sporting_events" USING btree ("changed_by_id");`)

  await db.execute(sql.raw(TABLES))
  await db.execute(sql.raw(FUNCTIONS))

  // The settings row: the fixture column only when both SC-022 markers hold
  // as this migration runs; the production column everywhere else.
  await db.execute(sql`
    INSERT INTO "record_settings"
      (observer_interval_seconds, observer_run_bound_seconds, publication_margin_seconds,
       heartbeat_max_age_seconds, gap_tolerance_seconds, postponement_notice_seconds,
       fixture_run_delay_ms, writes_frozen)
    SELECT CASE WHEN f THEN 2 ELSE 15 END, CASE WHEN f THEN 1 ELSE 10 END,
           CASE WHEN f THEN 6 ELSE 120 END, CASE WHEN f THEN 5 ELSE 60 END,
           CASE WHEN f THEN 6 ELSE 45 END, 3600, 0, false
      FROM (SELECT sc023_is_disposable_database() AS f) m;
  `)

  // A baseline history row for every event that exists already: what it says
  // today, recorded as written by this migration.
  await db.execute(sql`
    SELECT set_config('sazejchytre.observer_basis', 'MIGRATION', true);
    INSERT INTO "event_history"
      (event_id, change_kind, new_starts_at, new_status, database_role, transaction_id,
       recorded_at, origin)
    SELECT e.id, 'BASELINE', e.starts_at, e.status::text, '', '', now(), 'MIGRATION'
      FROM "sporting_events" e ORDER BY e.id;
    SELECT set_config('sazejchytre.observer_basis', '', true);
  `)

  await db.execute(sql.raw(TRIGGERS))
  await db.execute(sql.raw(PRIVILEGES))

  payload.logger.info('SC-023 observer evidence tables, settings and event history installed.')
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "observer_runs")
         OR EXISTS (SELECT 1 FROM "record_observations")
         OR EXISTS (SELECT 1 FROM "cancellation_applications")
         OR EXISTS (SELECT 1 FROM "restoration_log")
         OR EXISTS (SELECT 1 FROM "event_history") THEN
        RAISE EXCEPTION
          'refusing to roll back: observer evidence or event history exists and this rollback would destroy it'
          USING ERRCODE = 'object_in_use',
                HINT = 'Production is recovered by branch, restore or backup, never by a rollback (D-025).';
      END IF;
    END
    $$;
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS sporting_events_record_history ON "sporting_events";
    DROP TABLE IF EXISTS "cancellation_applications";
    DROP TABLE IF EXISTS "record_observations";
    DROP TABLE IF EXISTS "event_history";
    DROP TABLE IF EXISTS "observer_runs";
    DROP TABLE IF EXISTS "observer_run_lock";
    DROP TABLE IF EXISTS "restoration_log";
    DROP TABLE IF EXISTS "record_settings";
    DROP TRIGGER IF EXISTS sporting_events_attribution_scope ON "sporting_events";
    DROP FUNCTION IF EXISTS sporting_events_attribution_scope();
    DROP FUNCTION IF EXISTS sporting_events_record_history();
    DROP FUNCTION IF EXISTS record_evidence_prepare();
    DROP FUNCTION IF EXISTS record_evidence_append_only();
    DROP FUNCTION IF EXISTS record_settings_validate();
    DROP FUNCTION IF EXISTS sc023_acting_as_owner(regclass);
  `)

  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TABLE "sporting_events" DROP CONSTRAINT "sporting_events_changed_by_id_users_id_fk";
  
  DROP INDEX "sporting_events_changed_by_idx";
  ALTER TABLE "sporting_events" DROP COLUMN "status_change_reason";
  ALTER TABLE "sporting_events" DROP COLUMN "changed_by_id";`)
}
