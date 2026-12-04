import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-025: cancellation as a single observed request.
 *
 * A cancellation is no longer a status change an administrator makes. It is
 * a REQUEST, one per tip, ever: a `tip_audit_events` row of type
 * CANCELLATION_REQUESTED with a cancellation reason, a note and the session
 * attribution. The tip stays PUBLISHED. A unique partial index makes a second
 * request impossible; the trigger refuses it with a readable message first.
 *
 * The observer decides the request in the scan that observes it, and the
 * decision is terminal:
 *   ACCEPTED  the tip's publication verdict is VALID (from this or an earlier
 *             run), the request was observed before the deadline D, no leg
 *             has a recorded outcome and the tip is unsettled;
 *   REJECTED  otherwise. The tip settles normally, the request is disclosed.
 * The request's own verdict uses the publication rule (VALID when
 * observed_at + B < D); the decision uses the rule above.
 *
 * Applying an ACCEPTED request is a separate step of the same run, after the
 * scan: the observer locks the tip with SKIP LOCKED (the only place anything
 * is skipped), inserts the `cancellation_applications` row and a CANCELLED
 * audit event, and the existing closure trigger sets CANCELLED. A locked tip
 * is applied by a later run; contention delays the application, never the
 * decision.
 *
 * Refused by trigger:
 *  - a CANCELLED audit event or status outside the observer's application
 *    (the runtime role, or anyone without the run's application row);
 *  - any transition out of CANCELLED (unchanged, `tips_enforce_immutability`);
 *  - settling or voiding the tip, or recording a leg outcome, while its
 *    request is unobserved, or ACCEPTED and not yet applied. Nothing else
 *    blocks settlement.
 *
 * The commit-time cancellation deadline trigger of `…110249…` is dropped:
 * the observer's decision replaces it.
 *
 * Replaces `tip_audit_events_prepare()`, `tip_audit_events_apply_closure()`
 * and `tips_closure_requires_record()` (from `…110249…`) and
 * `observe_records()` (from `…215640…`); `down` restores them verbatim and
 * refuses while any request or application exists.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const NEW_FUNCTIONS = `
  CREATE OR REPLACE FUNCTION tip_audit_events_prepare()
  RETURNS TRIGGER AS $$
  DECLARE
    parent_status text;
    parent_settled timestamptz;
    leg_total integer;
    leg_decided integer;
    leg_live integer;
    corroborated boolean;
  BEGIN
    -- Every event, whatever its type, carries the database's own witness.
    NEW.recorded_at := now();
    NEW.database_role := session_user;
    NEW.transaction_id := pg_current_xact_id()::text;

    -- Attribution. An administrator id comes from the application's verified
    -- session; the display identity is rendered here, never an email address.
    -- Without an administrator, the writing database role is the actor, so a
    -- direct SQL write stays distinguishable in the stored record.
    IF NEW.author_id IS NOT NULL THEN
      NEW.actor := sc023_administrator_display(NEW.author_id);
      IF NEW.actor IS NULL THEN
        RAISE EXCEPTION 'unknown administrator %', NEW.author_id ${REFUSE};
      END IF;
    ELSE
      NEW.actor := 'db:' || session_user;
    END IF;

    -- A cancellation itself: written only by the observer applying an
    -- accepted request, after it has recorded the application in this run.
    IF NEW.type::text = 'CANCELLED' THEN
      SELECT t.status::text INTO parent_status FROM "tips" t
       WHERE t.id = NEW.tip_id FOR NO KEY UPDATE;

      IF NOT EXISTS (
           SELECT 1 FROM "cancellation_applications" c
            WHERE c.tip_id = NEW.tip_id
              AND c.run_id::text = COALESCE(current_setting('sazejchytre.observer_run', true), '')) THEN
        RAISE EXCEPTION
          'tip % is cancelled only by the observer applying an accepted request',
          NEW.tip_id ${REFUSE};
      END IF;

      IF parent_status IS DISTINCT FROM 'PUBLISHED' THEN
        RAISE EXCEPTION 'tip % is % and cannot be cancelled; only a PUBLISHED tip can',
          NEW.tip_id, COALESCE(parent_status, 'missing') ${REFUSE};
      END IF;

      RETURN NEW;
    END IF;

    -- A cancellation request: one per tip, ever, on a published, unsettled
    -- tip. The tip stays PUBLISHED; the observer decides.
    IF NEW.type::text = 'CANCELLATION_REQUESTED' THEN
      SELECT t.status::text, t.settled_at INTO parent_status, parent_settled
        FROM "tips" t WHERE t.id = NEW.tip_id FOR NO KEY UPDATE;

      IF parent_status IS DISTINCT FROM 'PUBLISHED' OR parent_settled IS NOT NULL THEN
        RAISE EXCEPTION
          'tip % is % and cannot take a cancellation request; only a PUBLISHED, unsettled tip can',
          NEW.tip_id, COALESCE(parent_status, 'missing') ${REFUSE};
      END IF;

      -- Read under the tip lock; the unique index is the final word.
      IF EXISTS (SELECT 1 FROM "tip_audit_events" a
                  WHERE a.tip_id = NEW.tip_id AND a.type::text = 'CANCELLATION_REQUESTED') THEN
        RAISE EXCEPTION
          'tip % already has a cancellation request; a tip takes one request, ever',
          NEW.tip_id ${REFUSE};
      END IF;

      IF NEW.reason IS NULL
         OR NEW.reason::text NOT IN ('PUBLISHED_IN_ERROR', 'MATERIAL_INFORMATION_CHANGED') THEN
        RAISE EXCEPTION 'a cancellation request for tip % needs a cancellation reason',
          NEW.tip_id ${REFUSE};
      END IF;

      IF NEW.note IS NULL OR char_length(btrim(NEW.note)) < 10 THEN
        RAISE EXCEPTION
          'a cancellation request for tip % needs a note of at least 10 characters',
          NEW.tip_id ${REFUSE};
      END IF;

      RETURN NEW;
    END IF;

    IF NEW.type::text <> 'VOIDED' THEN
      RETURN NEW;
    END IF;

    SELECT t.status::text INTO parent_status FROM "tips" t
     WHERE t.id = NEW.tip_id FOR NO KEY UPDATE;

    IF parent_status IS DISTINCT FROM 'PUBLISHED' THEN
      RAISE EXCEPTION 'tip % is % and cannot be voided; only a PUBLISHED tip can',
        NEW.tip_id, COALESCE(parent_status, 'missing') ${REFUSE};
    END IF;

    -- The events are read to corroborate the reason; lock them so their
    -- status cannot change between this check and the commit.
    PERFORM 1 FROM "sporting_events" e
      WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                      WHERE s.tip_id = NEW.tip_id)
      ORDER BY e.id FOR SHARE;

    SELECT count(*),
           count(*) FILTER (WHERE s.outcome::text IN ('WON', 'LOST', 'HALF_WON', 'HALF_LOST')),
           count(*) FILTER (WHERE s.outcome::text = 'PENDING'
                              AND e.status::text NOT IN ('POSTPONED', 'CANCELLED'))
      INTO leg_total, leg_decided, leg_live
      FROM "tip_selections" s
      JOIN "sporting_events" e ON e.id = s.sporting_event_id
     WHERE s.tip_id = NEW.tip_id;

    IF leg_decided > 0 THEN
      RAISE EXCEPTION
        'tip % has % leg(s) decided won or lost and cannot be voided',
        NEW.tip_id, leg_decided ${REFUSE};
    END IF;

    IF leg_live > 0 THEN
      RAISE EXCEPTION
        'tip % still has % leg(s) that can produce a result; a pending leg is never a reason to void',
        NEW.tip_id, leg_live ${REFUSE};
    END IF;

    IF NEW.reason IS NULL THEN
      RAISE EXCEPTION 'a void of tip % needs a reason', NEW.tip_id ${REFUSE};
    END IF;

    corroborated := CASE NEW.reason::text
      WHEN 'EVENT_POSTPONED' THEN EXISTS (
        SELECT 1 FROM "tip_selections" s
          JOIN "sporting_events" e ON e.id = s.sporting_event_id
         WHERE s.tip_id = NEW.tip_id AND e.status::text = 'POSTPONED')
      WHEN 'EVENT_CANCELLED' THEN EXISTS (
        SELECT 1 FROM "tip_selections" s
          JOIN "sporting_events" e ON e.id = s.sporting_event_id
         WHERE s.tip_id = NEW.tip_id AND e.status::text = 'CANCELLED')
      WHEN 'MARKET_VOIDED' THEN EXISTS (
        SELECT 1 FROM "tip_selections" s
         WHERE s.tip_id = NEW.tip_id AND s.outcome::text = 'VOID')
      ELSE false
    END;

    IF NOT corroborated THEN
      RAISE EXCEPTION
        'void reason % is not corroborated by the recorded state of tip %',
        NEW.reason, NEW.tip_id ${REFUSE};
    END IF;

    IF NEW.note IS NULL OR char_length(btrim(NEW.note)) < 10 THEN
      RAISE EXCEPTION 'a void of tip % needs a note of at least 10 characters',
        NEW.tip_id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tip_audit_events_apply_closure()
  RETURNS TRIGGER AS $$
  BEGIN
    IF NEW.type::text = 'VOIDED' THEN
      UPDATE "tips" SET status = 'VOIDED', settled_at = now()
       WHERE id = NEW.tip_id;
    ELSIF NEW.type::text = 'CANCELLED' THEN
      -- Never settled: a cancelled tip has no result. Reached only from the
      -- observer's application (see tip_audit_events_prepare).
      UPDATE "tips" SET status = 'CANCELLED' WHERE id = NEW.tip_id;
    END IF;

    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tips_closure_requires_record()
  RETURNS TRIGGER AS $$
  BEGIN
    IF OLD.status::text = 'PUBLISHED' AND NEW.status::text = 'VOIDED'
       AND NOT EXISTS (
         SELECT 1 FROM "tip_audit_events" a
          WHERE a.tip_id = OLD.id
            AND a.type::text = 'VOIDED'
            AND a.transaction_id = pg_current_xact_id()::text) THEN
      RAISE EXCEPTION
        'tip % is voided only by a VOIDED audit event with a corroborated reason, written in the same transaction',
        OLD.id ${REFUSE};
    END IF;

    IF OLD.status::text = 'PUBLISHED' AND NEW.status::text = 'CANCELLED'
       AND NOT (
         EXISTS (
           SELECT 1 FROM "cancellation_applications" c
            WHERE c.tip_id = OLD.id
              AND c.run_id::text = COALESCE(current_setting('sazejchytre.observer_run', true), ''))
         AND EXISTS (
           SELECT 1 FROM "tip_audit_events" a
            WHERE a.tip_id = OLD.id
              AND a.type::text = 'CANCELLED'
              AND a.transaction_id = pg_current_xact_id()::text)) THEN
      RAISE EXCEPTION
        'tip % is cancelled only by the observer applying an accepted request',
        OLD.id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  -- True while the tip's request waits for the observer: not yet observed,
  -- or ACCEPTED and not yet applied. STABLE: it reads the caller's snapshot.
  CREATE OR REPLACE FUNCTION sc023_cancellation_pending(tip integer)
  RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
      SELECT 1 FROM tip_audit_events a
        LEFT JOIN record_observations o
          ON o.subject_kind = 'CANCELLATION_REQUEST' AND o.audit_event_id = a.id
       WHERE a.tip_id = tip AND a.type::text = 'CANCELLATION_REQUESTED'
         AND (o.id IS NULL
              OR (o.decision = 'ACCEPTED'
                  AND NOT EXISTS (SELECT 1 FROM cancellation_applications c
                                   WHERE c.tip_id = tip))))
  $$;

  -- The tip row is locked by the UPDATE itself before this runs.
  CREATE OR REPLACE FUNCTION tips_settlement_awaits_cancellation()
  RETURNS TRIGGER AS $$
  BEGIN
    IF sc023_cancellation_pending(OLD.id) THEN
      RAISE EXCEPTION
        'tip % has a cancellation request the observer has not decided or applied yet; it cannot be settled or voided before that',
        OLD.id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  -- The tip row is locked by tip_selections_enforce_immutability, which
  -- fires first (trigger order is by name).
  CREATE OR REPLACE FUNCTION tip_selections_settlement_awaits_cancellation()
  RETURNS TRIGGER AS $$
  BEGIN
    IF sc023_cancellation_pending(OLD.tip_id) THEN
      RAISE EXCEPTION
        'tip % has a cancellation request the observer has not decided or applied yet; a leg outcome cannot be recorded before that',
        OLD.tip_id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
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
    n_accepted integer;
    n_rejected integer;
    n_applied integer := 0;
    scanned timestamptz;
    pending record;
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

    -- 3. The scan: one statement, one snapshot. Publications, cancellation
    -- requests and event changes are observed together; a request is decided
    -- against the publication verdict of an earlier run or of this scan.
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
    ), judged AS MATERIALIZED (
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
    ), req AS (
      SELECT a.id AS audit_event_id, a.tip_id, x.obs,
             sc023_tip_deadline(a.tip_id, x.obs, s.postponement_notice_seconds) AS d
        FROM tip_audit_events a
        CROSS JOIN LATERAL (SELECT clock_timestamp() AS obs) x
       WHERE a.type::text = 'CANCELLATION_REQUESTED'
         AND a.xmin <> pg_current_xact_id()::xid
         AND NOT EXISTS (SELECT 1 FROM record_observations o
                          WHERE o.subject_kind = 'CANCELLATION_REQUEST' AND o.audit_event_id = a.id)
    ), decided AS (
      SELECT r.audit_event_id, r.tip_id, r.obs, r.d,
             CASE WHEN r.obs + b < r.d THEN 'VALID'
                  WHEN prev_scan IS NOT NULL AND prev_scan >= r.d THEN 'LATE'
                  WHEN prev_scan IS NULL OR scan_start - prev_scan > tol THEN 'OBSERVER_GAP'
                  ELSE 'LATE' END AS verdict,
             CASE WHEN r.obs + b < r.d THEN NULL
                  WHEN prev_scan IS NOT NULL AND prev_scan >= r.d THEN 'PROVEN_AFTER_DEADLINE'
                  WHEN prev_scan IS NULL OR scan_start - prev_scan > tol THEN NULL
                  ELSE 'NOT_DETERMINED' END AS finding,
             CASE WHEN COALESCE(po.verdict, j.verdict) = 'VALID'
                   AND r.obs < r.d
                   AND t.status::text = 'PUBLISHED'
                   AND t.settled_at IS NULL
                   AND NOT EXISTS (SELECT 1 FROM tip_selections ts
                                    WHERE ts.tip_id = r.tip_id AND ts.outcome::text <> 'PENDING')
                  THEN 'ACCEPTED' ELSE 'REJECTED' END AS decision
        FROM req r
        JOIN tips t ON t.id = r.tip_id
        LEFT JOIN record_observations po
          ON po.subject_kind = 'PUBLICATION' AND po.tip_id = r.tip_id
        LEFT JOIN judged j ON j.tip_id = r.tip_id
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
      UNION ALL
      SELECT 'CANCELLATION_REQUEST', q.tip_id, q.audit_event_id, NULL::bigint, run,
             q.obs, prev_scan, q.d, q.verdict, q.finding, 'OBSERVER', q.decision, ''
        FROM decided q
      RETURNING observed_at, decision
    )
    SELECT count(*), max(observed_at),
           count(*) FILTER (WHERE decision = 'ACCEPTED'),
           count(*) FILTER (WHERE decision = 'REJECTED')
      INTO n_observed, scanned, n_accepted, n_rejected
      FROM ins;

    -- 4. Apply accepted cancellations, from this run or earlier ones. Only
    -- here is a locked row skipped: a tip another session holds is applied
    -- by a later run. The decision above is never delayed.
    FOR pending IN
      SELECT o.id AS observation_id, o.tip_id, a.id AS request_id, a.reason, a.note
        FROM record_observations o
        JOIN tip_audit_events a ON a.id = o.audit_event_id
        JOIN tips t ON t.id = o.tip_id
       WHERE o.subject_kind = 'CANCELLATION_REQUEST'
         AND o.decision = 'ACCEPTED'
         AND t.status::text = 'PUBLISHED'
         AND NOT EXISTS (SELECT 1 FROM cancellation_applications c WHERE c.tip_id = o.tip_id)
       ORDER BY o.tip_id
         FOR NO KEY UPDATE OF t SKIP LOCKED
    LOOP
      INSERT INTO cancellation_applications (tip_id, observation_id, run_id, applied_at, database_role)
      VALUES (pending.tip_id, pending.observation_id, run, clock_timestamp(), '');

      -- The closure record; its trigger sets CANCELLED.
      INSERT INTO tip_audit_events (tip_id, type, occurred_at, actor, reason, note, before, after)
      VALUES (pending.tip_id, 'CANCELLED', clock_timestamp(), '', pending.reason, pending.note,
              jsonb_build_object('status', 'PUBLISHED'),
              jsonb_build_object('status', 'CANCELLED',
                                 'request', pending.request_id,
                                 'observation', pending.observation_id));
      n_applied := n_applied + 1;
    END LOOP;

    -- 5. The run row: only now is this run evidence.
    INSERT INTO observer_runs
      (run_id, scan_started_at, scanned_at, finished_at, statement_timeout, lock_timeout,
       transaction_timeout, observed_count, accepted_count, rejected_count, applied_count,
       observer_role)
    VALUES
      (run, scan_start, COALESCE(scanned, clock_timestamp()), clock_timestamp(),
       current_setting('statement_timeout'), current_setting('lock_timeout'),
       current_setting('transaction_timeout', true), n_observed, n_accepted, n_rejected,
       n_applied, '');

    PERFORM set_config('sazejchytre.observer_run', '', true);
    RETURN run;
  END;
  $$;
  REVOKE ALL ON FUNCTION observe_records() FROM PUBLIC;
`

// Verbatim from `…110249…` (NEW_FUNCTIONS), restored by `down`.
const PREVIOUS_FUNCTIONS = `
  CREATE OR REPLACE FUNCTION tip_audit_events_prepare()
  RETURNS TRIGGER AS $$
  DECLARE
    parent_status text;
    leg_total integer;
    leg_decided integer;
    leg_live integer;
    corroborated boolean;
    earliest_start timestamptz;
    observed integer;
  BEGIN
    -- Every event, whatever its type, carries the database's own witness.
    NEW.recorded_at := now();
    NEW.database_role := session_user;
    NEW.transaction_id := pg_current_xact_id()::text;

    -- Attribution. An administrator id comes from the application's verified
    -- session; the display identity is rendered here, never an email address.
    -- Without an administrator, the writing database role is the actor, so a
    -- direct SQL write stays distinguishable in the stored record.
    IF NEW.author_id IS NOT NULL THEN
      NEW.actor := sc023_administrator_display(NEW.author_id);
      IF NEW.actor IS NULL THEN
        RAISE EXCEPTION 'unknown administrator %', NEW.author_id ${REFUSE};
      END IF;
    ELSE
      NEW.actor := 'db:' || session_user;
    END IF;

    -- A cancellation: withdrawing a claim that should not have been made,
    -- allowed only while no event of it can have started.
    IF NEW.type::text = 'CANCELLED' THEN
      SELECT t.status::text INTO parent_status FROM "tips" t
       WHERE t.id = NEW.tip_id FOR NO KEY UPDATE;

      IF parent_status IS DISTINCT FROM 'PUBLISHED' THEN
        RAISE EXCEPTION 'tip % is % and cannot be cancelled; only a PUBLISHED tip can',
          NEW.tip_id, COALESCE(parent_status, 'missing') ${REFUSE};
      END IF;

      -- Same order as publication: the tip, then its events by id. Read
      -- under these locks, so a concurrent reschedule cannot slip past.
      PERFORM 1 FROM "sporting_events" e
        WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                        WHERE s.tip_id = NEW.tip_id)
        ORDER BY e.id FOR SHARE;

      -- The earlier of the start recorded at publication and the current
      -- one: moving a kick-off later never reopens cancellation.
      SELECT LEAST(min(e.starts_at), min(s.snapshot_starts_at)),
             count(*) FILTER (WHERE e.start_observed_at IS NOT NULL
                                 OR e.status::text IN ('LIVE', 'FINISHED'))
        INTO earliest_start, observed
        FROM "tip_selections" s
        JOIN "sporting_events" e ON e.id = s.sporting_event_id
       WHERE s.tip_id = NEW.tip_id;

      IF observed > 0 THEN
        RAISE EXCEPTION
          'tip % cannot be cancelled: an event of it has been observed as started',
          NEW.tip_id ${REFUSE};
      END IF;

      IF clock_timestamp() >= earliest_start THEN
        RAISE EXCEPTION
          'tip % cannot be cancelled at or after the start of its earliest event (% >= %)',
          NEW.tip_id, clock_timestamp(), earliest_start ${REFUSE};
      END IF;

      IF NEW.reason IS NULL
         OR NEW.reason::text NOT IN ('PUBLISHED_IN_ERROR', 'MATERIAL_INFORMATION_CHANGED') THEN
        RAISE EXCEPTION 'a cancellation of tip % needs a cancellation reason',
          NEW.tip_id ${REFUSE};
      END IF;

      IF NEW.note IS NULL OR char_length(btrim(NEW.note)) < 10 THEN
        RAISE EXCEPTION
          'a cancellation of tip % needs a note of at least 10 characters',
          NEW.tip_id ${REFUSE};
      END IF;

      RETURN NEW;
    END IF;

    IF NEW.type::text <> 'VOIDED' THEN
      RETURN NEW;
    END IF;

    SELECT t.status::text INTO parent_status FROM "tips" t
     WHERE t.id = NEW.tip_id FOR NO KEY UPDATE;

    IF parent_status IS DISTINCT FROM 'PUBLISHED' THEN
      RAISE EXCEPTION 'tip % is % and cannot be voided; only a PUBLISHED tip can',
        NEW.tip_id, COALESCE(parent_status, 'missing') ${REFUSE};
    END IF;

    -- The events are read to corroborate the reason; lock them so their
    -- status cannot change between this check and the commit.
    PERFORM 1 FROM "sporting_events" e
      WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                      WHERE s.tip_id = NEW.tip_id)
      ORDER BY e.id FOR SHARE;

    SELECT count(*),
           count(*) FILTER (WHERE s.outcome::text IN ('WON', 'LOST', 'HALF_WON', 'HALF_LOST')),
           count(*) FILTER (WHERE s.outcome::text = 'PENDING'
                              AND e.status::text NOT IN ('POSTPONED', 'CANCELLED'))
      INTO leg_total, leg_decided, leg_live
      FROM "tip_selections" s
      JOIN "sporting_events" e ON e.id = s.sporting_event_id
     WHERE s.tip_id = NEW.tip_id;

    IF leg_decided > 0 THEN
      RAISE EXCEPTION
        'tip % has % leg(s) decided won or lost and cannot be voided',
        NEW.tip_id, leg_decided ${REFUSE};
    END IF;

    IF leg_live > 0 THEN
      RAISE EXCEPTION
        'tip % still has % leg(s) that can produce a result; a pending leg is never a reason to void',
        NEW.tip_id, leg_live ${REFUSE};
    END IF;

    IF NEW.reason IS NULL THEN
      RAISE EXCEPTION 'a void of tip % needs a reason', NEW.tip_id ${REFUSE};
    END IF;

    corroborated := CASE NEW.reason::text
      WHEN 'EVENT_POSTPONED' THEN EXISTS (
        SELECT 1 FROM "tip_selections" s
          JOIN "sporting_events" e ON e.id = s.sporting_event_id
         WHERE s.tip_id = NEW.tip_id AND e.status::text = 'POSTPONED')
      WHEN 'EVENT_CANCELLED' THEN EXISTS (
        SELECT 1 FROM "tip_selections" s
          JOIN "sporting_events" e ON e.id = s.sporting_event_id
         WHERE s.tip_id = NEW.tip_id AND e.status::text = 'CANCELLED')
      WHEN 'MARKET_VOIDED' THEN EXISTS (
        SELECT 1 FROM "tip_selections" s
         WHERE s.tip_id = NEW.tip_id AND s.outcome::text = 'VOID')
      ELSE false
    END;

    IF NOT corroborated THEN
      RAISE EXCEPTION
        'void reason % is not corroborated by the recorded state of tip %',
        NEW.reason, NEW.tip_id ${REFUSE};
    END IF;

    IF NEW.note IS NULL OR char_length(btrim(NEW.note)) < 10 THEN
      RAISE EXCEPTION 'a void of tip % needs a note of at least 10 characters',
        NEW.tip_id ${REFUSE};
    END IF;


    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tip_audit_events_apply_closure()
  RETURNS TRIGGER AS $$
  BEGIN
    IF NEW.type::text = 'VOIDED' THEN
      UPDATE "tips" SET status = 'VOIDED', settled_at = now()
       WHERE id = NEW.tip_id;
    ELSIF NEW.type::text = 'CANCELLED' THEN
      -- Never settled: a cancelled tip has no result.
      UPDATE "tips" SET status = 'CANCELLED' WHERE id = NEW.tip_id;
    END IF;

    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tips_closure_requires_record()
  RETURNS TRIGGER AS $$
  BEGIN
    IF OLD.status::text = 'PUBLISHED'
       AND NEW.status::text IN ('VOIDED', 'CANCELLED')
       AND NOT EXISTS (
         SELECT 1 FROM "tip_audit_events" a
          WHERE a.tip_id = OLD.id
            AND a.type::text = NEW.status::text
            AND a.transaction_id = pg_current_xact_id()::text) THEN
      IF NEW.status::text = 'VOIDED' THEN
        RAISE EXCEPTION
          'tip % is voided only by a VOIDED audit event with a corroborated reason, written in the same transaction',
          OLD.id ${REFUSE};
      END IF;

      RAISE EXCEPTION
        'tip % is cancelled only by a CANCELLED audit event with a reason, written in the same transaction',
        OLD.id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tips_cancellation_deadline_at_commit()
  RETURNS TRIGGER AS $$
  DECLARE
    earliest_start timestamptz;
    observed integer;
  BEGIN
    SELECT LEAST(min(e.starts_at), min(s.snapshot_starts_at)),
           count(*) FILTER (WHERE e.start_observed_at IS NOT NULL
                               OR e.status::text IN ('LIVE', 'FINISHED'))
      INTO earliest_start, observed
      FROM "tip_selections" s
      JOIN "sporting_events" e ON e.id = s.sporting_event_id
     WHERE s.tip_id = NEW.id;

    IF observed > 0 OR clock_timestamp() >= earliest_start THEN
      RAISE EXCEPTION
        'tip % reached commit of its cancellation at or after the start of its earliest event',
        NEW.id ${REFUSE};
    END IF;

    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;
`

// Verbatim from `…215640…` (OBSERVER), restored by `down`.
const PREVIOUS_OBSERVER = `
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

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE UNIQUE INDEX "tip_audit_events_one_cancellation_request"
      ON "tip_audit_events" ("tip_id") WHERE "type" = 'CANCELLATION_REQUESTED';
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS tips_cancellation_deadline_at_commit ON "tips";
    DROP FUNCTION IF EXISTS tips_cancellation_deadline_at_commit();
  `)

  await db.execute(sql.raw(NEW_FUNCTIONS))
  await db.execute(sql.raw(OBSERVER))

  await db.execute(sql`
    CREATE TRIGGER tips_settlement_awaits_cancellation
    BEFORE UPDATE ON "tips"
    FOR EACH ROW
    WHEN (OLD.status::text = 'PUBLISHED' AND NEW.status::text IN ('SETTLED', 'VOIDED'))
    EXECUTE FUNCTION tips_settlement_awaits_cancellation();

    CREATE TRIGGER tip_selections_settlement_awaits_cancellation
    BEFORE UPDATE ON "tip_selections"
    FOR EACH ROW
    WHEN (OLD.outcome::text = 'PENDING' AND NEW.outcome::text <> 'PENDING')
    EXECUTE FUNCTION tip_selections_settlement_awaits_cancellation();
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "tip_audit_events" WHERE type::text = 'CANCELLATION_REQUESTED')
         OR EXISTS (SELECT 1 FROM "cancellation_applications") THEN
        RAISE EXCEPTION
          'refusing to roll back: cancellation requests or applications exist and this rollback would orphan their decisions'
          USING ERRCODE = 'object_in_use',
                HINT = 'Keep the migration, or export and archive the record and get the owner''s approval first.';
      END IF;
    END
    $$;
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS tip_selections_settlement_awaits_cancellation ON "tip_selections";
    DROP TRIGGER IF EXISTS tips_settlement_awaits_cancellation ON "tips";
    DROP FUNCTION IF EXISTS tip_selections_settlement_awaits_cancellation();
    DROP FUNCTION IF EXISTS tips_settlement_awaits_cancellation();
    DROP FUNCTION IF EXISTS sc023_cancellation_pending(integer);
    DROP INDEX IF EXISTS "tip_audit_events_one_cancellation_request";
  `)

  await db.execute(sql.raw(PREVIOUS_OBSERVER))
  await db.execute(sql.raw(PREVIOUS_FUNCTIONS))

  await db.execute(sql`
    CREATE CONSTRAINT TRIGGER tips_cancellation_deadline_at_commit
    AFTER UPDATE ON "tips"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (OLD.status::text = 'PUBLISHED' AND NEW.status::text = 'CANCELLED')
    EXECUTE FUNCTION tips_cancellation_deadline_at_commit();
  `)
}
