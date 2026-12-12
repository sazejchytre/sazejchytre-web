import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-025: honest-path margin, observer heartbeat and recovery freeze.
 *
 * HONEST PATH (14.7). A publication and a cancellation request are refused,
 * on the clock read after the tip and event locks:
 *  - within `publication_margin_seconds` of the tip's deadline D;
 *  - when the last completed observer run finished longer ago than
 *    `heartbeat_max_age_seconds`, read through
 *    `sc023_observer_heartbeat_fresh()`, a SECURITY DEFINER function that
 *    returns only a boolean and is the one observer-side object the runtime
 *    role may execute.
 * Each refusal is in Czech, for the administrator. These refusals protect
 * the honest path; the guarantee is the observer's verdict. A back-dated
 * fixture publication (F1: both SC-022 markers and the seed's session flag)
 * is exempt from both.
 *
 * FREEZE (14.12). While `record_settings.writes_frozen` is set, every write
 * to the record (tips, legs, audit events, corrections, events, competitions,
 * sports) is refused by a statement trigger, and the observer is a no-op
 * (`observe_records()`). Setting and clearing the freeze is logged in
 * `restoration_log` (FREEZE_SET, FREEZE_CLEARED). Clearing is refused unless
 * a RESTORE_STARTED entry follows the latest FREEZE_SET, each of the five
 * areas has a RECONCILED entry after it (the latest PUBLICATION_EVIDENCE
 * entry with comparison_exit 0), and a SIGNED_OFF entry follows them.
 *
 * Honest limit: billing tables are not frozen, and `ALTER ROLE ... LOGIN`
 * cannot be guarded by a trigger; the runbook in `docs/DATABASE.md` covers
 * both. The owner can disable these triggers; that is the documented
 * re-apply step of a restore, not a path the runtime has.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const FROZEN_TABLES = [
  'tips',
  'tip_selections',
  'tip_audit_events',
  'tip_corrections',
  'sporting_events',
  'competitions',
  'sports',
] as const

const FUNCTIONS = `
  -- True when the last completed observer run finished within the heartbeat
  -- age. Returns nothing else about the observer.
  CREATE OR REPLACE FUNCTION sc023_observer_heartbeat_fresh()
  RETURNS boolean
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_catalog AS $$
    SELECT COALESCE(
      (SELECT max(r.finished_at) FROM observer_runs r)
        >= clock_timestamp() - make_interval(secs => s.heartbeat_max_age_seconds),
      false)
      FROM record_settings s WHERE s.id = 1
  $$;
  REVOKE ALL ON FUNCTION sc023_observer_heartbeat_fresh() FROM PUBLIC;

  -- The honest-path checks. The caller has taken the tip and event locks.
  CREATE OR REPLACE FUNCTION sc023_honest_path(tip integer, subject text)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  DECLARE
    s record_settings%ROWTYPE;
    now_at timestamptz;
    d timestamptz;
    what text := CASE subject WHEN 'PUBLICATION' THEN 'Tip nelze publikovat'
                              ELSE 'Žádost o zrušení tipu nelze podat' END;
  BEGIN
    -- F1: a back-dated fixture publication, with both SC-022 markers and the
    -- seed's session flag.
    IF subject = 'PUBLICATION' AND sc023_is_disposable_database()
       AND COALESCE(current_setting('sazejchytre.fixture_publication', true), '') = 'backdate' THEN
      RETURN;
    END IF;

    SELECT * INTO s FROM record_settings WHERE id = 1;

    IF NOT sc023_observer_heartbeat_fresh() THEN
      RAISE EXCEPTION
        '%: nezávislý pozorovatel databáze teď neběží (poslední dokončený běh je starší než % s). Zkuste to znovu, až pozorovatel opět poběží.',
        what, s.heartbeat_max_age_seconds
        USING ERRCODE = 'object_not_in_prerequisite_state',
              HINT = 'Stav pozorovatele ukáže diagnostika záznamu (observer health), viz docs/DATABASE.md.';
    END IF;

    now_at := clock_timestamp();
    d := sc023_tip_deadline(tip, now_at, s.postponement_notice_seconds);

    IF d IS NULL OR now_at >= d - make_interval(secs => s.publication_margin_seconds) THEN
      RAISE EXCEPTION
        '%: do termínu (začátek nejbližší události tipu, %) zbývá méně než povinná rezerva % s. Nezávislý pozorovatel by zápis nestihl ověřit před termínem.',
        what, d, s.publication_margin_seconds ${REFUSE};
    END IF;
  END;
  $$;
  REVOKE ALL ON FUNCTION sc023_honest_path(integer, text) FROM PUBLIC;

  -- Fires after tips_immutable_after_publication (trigger order is by name),
  -- which has locked the events in id order; the same lock is taken again
  -- here so the check never depends on that order.
  CREATE OR REPLACE FUNCTION tips_publication_honest_path()
  RETURNS TRIGGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  BEGIN
    PERFORM 1 FROM sporting_events e
      WHERE e.id IN (SELECT s.sporting_event_id FROM tip_selections s WHERE s.tip_id = NEW.id)
      ORDER BY e.id FOR NO KEY UPDATE;
    PERFORM sc023_honest_path(NEW.id, 'PUBLICATION');
    RETURN NEW;
  END;
  $$;
  REVOKE ALL ON FUNCTION tips_publication_honest_path() FROM PUBLIC;

  -- Fires after tip_audit_events_prepare, which has locked the tip; the
  -- events are locked after it, in id order, as for a void.
  CREATE OR REPLACE FUNCTION tip_audit_events_request_honest_path()
  RETURNS TRIGGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  BEGIN
    PERFORM 1 FROM sporting_events e
      WHERE e.id IN (SELECT s.sporting_event_id FROM tip_selections s WHERE s.tip_id = NEW.tip_id)
      ORDER BY e.id FOR SHARE;
    PERFORM sc023_honest_path(NEW.tip_id, 'REQUEST');
    RETURN NEW;
  END;
  $$;
  REVOKE ALL ON FUNCTION tip_audit_events_request_honest_path() FROM PUBLIC;

  -- Every write to the record while a recovery is in progress.
  CREATE OR REPLACE FUNCTION record_writes_frozen()
  RETURNS TRIGGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  BEGIN
    IF (SELECT s.writes_frozen FROM record_settings s WHERE s.id = 1) THEN
      RAISE EXCEPTION
        'Záznam je zmrazen kvůli obnově databáze. Zápis (% do %) je odmítnut, dokud vlastník obnovu neuzavře.',
        TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'object_not_in_prerequisite_state',
              HINT = 'Postup obnovy je v docs/DATABASE.md.';
    END IF;
    RETURN NULL;
  END;
  $$;
  REVOKE ALL ON FUNCTION record_writes_frozen() FROM PUBLIC;

  -- Fires after record_settings_validate (by name), which has already
  -- refused anyone but the owner.
  CREATE OR REPLACE FUNCTION record_settings_freeze_guard()
  RETURNS TRIGGER AS $$
  DECLARE
    last_freeze bigint;
    started bigint;
    missing text[];
    last_reconciled bigint;
    publication_exit integer;
    signed bigint;
  BEGIN
    IF NEW.writes_frozen IS NOT DISTINCT FROM OLD.writes_frozen THEN
      RETURN NEW;
    END IF;

    IF NEW.writes_frozen THEN
      INSERT INTO restoration_log (entry_kind, recorded_at, database_role)
      VALUES ('FREEZE_SET', clock_timestamp(), '');
      RETURN NEW;
    END IF;

    SELECT max(id) INTO last_freeze FROM restoration_log WHERE entry_kind = 'FREEZE_SET';
    SELECT max(id) INTO started FROM restoration_log WHERE entry_kind = 'RESTORE_STARTED';

    IF started IS NULL OR (last_freeze IS NOT NULL AND started < last_freeze) THEN
      RAISE EXCEPTION
        'writes_frozen cannot be cleared: no RESTORE_STARTED entry follows the latest FREEZE_SET'
        ${REFUSE};
    END IF;

    WITH latest AS (
      SELECT DISTINCT ON (r.area) r.area, r.id, r.comparison_exit
        FROM restoration_log r
       WHERE r.entry_kind = 'RECONCILED' AND r.id > started
       ORDER BY r.area, r.id DESC
    )
    SELECT COALESCE(array_agg(a.area ORDER BY a.area) FILTER (WHERE l.area IS NULL), '{}'),
           max(l.id),
           max(l.comparison_exit) FILTER (WHERE l.area = 'PUBLICATION_EVIDENCE')
      INTO missing, last_reconciled, publication_exit
      FROM unnest(ARRAY['PUBLICATION_EVIDENCE', 'ACCOUNTS', 'SUBSCRIPTIONS', 'PAYMENTS', 'INVOICES']) AS a(area)
      LEFT JOIN latest l ON l.area = a.area;

    IF cardinality(missing) > 0 THEN
      RAISE EXCEPTION
        'writes_frozen cannot be cleared: no RECONCILED entry since restore % for %',
        started, array_to_string(missing, ', ') ${REFUSE};
    END IF;

    IF publication_exit IS DISTINCT FROM 0 THEN
      RAISE EXCEPTION
        'writes_frozen cannot be cleared: the latest PUBLICATION_EVIDENCE entry references a comparison that exited %, not 0',
        COALESCE(publication_exit::text, 'nothing') ${REFUSE};
    END IF;

    SELECT max(id) INTO signed FROM restoration_log
     WHERE entry_kind = 'SIGNED_OFF' AND id > last_reconciled;

    IF signed IS NULL THEN
      RAISE EXCEPTION
        'writes_frozen cannot be cleared: no SIGNED_OFF entry follows the reconciliation'
        ${REFUSE};
    END IF;

    INSERT INTO restoration_log (entry_kind, detail, recorded_at, database_role)
    VALUES ('FREEZE_CLEARED', jsonb_build_object('restore', started, 'signed_off', signed),
            clock_timestamp(), '');
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

const TRIGGERS = `
  CREATE TRIGGER tips_publication_honest_path
  BEFORE UPDATE ON "tips"
  FOR EACH ROW
  WHEN (OLD.status::text = 'DRAFT' AND NEW.status::text = 'PUBLISHED')
  EXECUTE FUNCTION tips_publication_honest_path();

  CREATE TRIGGER tip_audit_events_request_honest_path
  BEFORE INSERT ON "tip_audit_events"
  FOR EACH ROW
  WHEN (NEW.type::text = 'CANCELLATION_REQUESTED')
  EXECUTE FUNCTION tip_audit_events_request_honest_path();

  CREATE TRIGGER record_settings_validate_freeze
  BEFORE UPDATE ON "record_settings"
  FOR EACH ROW EXECUTE FUNCTION record_settings_freeze_guard();

  ${FROZEN_TABLES.map(
    (table) => `CREATE TRIGGER ${table}_writes_frozen
  BEFORE INSERT OR UPDATE OR DELETE ON "${table}"
  FOR EACH STATEMENT EXECUTE FUNCTION record_writes_frozen();`,
  ).join('\n\n  ')}
`

/** The heartbeat is executable by the roles that write tips, like the evidence SELECT grants. */
const PRIVILEGES = `
  DO $$
  DECLARE
    grantee text;
  BEGIN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_roles r
       WHERE NOT r.rolsuper AND r.rolname !~ '^pg_'
         AND r.oid <> (SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'public.tips'::regclass)
         AND pg_catalog.has_table_privilege(r.oid, 'public.tips', 'INSERT')
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION sc023_observer_heartbeat_fresh() TO %I', grantee);
    END LOOP;
  END
  $$;
`

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(FUNCTIONS))
  await db.execute(sql.raw(TRIGGERS))
  await db.execute(sql.raw(PRIVILEGES))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    BEGIN
      IF (SELECT writes_frozen FROM "record_settings" WHERE id = 1) THEN
        RAISE EXCEPTION
          'refusing to roll back: writes are frozen for a recovery, and this rollback would lift the freeze'
          USING ERRCODE = 'object_in_use';
      END IF;
    END
    $$;
  `)

  await db.execute(
    sql.raw(`
    ${FROZEN_TABLES.map((table) => `DROP TRIGGER IF EXISTS ${table}_writes_frozen ON "${table}";`).join('\n    ')}
    DROP TRIGGER IF EXISTS record_settings_validate_freeze ON "record_settings";
    DROP TRIGGER IF EXISTS tip_audit_events_request_honest_path ON "tip_audit_events";
    DROP TRIGGER IF EXISTS tips_publication_honest_path ON "tips";
    DROP FUNCTION IF EXISTS record_settings_freeze_guard();
    DROP FUNCTION IF EXISTS record_writes_frozen();
    DROP FUNCTION IF EXISTS tip_audit_events_request_honest_path();
    DROP FUNCTION IF EXISTS tips_publication_honest_path();
    DROP FUNCTION IF EXISTS sc023_honest_path(integer, text);
    DROP FUNCTION IF EXISTS sc023_observer_heartbeat_fresh();
  `),
  )
}
