import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-022 rule 1: CANCELLED, a terminal state with its own count.
 *
 * A published tip is CANCELLED only by inserting a `tip_audit_events` row of
 * type CANCELLED (reason PUBLISHED_IN_ERROR or MATERIAL_INFORMATION_CHANGED,
 * a public note, an author derived as for every closure). Under the tip and
 * event locks the database refuses it once the earliest event can have
 * started: judged by `clock_timestamp()` against the EARLIER of the start
 * recorded in the publication snapshot and the current start, so moving a
 * kick-off later never reopens it, and refused outright once any event of
 * the tip has been observed as started. That observation,
 * `sporting_events.start_observed_at`, is written the first time an event
 * is recorded as LIVE or FINISHED and never moves again. A deferred
 * constraint trigger repeats the deadline at commit, with the limits that
 * `docs/DATABASE.md` records for publication.
 *
 * CANCELLED is reachable only from PUBLISHED, nothing leaves it, and it never
 * turns into VOIDED nor the reverse. A cancelled tip takes no correction. It
 * stays public with its reason and counts only in its own figure.
 *
 * Replaces `tips_enforce_immutability()` (from `…102113…`),
 * `tip_audit_events_prepare()` (from `…100923…`),
 * `tip_audit_events_apply_closure()` and `tips_closure_requires_record()`
 * (from `…095557…`); `down` restores them verbatim and refuses while any
 * cancellation exists. Earlier migrations stay as committed.
 *
 * The new enum values are not used as literals in this transaction:
 * PostgreSQL refuses a freshly added value until the transaction commits.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const NEW_FUNCTIONS = `
    CREATE OR REPLACE FUNCTION tips_enforce_immutability()
    RETURNS TRIGGER AS $$
    DECLARE
      changed text[];
      leg_count integer;
      pending_count integer;
      fixture_db boolean;
      backdated boolean := false;
      earliest_start timestamptz;
      not_scheduled integer;
      reconstructing boolean := false;
    BEGIN
      IF OLD.status = 'DRAFT' THEN
        -- A draft is freely editable; nothing has been claimed yet.
        IF NEW.status = 'DRAFT' THEN
          RETURN NEW;
        END IF;

        IF NEW.status <> 'PUBLISHED' THEN
          RAISE EXCEPTION 'illegal tip status transition % -> %',
            OLD.status, NEW.status ${REFUSE};
        END IF;

        -- The locks below rely on every statement seeing what committed
        -- before its lock was granted. A transaction snapshot does not.
        IF current_setting('transaction_isolation') <> 'read committed' THEN
          RAISE EXCEPTION
            'tip % must be published at READ COMMITTED isolation, not %',
            OLD.id, current_setting('transaction_isolation') ${REFUSE};
        END IF;

        -- Read from the live catalogue on every publication. Only a database
        -- marked disposable by its owner (SC-022) may take a caller's time,
        -- and only when the session asks for it explicitly.
        fixture_db := sc023_is_disposable_database();

        IF NEW.published_at IS NOT NULL THEN
          IF fixture_db
             AND current_setting('sazejchytre.fixture_publication', true) = 'backdate' THEN
            backdated := true;
          ELSE
            RAISE EXCEPTION
              'tip %: the publication time is set by the database; a caller-supplied published_at is refused',
              OLD.id ${REFUSE};
          END IF;
        END IF;

        IF NOT fixture_db AND (
             NEW.seed_marker IS NOT NULL
          OR EXISTS (SELECT 1 FROM "tip_selections" s
                       JOIN "sporting_events" e ON e.id = s.sporting_event_id
                       JOIN "competitions" c ON c.id = e.competition_id
                       JOIN "sports" sp ON sp.id = c.sport_id
                      WHERE s.tip_id = NEW.id
                        AND (s.seed_marker IS NOT NULL OR e.seed_marker IS NOT NULL
                             OR c.seed_marker IS NOT NULL OR sp.seed_marker IS NOT NULL))
          OR EXISTS (SELECT 1 FROM "sports" sp
                      WHERE sp.id = NEW.sport_id AND sp.seed_marker IS NOT NULL)) THEN
          RAISE EXCEPTION
            'tip % refers to fixture-marked rows and cannot be published outside a disposable database',
            OLD.id ${REFUSE};
        END IF;

        -- This UPDATE holds the tip row, and every selection writer takes the
        -- same row lock first, so the set of selections read here is final.
        SELECT count(*), count(*) FILTER (WHERE s.outcome <> 'PENDING' OR s.settled_at IS NOT NULL)
          INTO leg_count, pending_count
          FROM "tip_selections" s WHERE s.tip_id = NEW.id;

        IF leg_count = 0 THEN
          RAISE EXCEPTION 'tip % cannot be published without a selection',
            OLD.id ${REFUSE};
        END IF;

        -- The claim must still be open: nothing decided before it was made.
        IF pending_count > 0 OR NEW.settled_at IS NOT NULL THEN
          RAISE EXCEPTION
            'tip % cannot be published with a decided leg or settled_at already set',
            OLD.id ${REFUSE};
        END IF;

        -- Lock what the tip refers to, in one global order (events,
        -- competitions, sports; each by id), so concurrent publications that
        -- share rows queue instead of deadlocking, and a delete or a
        -- re-pointing of these rows waits for this publication. The snapshot
        -- below is read under these locks.
        PERFORM 1 FROM "sporting_events" e
          WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                          WHERE s.tip_id = NEW.id)
          ORDER BY e.id FOR NO KEY UPDATE;


        PERFORM 1 FROM "competitions" c
          WHERE c.id IN (SELECT e.competition_id FROM "sporting_events" e
                           JOIN "tip_selections" s ON s.sporting_event_id = e.id
                          WHERE s.tip_id = NEW.id)
          ORDER BY c.id FOR NO KEY UPDATE;


        PERFORM 1 FROM "sports" sp
          WHERE sp.id = NEW.sport_id
             OR sp.id IN (SELECT c.sport_id FROM "competitions" c
                            JOIN "sporting_events" e ON e.competition_id = c.id
                            JOIN "tip_selections" s ON s.sporting_event_id = e.id
                           WHERE s.tip_id = NEW.id)
          ORDER BY sp.id FOR NO KEY UPDATE;


        -- The deadline, read under the event locks taken above, so a
        -- concurrent reschedule either committed before this read or waits.
        SELECT min(e.starts_at),
               count(*) FILTER (WHERE e.status <> 'SCHEDULED')
          INTO earliest_start, not_scheduled
          FROM "sporting_events" e
         WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                         WHERE s.tip_id = NEW.id);

        IF not_scheduled > 0 THEN
          RAISE EXCEPTION
            'tip % refers to an event that has started, finished, been postponed or cancelled',
            OLD.id ${REFUSE};
        END IF;

        -- clock_timestamp(), read now that the locks are held. now() is the
        -- start of the transaction, which could predate the kick-off of a
        -- transaction that commits after it.
        IF NOT backdated THEN
          NEW.published_at := clock_timestamp();
        END IF;

        IF NEW.published_at >= earliest_start THEN
          RAISE EXCEPTION
            'tip % cannot be published at or after the start of its earliest event (% >= %)',
            OLD.id, NEW.published_at, earliest_start ${REFUSE};
        END IF;

        IF NEW.public_at IS NULL THEN
          NEW.public_at := NEW.published_at + interval '24 hours';
        ELSIF NEW.public_at < NEW.published_at THEN
          RAISE EXCEPTION 'tip %: public_at cannot precede published_at',
            OLD.id ${REFUSE};
        END IF;

        -- The snapshot (D-019): what the public record shows, as it reads at
        -- this moment, under the locks above. Frozen from here on exactly as
        -- the odds are. The selection trigger still sees this tip as a DRAFT
        -- inside this statement, so the legs accept the write.
        SELECT sp.code, sp.name INTO NEW.snapshot_sport_code, NEW.snapshot_sport_name
          FROM "sports" sp WHERE sp.id = NEW.sport_id;
        NEW.snapshot_taken_at := NEW.published_at;
        NEW.snapshot_reconstructed := false;

        UPDATE "tip_selections" s
           SET snapshot_home_name = e.home_name,
               snapshot_away_name = e.away_name,
               snapshot_starts_at = e.starts_at,
               snapshot_competition_name = c.name,
               snapshot_taken_at = NEW.published_at,
               snapshot_reconstructed = false
          FROM "sporting_events" e
          JOIN "competitions" c ON c.id = e.competition_id
         WHERE s.tip_id = NEW.id AND e.id = s.sporting_event_id;

        RETURN NEW;
      END IF;

      -- A snapshot reconstructed from live data, once, for a row published
      -- before snapshots existed: every snapshot column was empty, the new
      -- values equal the live sport, the row is marked reconstructed, and it
      -- is stamped with this transaction's time. Nothing else qualifies.
      IF OLD.snapshot_taken_at IS NULL AND NEW.snapshot_taken_at IS NOT NULL THEN
        reconstructing := NEW.snapshot_taken_at = now()::timestamp(3) with time zone
          AND NEW.snapshot_reconstructed IS TRUE
          AND OLD.snapshot_sport_code IS NULL AND OLD.snapshot_sport_name IS NULL
          AND ROW(NEW.snapshot_sport_code, NEW.snapshot_sport_name) IS NOT DISTINCT FROM
              (SELECT ROW(sp.code, sp.name) FROM "sports" sp WHERE sp.id = OLD.sport_id);
      END IF;

      -- Frozen. Only status, settled_at (with the final status) and Payload's
      -- updated_at may differ. Compared as whole rows, so a column added
      -- later is frozen without anyone remembering to list it.
      SELECT array_agg(o.key ORDER BY o.key) INTO changed
        FROM jsonb_each(to_jsonb(OLD)) o
        JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
       WHERE o.key NOT IN ('status', 'settled_at', 'updated_at')
         AND NOT (reconstructing AND o.key IN ('snapshot_sport_code', 'snapshot_sport_name',
                                               'snapshot_taken_at', 'snapshot_reconstructed'))
         AND o.value IS DISTINCT FROM n.value;

      IF changed IS NOT NULL THEN
        RAISE EXCEPTION
          'tip % is published and immutable; only status and settled_at may change (attempted: %)',
          OLD.id, array_to_string(changed, ', ')
          ${REFUSE},
                HINT = 'Publish a correcting tip instead of editing a published one.';
      END IF;

      IF NEW.status IS DISTINCT FROM OLD.status THEN
        -- Terminal statuses are terminal.
        IF OLD.status::text IN ('SETTLED', 'VOIDED', 'CANCELLED') THEN
          RAISE EXCEPTION
            'tip % is already % and cannot change status again',
            OLD.id, OLD.status ${REFUSE};
        END IF;

        IF NEW.status::text NOT IN ('SETTLED', 'VOIDED', 'CANCELLED') THEN
          RAISE EXCEPTION 'illegal tip status transition % -> %',
            OLD.status, NEW.status ${REFUSE};
        END IF;

        IF NEW.status = 'SETTLED' THEN
          IF NEW.settled_at IS NULL THEN
            RAISE EXCEPTION 'tip % cannot be SETTLED without settled_at',
              OLD.id ${REFUSE};
          END IF;

          -- Selection writers hold this row while they work, so no leg can
          -- change between this count and the commit.
          SELECT count(*), count(*) FILTER (WHERE s.outcome = 'PENDING')
            INTO leg_count, pending_count
            FROM "tip_selections" s WHERE s.tip_id = OLD.id;

          IF leg_count = 0 OR pending_count > 0 THEN
            RAISE EXCEPTION
              'tip % cannot be SETTLED while % of % selections are pending',
              OLD.id, pending_count, leg_count ${REFUSE};
          END IF;
        END IF;
      ELSIF NEW.settled_at IS DISTINCT FROM OLD.settled_at THEN
        RAISE EXCEPTION
          'tip %: settled_at is written once, together with the final status',
          OLD.id ${REFUSE};
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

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

  CREATE OR REPLACE FUNCTION sporting_events_observe_start()
  RETURNS TRIGGER AS $$
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.start_observed_at IS NOT NULL THEN
      -- One-way: once observed, never cleared and never moved.
      NEW.start_observed_at := OLD.start_observed_at;
    ELSIF NEW.status::text IN ('LIVE', 'FINISHED') THEN
      NEW.start_observed_at := clock_timestamp();
    ELSE
      -- Only the database records the observation.
      NEW.start_observed_at := NULL;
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

  CREATE OR REPLACE FUNCTION tip_corrections_refuse_cancelled()
  RETURNS TRIGGER AS $$
  BEGIN
    IF EXISTS (SELECT 1 FROM "tips" t
                WHERE t.id = NEW.tip_id AND t.status::text = 'CANCELLED') THEN
      RAISE EXCEPTION 'tip % is CANCELLED and has no result to correct',
        NEW.tip_id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

const PREVIOUS_FUNCTIONS = `
    CREATE OR REPLACE FUNCTION tips_enforce_immutability()
    RETURNS TRIGGER AS $$
    DECLARE
      changed text[];
      leg_count integer;
      pending_count integer;
      fixture_db boolean;
      backdated boolean := false;
      earliest_start timestamptz;
      not_scheduled integer;
      reconstructing boolean := false;
    BEGIN
      IF OLD.status = 'DRAFT' THEN
        -- A draft is freely editable; nothing has been claimed yet.
        IF NEW.status = 'DRAFT' THEN
          RETURN NEW;
        END IF;

        IF NEW.status <> 'PUBLISHED' THEN
          RAISE EXCEPTION 'illegal tip status transition % -> %',
            OLD.status, NEW.status ${REFUSE};
        END IF;

        -- The locks below rely on every statement seeing what committed
        -- before its lock was granted. A transaction snapshot does not.
        IF current_setting('transaction_isolation') <> 'read committed' THEN
          RAISE EXCEPTION
            'tip % must be published at READ COMMITTED isolation, not %',
            OLD.id, current_setting('transaction_isolation') ${REFUSE};
        END IF;

        -- Read from the live catalogue on every publication. Only a database
        -- marked disposable by its owner (SC-022) may take a caller's time,
        -- and only when the session asks for it explicitly.
        fixture_db := sc023_is_disposable_database();

        IF NEW.published_at IS NOT NULL THEN
          IF fixture_db
             AND current_setting('sazejchytre.fixture_publication', true) = 'backdate' THEN
            backdated := true;
          ELSE
            RAISE EXCEPTION
              'tip %: the publication time is set by the database; a caller-supplied published_at is refused',
              OLD.id ${REFUSE};
          END IF;
        END IF;

        IF NOT fixture_db AND (
             NEW.seed_marker IS NOT NULL
          OR EXISTS (SELECT 1 FROM "tip_selections" s
                       JOIN "sporting_events" e ON e.id = s.sporting_event_id
                       JOIN "competitions" c ON c.id = e.competition_id
                       JOIN "sports" sp ON sp.id = c.sport_id
                      WHERE s.tip_id = NEW.id
                        AND (s.seed_marker IS NOT NULL OR e.seed_marker IS NOT NULL
                             OR c.seed_marker IS NOT NULL OR sp.seed_marker IS NOT NULL))
          OR EXISTS (SELECT 1 FROM "sports" sp
                      WHERE sp.id = NEW.sport_id AND sp.seed_marker IS NOT NULL)) THEN
          RAISE EXCEPTION
            'tip % refers to fixture-marked rows and cannot be published outside a disposable database',
            OLD.id ${REFUSE};
        END IF;

        -- This UPDATE holds the tip row, and every selection writer takes the
        -- same row lock first, so the set of selections read here is final.
        SELECT count(*), count(*) FILTER (WHERE s.outcome <> 'PENDING' OR s.settled_at IS NOT NULL)
          INTO leg_count, pending_count
          FROM "tip_selections" s WHERE s.tip_id = NEW.id;

        IF leg_count = 0 THEN
          RAISE EXCEPTION 'tip % cannot be published without a selection',
            OLD.id ${REFUSE};
        END IF;

        -- The claim must still be open: nothing decided before it was made.
        IF pending_count > 0 OR NEW.settled_at IS NOT NULL THEN
          RAISE EXCEPTION
            'tip % cannot be published with a decided leg or settled_at already set',
            OLD.id ${REFUSE};
        END IF;

        -- Lock what the tip refers to, in one global order (events,
        -- competitions, sports; each by id), so concurrent publications that
        -- share rows queue instead of deadlocking, and a delete or a
        -- re-pointing of these rows waits for this publication. The snapshot
        -- below is read under these locks.
        PERFORM 1 FROM "sporting_events" e
          WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                          WHERE s.tip_id = NEW.id)
          ORDER BY e.id FOR NO KEY UPDATE;


        PERFORM 1 FROM "competitions" c
          WHERE c.id IN (SELECT e.competition_id FROM "sporting_events" e
                           JOIN "tip_selections" s ON s.sporting_event_id = e.id
                          WHERE s.tip_id = NEW.id)
          ORDER BY c.id FOR NO KEY UPDATE;


        PERFORM 1 FROM "sports" sp
          WHERE sp.id = NEW.sport_id
             OR sp.id IN (SELECT c.sport_id FROM "competitions" c
                            JOIN "sporting_events" e ON e.competition_id = c.id
                            JOIN "tip_selections" s ON s.sporting_event_id = e.id
                           WHERE s.tip_id = NEW.id)
          ORDER BY sp.id FOR NO KEY UPDATE;


        -- The deadline, read under the event locks taken above, so a
        -- concurrent reschedule either committed before this read or waits.
        SELECT min(e.starts_at),
               count(*) FILTER (WHERE e.status <> 'SCHEDULED')
          INTO earliest_start, not_scheduled
          FROM "sporting_events" e
         WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                         WHERE s.tip_id = NEW.id);

        IF not_scheduled > 0 THEN
          RAISE EXCEPTION
            'tip % refers to an event that has started, finished, been postponed or cancelled',
            OLD.id ${REFUSE};
        END IF;

        -- clock_timestamp(), read now that the locks are held. now() is the
        -- start of the transaction, which could predate the kick-off of a
        -- transaction that commits after it.
        IF NOT backdated THEN
          NEW.published_at := clock_timestamp();
        END IF;

        IF NEW.published_at >= earliest_start THEN
          RAISE EXCEPTION
            'tip % cannot be published at or after the start of its earliest event (% >= %)',
            OLD.id, NEW.published_at, earliest_start ${REFUSE};
        END IF;

        IF NEW.public_at IS NULL THEN
          NEW.public_at := NEW.published_at + interval '24 hours';
        ELSIF NEW.public_at < NEW.published_at THEN
          RAISE EXCEPTION 'tip %: public_at cannot precede published_at',
            OLD.id ${REFUSE};
        END IF;

        -- The snapshot (D-019): what the public record shows, as it reads at
        -- this moment, under the locks above. Frozen from here on exactly as
        -- the odds are. The selection trigger still sees this tip as a DRAFT
        -- inside this statement, so the legs accept the write.
        SELECT sp.code, sp.name INTO NEW.snapshot_sport_code, NEW.snapshot_sport_name
          FROM "sports" sp WHERE sp.id = NEW.sport_id;
        NEW.snapshot_taken_at := NEW.published_at;
        NEW.snapshot_reconstructed := false;

        UPDATE "tip_selections" s
           SET snapshot_home_name = e.home_name,
               snapshot_away_name = e.away_name,
               snapshot_starts_at = e.starts_at,
               snapshot_competition_name = c.name,
               snapshot_taken_at = NEW.published_at,
               snapshot_reconstructed = false
          FROM "sporting_events" e
          JOIN "competitions" c ON c.id = e.competition_id
         WHERE s.tip_id = NEW.id AND e.id = s.sporting_event_id;

        RETURN NEW;
      END IF;

      -- A snapshot reconstructed from live data, once, for a row published
      -- before snapshots existed: every snapshot column was empty, the new
      -- values equal the live sport, the row is marked reconstructed, and it
      -- is stamped with this transaction's time. Nothing else qualifies.
      IF OLD.snapshot_taken_at IS NULL AND NEW.snapshot_taken_at IS NOT NULL THEN
        reconstructing := NEW.snapshot_taken_at = now()::timestamp(3) with time zone
          AND NEW.snapshot_reconstructed IS TRUE
          AND OLD.snapshot_sport_code IS NULL AND OLD.snapshot_sport_name IS NULL
          AND ROW(NEW.snapshot_sport_code, NEW.snapshot_sport_name) IS NOT DISTINCT FROM
              (SELECT ROW(sp.code, sp.name) FROM "sports" sp WHERE sp.id = OLD.sport_id);
      END IF;

      -- Frozen. Only status, settled_at (with the final status) and Payload's
      -- updated_at may differ. Compared as whole rows, so a column added
      -- later is frozen without anyone remembering to list it.
      SELECT array_agg(o.key ORDER BY o.key) INTO changed
        FROM jsonb_each(to_jsonb(OLD)) o
        JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
       WHERE o.key NOT IN ('status', 'settled_at', 'updated_at')
         AND NOT (reconstructing AND o.key IN ('snapshot_sport_code', 'snapshot_sport_name',
                                               'snapshot_taken_at', 'snapshot_reconstructed'))
         AND o.value IS DISTINCT FROM n.value;

      IF changed IS NOT NULL THEN
        RAISE EXCEPTION
          'tip % is published and immutable; only status and settled_at may change (attempted: %)',
          OLD.id, array_to_string(changed, ', ')
          ${REFUSE},
                HINT = 'Publish a correcting tip instead of editing a published one.';
      END IF;

      IF NEW.status IS DISTINCT FROM OLD.status THEN
        -- Terminal statuses are terminal.
        IF OLD.status IN ('SETTLED', 'VOIDED') THEN
          RAISE EXCEPTION
            'tip % is already % and cannot change status again',
            OLD.id, OLD.status ${REFUSE};
        END IF;

        IF NEW.status NOT IN ('SETTLED', 'VOIDED') THEN
          RAISE EXCEPTION 'illegal tip status transition % -> %',
            OLD.status, NEW.status ${REFUSE};
        END IF;

        IF NEW.status = 'SETTLED' THEN
          IF NEW.settled_at IS NULL THEN
            RAISE EXCEPTION 'tip % cannot be SETTLED without settled_at',
              OLD.id ${REFUSE};
          END IF;

          -- Selection writers hold this row while they work, so no leg can
          -- change between this count and the commit.
          SELECT count(*), count(*) FILTER (WHERE s.outcome = 'PENDING')
            INTO leg_count, pending_count
            FROM "tip_selections" s WHERE s.tip_id = OLD.id;

          IF leg_count = 0 OR pending_count > 0 THEN
            RAISE EXCEPTION
              'tip % cannot be SETTLED while % of % selections are pending',
              OLD.id, pending_count, leg_count ${REFUSE};
          END IF;
        END IF;
      ELSIF NEW.settled_at IS DISTINCT FROM OLD.settled_at THEN
        RAISE EXCEPTION
          'tip %: settled_at is written once, together with the final status',
          OLD.id ${REFUSE};
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tip_audit_events_prepare()
  RETURNS TRIGGER AS $$
  DECLARE
    parent_status text;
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
    END IF;

    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;

  CREATE OR REPLACE FUNCTION tips_closure_requires_record()
  RETURNS TRIGGER AS $$
  BEGIN
    IF OLD.status::text = 'PUBLISHED'
       AND NEW.status::text = 'VOIDED'
       AND NOT EXISTS (
         SELECT 1 FROM "tip_audit_events" a
          WHERE a.tip_id = OLD.id
            AND a.type::text = 'VOIDED'
            AND a.transaction_id = pg_current_xact_id()::text) THEN
      RAISE EXCEPTION
        'tip % is voided only by a VOIDED audit event with a corroborated reason, written in the same transaction',
        OLD.id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TYPE "public"."enum_tips_status" ADD VALUE 'CANCELLED';
  ALTER TYPE "public"."enum_tip_audit_events_type" ADD VALUE 'CANCELLED' BEFORE 'CLOSING_ODDS_RECORDED';
  ALTER TYPE "public"."enum_tip_audit_events_reason" ADD VALUE 'PUBLISHED_IN_ERROR';
  ALTER TYPE "public"."enum_tip_audit_events_reason" ADD VALUE 'MATERIAL_INFORMATION_CHANGED';
  ALTER TABLE "sporting_events" ADD COLUMN "start_observed_at" timestamp(3) with time zone;`)

  // Events already recorded as started are observed now; the time is the
  // migration's, not a reconstructed kick-off.
  await db.execute(sql`
    UPDATE "sporting_events" SET start_observed_at = now()
     WHERE status::text IN ('LIVE', 'FINISHED') AND start_observed_at IS NULL;
  `)

  await db.execute(sql.raw(NEW_FUNCTIONS))

  await db.execute(sql`
    CREATE TRIGGER sporting_events_observe_start
    BEFORE INSERT OR UPDATE ON "sporting_events"
    FOR EACH ROW EXECUTE FUNCTION sporting_events_observe_start();

    CREATE CONSTRAINT TRIGGER tips_cancellation_deadline_at_commit
    AFTER UPDATE ON "tips"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (OLD.status::text = 'PUBLISHED' AND NEW.status::text = 'CANCELLED')
    EXECUTE FUNCTION tips_cancellation_deadline_at_commit();

    CREATE TRIGGER tip_corrections_refuse_cancelled
    BEFORE INSERT ON "tip_corrections"
    FOR EACH ROW EXECUTE FUNCTION tip_corrections_refuse_cancelled();
  `)

  const result = (await db.execute(sql`
    SELECT count(*)::int AS n FROM "sporting_events" WHERE start_observed_at IS NOT NULL
  `)) as unknown as { rows?: { n?: unknown }[] }
  payload.logger.info(
    `SC-023 cancellation installed. Events marked as observed started by this migration: ${Number(result.rows?.[0]?.n ?? 0)}`,
  )
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "tips" WHERE status::text = 'CANCELLED')
         OR EXISTS (SELECT 1 FROM "tip_audit_events" WHERE type::text = 'CANCELLED') THEN
        RAISE EXCEPTION
          'refusing to roll back: cancelled tips or cancellation records exist and this rollback would destroy them'
          USING ERRCODE = 'object_in_use',
                HINT = 'Keep the migration, or export and archive the record and get the owner''s approval first.';
      END IF;
    END
    $$;
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS tip_corrections_refuse_cancelled ON "tip_corrections";
    DROP TRIGGER IF EXISTS tips_cancellation_deadline_at_commit ON "tips";
    DROP TRIGGER IF EXISTS sporting_events_observe_start ON "sporting_events";
    DROP FUNCTION IF EXISTS tip_corrections_refuse_cancelled();
    DROP FUNCTION IF EXISTS tips_cancellation_deadline_at_commit();
    DROP FUNCTION IF EXISTS sporting_events_observe_start();
  `)

  await db.execute(sql.raw(PREVIOUS_FUNCTIONS))

  // The generated block retypes tips.status, which PostgreSQL refuses while a
  // trigger's WHEN clause refers to the column. Lift that trigger around it.
  await db.execute(sql`DROP TRIGGER IF EXISTS tips_publication_deadline_at_commit ON "tips";`)

  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TABLE "tips" ALTER COLUMN "status" SET DATA TYPE text;
  ALTER TABLE "tips" ALTER COLUMN "status" SET DEFAULT 'DRAFT'::text;
  DROP TYPE "public"."enum_tips_status";
  CREATE TYPE "public"."enum_tips_status" AS ENUM('DRAFT', 'PUBLISHED', 'SETTLED', 'VOIDED');
  ALTER TABLE "tips" ALTER COLUMN "status" SET DEFAULT 'DRAFT'::"public"."enum_tips_status";
  ALTER TABLE "tips" ALTER COLUMN "status" SET DATA TYPE "public"."enum_tips_status" USING "status"::"public"."enum_tips_status";
  ALTER TABLE "tip_audit_events" ALTER COLUMN "type" SET DATA TYPE text;
  DROP TYPE "public"."enum_tip_audit_events_type";
  CREATE TYPE "public"."enum_tip_audit_events_type" AS ENUM('CREATED', 'PUBLISHED', 'SELECTION_SETTLED', 'SETTLED', 'VOIDED', 'CLOSING_ODDS_RECORDED', 'EDIT_REJECTED');
  ALTER TABLE "tip_audit_events" ALTER COLUMN "type" SET DATA TYPE "public"."enum_tip_audit_events_type" USING "type"::"public"."enum_tip_audit_events_type";
  ALTER TABLE "tip_audit_events" ALTER COLUMN "reason" SET DATA TYPE text;
  DROP TYPE "public"."enum_tip_audit_events_reason";
  CREATE TYPE "public"."enum_tip_audit_events_reason" AS ENUM('EVENT_POSTPONED', 'EVENT_CANCELLED', 'MARKET_VOIDED');
  ALTER TABLE "tip_audit_events" ALTER COLUMN "reason" SET DATA TYPE "public"."enum_tip_audit_events_reason" USING "reason"::"public"."enum_tip_audit_events_reason";
  ALTER TABLE "sporting_events" DROP COLUMN "start_observed_at";`)

  await db.execute(sql`
    CREATE CONSTRAINT TRIGGER tips_publication_deadline_at_commit
    AFTER UPDATE ON "tips"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (OLD.status = 'DRAFT' AND NEW.status = 'PUBLISHED')
    EXECUTE FUNCTION tips_publication_deadline_at_commit();
  `)
}
