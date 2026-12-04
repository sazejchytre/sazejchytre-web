import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-025: the observer function and publication verdicts.
 *
 * `observe_records()` is the only writer of observations. It is SECURITY
 * DEFINER, owned by the owner, with a fixed search_path, and EXECUTE is
 * revoked from PUBLIC; the deployment step grants it to the observer role.
 * The job runs it as exactly one statement, `SELECT observe_records()`.
 *
 * THE BOUND. No timeout in a SET clause or SET LOCAL is relied on: neither
 * bounds a statement that is already running. The bound B is the observer
 * role's own default `statement_timeout` (and on PostgreSQL 17 also
 * `transaction_timeout`), which prevails when the session receives the
 * statement. The function refuses, before doing anything, unless the
 * prevailing `statement_timeout` equals B and is not zero, the transaction is
 * READ COMMITTED and the server is not in recovery. While writes are frozen it
 * returns without a run row. B bounds execution, not commit latency.
 *
 * A RUN, inside the one call:
 *  1. the run lock, FOR UPDATE NOWAIT on a row no other role can lock; busy
 *     means return;
 *  2. scan_started_at := clock_timestamp(), before the scan;
 *  3. ONE scanning statement at READ COMMITTED, with its own snapshot taken
 *     after step 2, inserting an observation and its verdict for every
 *     committed subject that has none: no LIMIT, no SKIP LOCKED, no window;
 *     rows written by the current transaction are skipped; deadlines are
 *     read from committed rows in that same snapshot, and event changes are
 *     observed by the same statement;
 *  4. the run row.
 * A failed, timed-out or rolled-back run leaves nothing, and only run rows
 * are ever used as evidence of absence.
 *
 * VERDICTS, written once: VALID when observed_at + B < D; LATE
 * PROVEN_AFTER_DEADLINE when the previous completed run started its scan at
 * or after D; OBSERVER_GAP when that run is missing or further back than the
 * gap tolerance; LATE NOT_DETERMINED otherwise. Tips already published when
 * this migration runs are recorded as PRE_VERIFICATION, basis MIGRATION.
 *
 * FIXTURE EXCEPTIONS: a back-dated fixture publication (F1) gets a FIXTURE
 * observation (F2), and an observer run may be delayed by
 * fixture_run_delay_ms (F4), each only with both SC-022 markers.
 */


const DEADLINE = `
  -- The deadline of one event for one leg, as D-025 section 4: the earliest
  -- of the leg's snapshot start, the current start, every start in the
  -- history except one replaced by a change observed at least the notice
  -- period before it, and any recorded change to a started or finished status.
  -- A change not observed yet counts as observed at as_of. STABLE, so it reads
  -- the snapshot of the statement that calls it.
  CREATE OR REPLACE FUNCTION sc023_event_deadline(
    event integer, snapshot_start timestamptz, as_of timestamptz, notice integer)
  RETURNS timestamptz LANGUAGE sql STABLE AS $$
    SELECT LEAST(
      snapshot_start,
      (SELECT e.starts_at FROM sporting_events e WHERE e.id = event),
      (SELECT min(h.new_starts_at) FROM event_history h
        WHERE h.event_id = event AND h.new_starts_at IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM event_history r
              LEFT JOIN record_observations o
                ON o.event_history_id = r.id AND o.subject_kind = 'EVENT_CHANGE'
             WHERE r.event_id = event AND r.id > h.id
               AND r.old_starts_at IS NOT DISTINCT FROM h.new_starts_at
               AND r.new_starts_at IS DISTINCT FROM r.old_starts_at
               AND COALESCE(o.observed_at, as_of)
                   <= h.new_starts_at - make_interval(secs => notice))),
      (SELECT min(h.recorded_at) FROM event_history h
        WHERE h.event_id = event AND h.new_status IN ('LIVE', 'FINISHED'))
    )
  $$;

  -- The deadline of a tip: the earliest over its legs.
  CREATE OR REPLACE FUNCTION sc023_tip_deadline(tip integer, as_of timestamptz, notice integer)
  RETURNS timestamptz LANGUAGE sql STABLE AS $$
    SELECT min(sc023_event_deadline(s.sporting_event_id, s.snapshot_starts_at, as_of, notice))
      FROM tip_selections s WHERE s.tip_id = tip
  $$;
`

const OBSERVER = `
  CREATE OR REPLACE FUNCTION observe_records()
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  DECLARE
    s record_settings%ROWTYPE;
    b interval;
    tol interval;
    run bigint;
    scan_start timestamptz;
    prev_scan timestamptz;
    n_observed integer;
    scanned timestamptz;
  BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'observer refused: it runs only at READ COMMITTED, not %',
        current_setting('transaction_isolation') USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    IF pg_is_in_recovery() THEN
      RAISE EXCEPTION 'observer refused: the server is in recovery'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;

    SELECT * INTO s FROM record_settings WHERE id = 1;
    b := make_interval(secs => s.observer_run_bound_seconds);

    -- The bound is the role's own default, prevailing when the statement was
    -- received. Nothing set inside this function could bound it.
    IF current_setting('statement_timeout')::interval = interval '0'
       OR current_setting('statement_timeout')::interval <> b THEN
      RAISE EXCEPTION 'observer refused: the prevailing statement_timeout (%) must equal the run bound (%)',
        current_setting('statement_timeout'), b USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;

    -- A recovery in progress: no run, and so no evidence.
    IF s.writes_frozen THEN
      RETURN NULL;
    END IF;

    -- 1. The run lock. Busy means another run is in progress.
    BEGIN
      PERFORM 1 FROM observer_run_lock WHERE id = 1 FOR UPDATE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
      RETURN NULL;
    END;

    -- F4: a delay injected into the run, to test the bound. Fixture only.
    IF s.fixture_run_delay_ms > 0 AND sc023_is_disposable_database() THEN
      PERFORM pg_sleep(s.fixture_run_delay_ms / 1000.0);
    END IF;

    SELECT max(r.scan_started_at) INTO prev_scan FROM observer_runs r;
    run := nextval('observer_runs_run_id_seq');
    PERFORM set_config('sazejchytre.observer_run', run::text, true);
    tol := make_interval(secs => s.gap_tolerance_seconds);

    -- 2. Before the scan.
    scan_start := clock_timestamp();

    -- 3. The scan: one statement, one snapshot.
    WITH chg AS (
      SELECT h.id AS event_history_id, x.obs
        FROM event_history h
        CROSS JOIN LATERAL (SELECT clock_timestamp() AS obs) x
       WHERE h.xmin <> pg_current_xact_id()::xid
         AND NOT EXISTS (SELECT 1 FROM record_observations o
                          WHERE o.subject_kind = 'EVENT_CHANGE' AND o.event_history_id = h.id)
    ), pub AS (
      SELECT t.id AS tip_id, x.obs,
             sc023_tip_deadline(t.id, x.obs, s.postponement_notice_seconds) AS d
        FROM tips t
        CROSS JOIN LATERAL (SELECT clock_timestamp() AS obs) x
       WHERE t.status::text <> 'DRAFT'
         AND t.xmin <> pg_current_xact_id()::xid
         AND NOT EXISTS (SELECT 1 FROM record_observations o
                          WHERE o.subject_kind = 'PUBLICATION' AND o.tip_id = t.id)
    ), judged AS (
      SELECT p.tip_id, p.obs, p.d,
             CASE WHEN p.obs + b < p.d THEN 'VALID'
                  WHEN prev_scan IS NOT NULL AND prev_scan >= p.d THEN 'LATE'
                  WHEN prev_scan IS NULL OR scan_start - prev_scan > tol THEN 'OBSERVER_GAP'
                  ELSE 'LATE' END AS verdict,
             CASE WHEN p.obs + b < p.d THEN NULL
                  WHEN prev_scan IS NOT NULL AND prev_scan >= p.d THEN 'PROVEN_AFTER_DEADLINE'
                  WHEN prev_scan IS NULL OR scan_start - prev_scan > tol THEN NULL
                  ELSE 'NOT_DETERMINED' END AS finding
        FROM pub p
    ), ins AS (
      INSERT INTO record_observations
        (subject_kind, tip_id, audit_event_id, event_history_id, observed_run_id,
         observed_at, not_before, deadline_at, verdict, finding, basis, decision, observer_role)
      SELECT 'EVENT_CHANGE', NULL::integer, NULL::integer, c.event_history_id, run,
             c.obs, prev_scan, NULL::timestamptz, 'RECORDED', NULL::text, 'OBSERVER', NULL::text, ''
        FROM chg c
      UNION ALL
      SELECT 'PUBLICATION', j.tip_id, NULL::integer, NULL::bigint, run,
             j.obs, prev_scan, j.d, j.verdict, j.finding, 'OBSERVER', NULL::text, ''
        FROM judged j
      RETURNING observed_at
    )
    SELECT count(*), max(observed_at) INTO n_observed, scanned FROM ins;

    -- 4. The run row: only now is this run evidence.
    INSERT INTO observer_runs
      (run_id, scan_started_at, scanned_at, finished_at, statement_timeout, lock_timeout,
       transaction_timeout, observed_count, accepted_count, rejected_count, applied_count,
       observer_role)
    VALUES
      (run, scan_start, COALESCE(scanned, clock_timestamp()), clock_timestamp(),
       current_setting('statement_timeout'), current_setting('lock_timeout'),
       current_setting('transaction_timeout', true), n_observed, 0, 0, 0, '');

    PERFORM set_config('sazejchytre.observer_run', '', true);
    RETURN run;
  END;
  $$;
  REVOKE ALL ON FUNCTION observe_records() FROM PUBLIC;
`

const FIXTURE_OBSERVATION = `
  -- F2: a back-dated fixture publication is observed in the same statement,
  -- with basis FIXTURE, one second after its stated time, so the seed's
  -- preview shows valid tips. Both SC-022 markers and the fixture flag are
  -- required; anywhere else nothing is written.
  CREATE OR REPLACE FUNCTION tips_fixture_observation()
  RETURNS TRIGGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
  DECLARE
    s record_settings%ROWTYPE;
    obs timestamptz;
    d timestamptz;
  BEGIN
    IF NOT (sc023_is_disposable_database()
            AND COALESCE(current_setting('sazejchytre.fixture_publication', true), '') = 'backdate') THEN
      RETURN NULL;
    END IF;

    SELECT * INTO s FROM record_settings WHERE id = 1;
    obs := NEW.published_at + interval '1 second';
    d := sc023_tip_deadline(NEW.id, obs, s.postponement_notice_seconds);

    PERFORM set_config('sazejchytre.observer_basis', 'FIXTURE', true);
    INSERT INTO record_observations
      (subject_kind, tip_id, observed_run_id, observed_at, not_before, deadline_at,
       verdict, finding, basis, observer_role)
    VALUES
      ('PUBLICATION', NEW.id, NULL, obs, NULL, d,
       CASE WHEN obs + make_interval(secs => s.observer_run_bound_seconds) < d
            THEN 'VALID' ELSE 'OBSERVER_GAP' END,
       NULL, 'FIXTURE', '');
    PERFORM set_config('sazejchytre.observer_basis', '', true);

    RETURN NULL;
  END;
  $$;
  REVOKE ALL ON FUNCTION tips_fixture_observation() FROM PUBLIC;
`

export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(DEADLINE))
  await db.execute(sql.raw(OBSERVER))
  await db.execute(sql.raw(FIXTURE_OBSERVATION))

  await db.execute(sql`
    CREATE TRIGGER tips_fixture_observation
    AFTER UPDATE ON "tips"
    FOR EACH ROW
    WHEN (OLD.status::text = 'DRAFT' AND NEW.status::text = 'PUBLISHED')
    EXECUTE FUNCTION tips_fixture_observation();
  `)

  // Tips published before this migration: PRE_VERIFICATION. No claim about
  // when they were committed, and never presented as verified.
  await db.execute(sql`
    SELECT set_config('sazejchytre.observer_basis', 'MIGRATION', true);
    INSERT INTO "record_observations"
      (subject_kind, tip_id, observed_at, verdict, basis, observer_role)
    SELECT 'PUBLICATION', t.id, now(), 'PRE_VERIFICATION', 'MIGRATION', ''
      FROM "tips" t
     WHERE t.status::text <> 'DRAFT'
       AND NOT EXISTS (SELECT 1 FROM "record_observations" o
                        WHERE o.subject_kind = 'PUBLICATION' AND o.tip_id = t.id)
     ORDER BY t.id;
    SELECT set_config('sazejchytre.observer_basis', '', true);
  `)

  const result = (await db.execute(sql`
    SELECT count(*)::int AS n FROM "record_observations" WHERE verdict = 'PRE_VERIFICATION'
  `)) as unknown as { rows?: { n?: unknown }[] }
  payload.logger.info(
    `SC-023 observer installed. Tips recorded as PRE_VERIFICATION: ${Number(result.rows?.[0]?.n ?? 0)}`,
  )
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "record_observations") OR EXISTS (SELECT 1 FROM "observer_runs") THEN
        RAISE EXCEPTION
          'refusing to roll back: observations or observer runs exist and this rollback would discard the verdicts'
          USING ERRCODE = 'object_in_use';
      END IF;
    END
    $$;
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS tips_fixture_observation ON "tips";
    DROP FUNCTION IF EXISTS tips_fixture_observation();
    DROP FUNCTION IF EXISTS observe_records();
    DROP FUNCTION IF EXISTS sc023_tip_deadline(integer, timestamptz, integer);
    DROP FUNCTION IF EXISTS sc023_event_deadline(integer, timestamptz, timestamptz, integer);
  `)
}
