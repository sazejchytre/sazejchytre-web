import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-019: publication snapshots replace the reference-row freeze.
 *
 * At publication the database now writes onto the tip and each selection,
 * under the locks publication already takes, what the public record shows:
 * the two team names, the scheduled start and the competition name of each
 * event, and the sport's code and name. The snapshot is frozen with the tip
 * exactly as the odds are (the whole-row comparison covers it).
 *
 * The blanket freeze of `20261128_192000_sc_023_record_invariant_triggers`
 * on sports, competitions and events goes away, together with its
 * `record_locked_at` stamp. Two narrow guards replace it on a row a published
 * tip depends on: it cannot be deleted, and its parent reference cannot be
 * re-pointed (the competition of an event, the sport of a competition, or an
 * existing provider id in `external_refs`). Names, typos and kick-off times
 * are editable again. A delete or a re-pointing runs at READ COMMITTED, after
 * the row lock a publication also takes, so it cannot race a publication.
 *
 * Rows published before this migration have no recorded snapshot. The
 * backfill copies today's live values and marks every such row
 * `snapshot_reconstructed` with the migration time. It is never a verified
 * value at publication, and the public projection does not present it as
 * one. The triggers accept exactly that one reconstruction and nothing else,
 * so the backfill runs with every trigger active.
 *
 * `down` refuses while any snapshot exists: rolling back would discard
 * them. Earlier migrations stay as committed.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const GUARD = `
  CREATE OR REPLACE FUNCTION sc023_event_is_depended_on(event integer)
  RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM "tip_selections" s
                     JOIN "tips" t ON t.id = s.tip_id
                    WHERE s.sporting_event_id = event AND t.status <> 'DRAFT')
  $$;

  CREATE OR REPLACE FUNCTION sc023_competition_is_depended_on(competition integer)
  RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM "sporting_events" e
                    WHERE e.competition_id = competition
                      AND sc023_event_is_depended_on(e.id))
  $$;

  CREATE OR REPLACE FUNCTION sc023_sport_is_depended_on(sport integer)
  RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM "tips" t WHERE t.sport_id = sport AND t.status <> 'DRAFT')
        OR EXISTS (SELECT 1 FROM "competitions" c
                    WHERE c.sport_id = sport AND sc023_competition_is_depended_on(c.id))
  $$;

  -- TG_ARGV[0]: the parent reference column, or '' when there is none.
  -- TG_ARGV[1]: the provider-reference column, or ''.
  CREATE OR REPLACE FUNCTION record_reference_guard()
  RETURNS TRIGGER AS $$
  DECLARE
    parent_column text := TG_ARGV[0];
    refs_column text := TG_ARGV[1];
    old_row jsonb := to_jsonb(OLD);
    new_row jsonb;
    old_refs jsonb;
    new_refs jsonb;
    repointed text[] := ARRAY[]::text[];
    depended boolean;
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      new_row := to_jsonb(NEW);

      IF parent_column <> ''
         AND (old_row -> parent_column) IS DISTINCT FROM (new_row -> parent_column) THEN
        repointed := repointed || parent_column;
      END IF;

      IF refs_column <> '' THEN
        old_refs := old_row -> refs_column;
        new_refs := new_row -> refs_column;

        -- An existing provider id may not change or disappear; a new one may
        -- be added. Anything that is not an object is compared whole.
        IF old_refs IS NOT NULL AND old_refs <> 'null'::jsonb AND (
             (jsonb_typeof(old_refs) = 'object' AND EXISTS (
                SELECT 1 FROM jsonb_each(old_refs) o
                 WHERE (CASE WHEN jsonb_typeof(new_refs) = 'object'
                             THEN new_refs -> o.key END) IS DISTINCT FROM o.value))
             OR (jsonb_typeof(old_refs) <> 'object' AND old_refs IS DISTINCT FROM new_refs)) THEN
          repointed := repointed || refs_column;
        END IF;
      END IF;

      IF cardinality(repointed) = 0 THEN
        RETURN NEW;
      END IF;
    END IF;

    -- The dependency is read fresh, after this statement's row lock: a
    -- publication holds these rows until it commits. Under a transaction
    -- snapshot that read could miss a publication, so it is refused.
    IF current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION '% % may be deleted or re-pointed only at READ COMMITTED isolation, not %',
        TG_TABLE_NAME, OLD.id, current_setting('transaction_isolation') ${REFUSE};
    END IF;

    depended := CASE TG_TABLE_NAME
      WHEN 'sporting_events' THEN sc023_event_is_depended_on(OLD.id)
      WHEN 'competitions' THEN sc023_competition_is_depended_on(OLD.id)
      WHEN 'sports' THEN sc023_sport_is_depended_on(OLD.id)
    END;

    IF depended THEN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION '% % is part of the published record and cannot be deleted',
          TG_TABLE_NAME, OLD.id ${REFUSE};
      END IF;

      RAISE EXCEPTION
        '% % is part of the published record and its parent reference cannot be re-pointed (attempted: %)',
        TG_TABLE_NAME, OLD.id, array_to_string(repointed, ', ') ${REFUSE};
    END IF;

    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

const NEW_TIPS_FUNCTION = `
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
`

const NEW_SELECTIONS_FUNCTION = `
    CREATE OR REPLACE FUNCTION tip_selections_enforce_immutability()
    RETURNS TRIGGER AS $$
    DECLARE
      parent record;
      old_status text;
      new_status text;
      changed text[];
      correction record;
      reconstructing boolean := false;
    BEGIN
      -- Lock both parents, in id order. The same row lock the publishing
      -- UPDATE takes, so this write and a publication never interleave.
      FOR parent IN
        SELECT t.id, t.status::text AS status FROM "tips" t
         WHERE t.id IN (OLD.tip_id, NEW.tip_id)
         ORDER BY t.id FOR NO KEY UPDATE
      LOOP
        IF parent.id = OLD.tip_id THEN old_status := parent.status; END IF;
        IF parent.id = NEW.tip_id THEN new_status := parent.status; END IF;
      END LOOP;

      -- A missing parent is the foreign key's to report.
      IF COALESCE(old_status, 'DRAFT') = 'DRAFT'
         AND COALESCE(new_status, 'DRAFT') = 'DRAFT' THEN
        RETURN NEW;
      END IF;

      IF NEW.tip_id IS DISTINCT FROM OLD.tip_id THEN
        RAISE EXCEPTION
          'selection % cannot move from tip % (%) to tip % (%): a published tip''s set of selections is closed',
          OLD.id, OLD.tip_id, COALESCE(old_status, 'missing'),
          NEW.tip_id, COALESCE(new_status, 'missing') ${REFUSE};
      END IF;

      -- A snapshot reconstructed from live data, once, for a leg published
      -- before snapshots existed (see the tip function for the conditions).
      IF OLD.snapshot_taken_at IS NULL AND NEW.snapshot_taken_at IS NOT NULL THEN
        reconstructing := NEW.snapshot_taken_at = now()::timestamp(3) with time zone
          AND NEW.snapshot_reconstructed IS TRUE
          AND OLD.snapshot_home_name IS NULL AND OLD.snapshot_away_name IS NULL
          AND OLD.snapshot_starts_at IS NULL AND OLD.snapshot_competition_name IS NULL
          AND ROW(NEW.snapshot_home_name, NEW.snapshot_away_name, NEW.snapshot_starts_at,
                  NEW.snapshot_competition_name) IS NOT DISTINCT FROM
              (SELECT ROW(e.home_name, e.away_name, e.starts_at, c.name)
                 FROM "sporting_events" e
                 JOIN "competitions" c ON c.id = e.competition_id
                WHERE e.id = OLD.sporting_event_id);
      END IF;

      -- The pick itself, and its snapshot. Whole-row comparison minus the
      -- result columns.
      SELECT array_agg(o.key ORDER BY o.key) INTO changed
        FROM jsonb_each(to_jsonb(OLD)) o
        JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
       WHERE o.key NOT IN ('outcome', 'closing_odds', 'settled_at', 'updated_at')
         AND NOT (reconstructing AND left(o.key, 9) = 'snapshot_')
         AND o.value IS DISTINCT FROM n.value;

      IF changed IS NOT NULL THEN
        RAISE EXCEPTION
          'selection % belongs to published tip % and is immutable; only outcome and closing_odds may change (attempted: %)',
          OLD.id, OLD.tip_id, array_to_string(changed, ', ') ${REFUSE};
      END IF;

      IF NEW.outcome IS NOT DISTINCT FROM OLD.outcome
         AND NEW.closing_odds IS NOT DISTINCT FROM OLD.closing_odds
         AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at THEN
        RETURN NEW;
      END IF;

      -- A recorded correction: the change must be exactly the latest one
      -- recorded for this selection in this transaction. Once applied, the
      -- row no longer matches its "previous" side, so it cannot be replayed.
      SELECT c.previous_outcome::text AS previous_outcome,
             c.new_outcome::text AS new_outcome,
             c.previous_closing_odds, c.new_closing_odds
        INTO correction
        FROM "tip_corrections" c
       WHERE c.selection_id = OLD.id
         AND c.transaction_id = pg_current_xact_id()::text
       ORDER BY c.id DESC
       LIMIT 1;

      IF FOUND
         AND correction.previous_outcome = OLD.outcome::text
         AND correction.new_outcome = NEW.outcome::text
         AND correction.previous_closing_odds IS NOT DISTINCT FROM OLD.closing_odds
         AND correction.new_closing_odds IS NOT DISTINCT FROM NEW.closing_odds
         AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at THEN
        RETURN NEW;
      END IF;

      -- Ordinary settlement: one way, and only while the tip is open.
      IF old_status <> 'PUBLISHED' THEN
        RAISE EXCEPTION
          'selection % of % tip % has a final result; record a correction in tip_corrections to change it',
          OLD.id, old_status, OLD.tip_id ${REFUSE};
      END IF;

      IF NEW.outcome IS DISTINCT FROM OLD.outcome
         AND NOT (OLD.outcome = 'PENDING' AND NEW.outcome <> 'PENDING') THEN
        RAISE EXCEPTION
          'selection % already has outcome %; a decided result changes only through a recorded correction',
          OLD.id, OLD.outcome ${REFUSE};
      END IF;

      IF NEW.closing_odds IS DISTINCT FROM OLD.closing_odds
         AND OLD.closing_odds IS NOT NULL THEN
        RAISE EXCEPTION
          'selection % already has a closing price; it changes only through a recorded correction',
          OLD.id ${REFUSE};
      END IF;

      IF NEW.settled_at IS DISTINCT FROM OLD.settled_at
         AND OLD.settled_at IS NOT NULL THEN
        RAISE EXCEPTION 'selection %: settled_at is written once', OLD.id ${REFUSE};
      END IF;

      IF NEW.settled_at IS NOT NULL AND NEW.outcome = 'PENDING' THEN
        RAISE EXCEPTION
          'selection %: settled_at belongs to a decided outcome', OLD.id ${REFUSE};
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
`

const PREVIOUS_TIPS_FUNCTION = `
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

        -- Freeze what the tip refers to. Locked in one global order (events,
        -- competitions, sports; each by id) so concurrent publications that
        -- share rows queue instead of deadlocking.
        PERFORM 1 FROM "sporting_events" e
          WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                          WHERE s.tip_id = NEW.id)
          ORDER BY e.id FOR NO KEY UPDATE;

        UPDATE "sporting_events" e SET record_locked_at = now()
          WHERE e.record_locked_at IS NULL
            AND e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                          WHERE s.tip_id = NEW.id);

        PERFORM 1 FROM "competitions" c
          WHERE c.id IN (SELECT e.competition_id FROM "sporting_events" e
                           JOIN "tip_selections" s ON s.sporting_event_id = e.id
                          WHERE s.tip_id = NEW.id)
          ORDER BY c.id FOR NO KEY UPDATE;

        UPDATE "competitions" c SET record_locked_at = now()
          WHERE c.record_locked_at IS NULL
            AND c.id IN (SELECT e.competition_id FROM "sporting_events" e
                           JOIN "tip_selections" s ON s.sporting_event_id = e.id
                          WHERE s.tip_id = NEW.id);

        PERFORM 1 FROM "sports" sp
          WHERE sp.id = NEW.sport_id
             OR sp.id IN (SELECT c.sport_id FROM "competitions" c
                            JOIN "sporting_events" e ON e.competition_id = c.id
                            JOIN "tip_selections" s ON s.sporting_event_id = e.id
                           WHERE s.tip_id = NEW.id)
          ORDER BY sp.id FOR NO KEY UPDATE;

        UPDATE "sports" sp SET record_locked_at = now()
          WHERE sp.record_locked_at IS NULL
            AND (sp.id = NEW.sport_id
                 OR sp.id IN (SELECT c.sport_id FROM "competitions" c
                                JOIN "sporting_events" e ON e.competition_id = c.id
                                JOIN "tip_selections" s ON s.sporting_event_id = e.id
                               WHERE s.tip_id = NEW.id));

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

        RETURN NEW;
      END IF;

      -- Frozen. Only status, settled_at (with the final status) and Payload's
      -- updated_at may differ. Compared as whole rows, so a column added
      -- later is frozen without anyone remembering to list it.
      SELECT array_agg(o.key ORDER BY o.key) INTO changed
        FROM jsonb_each(to_jsonb(OLD)) o
        JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
       WHERE o.key NOT IN ('status', 'settled_at', 'updated_at')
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
`

const PREVIOUS_SELECTIONS_FUNCTION = `
    CREATE OR REPLACE FUNCTION tip_selections_enforce_immutability()
    RETURNS TRIGGER AS $$
    DECLARE
      parent record;
      old_status text;
      new_status text;
      changed text[];
      correction record;
    BEGIN
      -- Lock both parents, in id order. The same row lock the publishing
      -- UPDATE takes, so this write and a publication never interleave.
      FOR parent IN
        SELECT t.id, t.status::text AS status FROM "tips" t
         WHERE t.id IN (OLD.tip_id, NEW.tip_id)
         ORDER BY t.id FOR NO KEY UPDATE
      LOOP
        IF parent.id = OLD.tip_id THEN old_status := parent.status; END IF;
        IF parent.id = NEW.tip_id THEN new_status := parent.status; END IF;
      END LOOP;

      -- A missing parent is the foreign key's to report.
      IF COALESCE(old_status, 'DRAFT') = 'DRAFT'
         AND COALESCE(new_status, 'DRAFT') = 'DRAFT' THEN
        RETURN NEW;
      END IF;

      IF NEW.tip_id IS DISTINCT FROM OLD.tip_id THEN
        RAISE EXCEPTION
          'selection % cannot move from tip % (%) to tip % (%): a published tip''s set of selections is closed',
          OLD.id, OLD.tip_id, COALESCE(old_status, 'missing'),
          NEW.tip_id, COALESCE(new_status, 'missing') ${REFUSE};
      END IF;

      -- The pick itself. Whole-row comparison minus the result columns.
      SELECT array_agg(o.key ORDER BY o.key) INTO changed
        FROM jsonb_each(to_jsonb(OLD)) o
        JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
       WHERE o.key NOT IN ('outcome', 'closing_odds', 'settled_at', 'updated_at')
         AND o.value IS DISTINCT FROM n.value;

      IF changed IS NOT NULL THEN
        RAISE EXCEPTION
          'selection % belongs to published tip % and is immutable; only outcome and closing_odds may change (attempted: %)',
          OLD.id, OLD.tip_id, array_to_string(changed, ', ') ${REFUSE};
      END IF;

      IF NEW.outcome IS NOT DISTINCT FROM OLD.outcome
         AND NEW.closing_odds IS NOT DISTINCT FROM OLD.closing_odds
         AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at THEN
        RETURN NEW;
      END IF;

      -- A recorded correction: the change must be exactly the latest one
      -- recorded for this selection in this transaction. Once applied, the
      -- row no longer matches its "previous" side, so it cannot be replayed.
      SELECT c.previous_outcome::text AS previous_outcome,
             c.new_outcome::text AS new_outcome,
             c.previous_closing_odds, c.new_closing_odds
        INTO correction
        FROM "tip_corrections" c
       WHERE c.selection_id = OLD.id
         AND c.transaction_id = pg_current_xact_id()::text
       ORDER BY c.id DESC
       LIMIT 1;

      IF FOUND
         AND correction.previous_outcome = OLD.outcome::text
         AND correction.new_outcome = NEW.outcome::text
         AND correction.previous_closing_odds IS NOT DISTINCT FROM OLD.closing_odds
         AND correction.new_closing_odds IS NOT DISTINCT FROM NEW.closing_odds
         AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at THEN
        RETURN NEW;
      END IF;

      -- Ordinary settlement: one way, and only while the tip is open.
      IF old_status <> 'PUBLISHED' THEN
        RAISE EXCEPTION
          'selection % of % tip % has a final result; record a correction in tip_corrections to change it',
          OLD.id, old_status, OLD.tip_id ${REFUSE};
      END IF;

      IF NEW.outcome IS DISTINCT FROM OLD.outcome
         AND NOT (OLD.outcome = 'PENDING' AND NEW.outcome <> 'PENDING') THEN
        RAISE EXCEPTION
          'selection % already has outcome %; a decided result changes only through a recorded correction',
          OLD.id, OLD.outcome ${REFUSE};
      END IF;

      IF NEW.closing_odds IS DISTINCT FROM OLD.closing_odds
         AND OLD.closing_odds IS NOT NULL THEN
        RAISE EXCEPTION
          'selection % already has a closing price; it changes only through a recorded correction',
          OLD.id ${REFUSE};
      END IF;

      IF NEW.settled_at IS DISTINCT FROM OLD.settled_at
         AND OLD.settled_at IS NOT NULL THEN
        RAISE EXCEPTION 'selection %: settled_at is written once', OLD.id ${REFUSE};
      END IF;

      IF NEW.settled_at IS NOT NULL AND NEW.outcome = 'PENDING' THEN
        RAISE EXCEPTION
          'selection %: settled_at belongs to a decided outcome', OLD.id ${REFUSE};
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
`

const PREVIOUS_REFERENCE_FUNCTIONS = `
    CREATE OR REPLACE FUNCTION record_reference_enforce_lock()
    RETURNS TRIGGER AS $$
    DECLARE
      changed text[];
    BEGIN
      IF OLD.record_locked_at IS NULL THEN
        -- Locking is one-way and stamped with the database clock.
        IF NEW.record_locked_at IS NOT NULL THEN
          NEW.record_locked_at := now();
        END IF;

        RETURN NEW;
      END IF;

      -- TG_ARGV names the columns that may still change. The stamp itself
      -- and everything else are frozen.
      SELECT array_agg(o.key ORDER BY o.key) INTO changed
        FROM jsonb_each(to_jsonb(OLD)) o
        JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
       WHERE o.key <> ALL (TG_ARGV)
         AND o.key <> 'updated_at'
         AND o.value IS DISTINCT FROM n.value;

      IF changed IS NOT NULL THEN
        RAISE EXCEPTION
          '% % is part of the published record and immutable (attempted: %)',
          TG_TABLE_NAME, OLD.id, array_to_string(changed, ', ')
          ${REFUSE},
                HINT = 'A published tip depends on this row.';
      END IF;

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION record_reference_block_delete()
    RETURNS TRIGGER AS $$
    BEGIN
      IF OLD.record_locked_at IS NOT NULL THEN
        RAISE EXCEPTION
          '% % is part of the published record and cannot be deleted',
          TG_TABLE_NAME, OLD.id ${REFUSE};
      END IF;

      RETURN OLD;
    END;
    $$ LANGUAGE plpgsql;
`

export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  // The freeze goes first, before the column it reads is dropped.
  await db.execute(sql`
    DROP TRIGGER IF EXISTS sporting_events_locked_after_publication ON "sporting_events";
    DROP TRIGGER IF EXISTS sporting_events_no_delete_after_publication ON "sporting_events";
    DROP TRIGGER IF EXISTS competitions_locked_after_publication ON "competitions";
    DROP TRIGGER IF EXISTS competitions_no_delete_after_publication ON "competitions";
    DROP TRIGGER IF EXISTS sports_locked_after_publication ON "sports";
    DROP TRIGGER IF EXISTS sports_no_delete_after_publication ON "sports";
    DROP FUNCTION IF EXISTS record_reference_enforce_lock();
    DROP FUNCTION IF EXISTS record_reference_block_delete();
  `)

  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   DROP INDEX "sports_record_locked_at_idx";
  DROP INDEX "competitions_record_locked_at_idx";
  DROP INDEX "sporting_events_record_locked_at_idx";
  ALTER TABLE "tips" ADD COLUMN "snapshot_sport_code" varchar;
  ALTER TABLE "tips" ADD COLUMN "snapshot_sport_name" varchar;
  ALTER TABLE "tips" ADD COLUMN "snapshot_taken_at" timestamp(3) with time zone;
  ALTER TABLE "tips" ADD COLUMN "snapshot_reconstructed" boolean DEFAULT false;
  ALTER TABLE "tip_selections" ADD COLUMN "snapshot_home_name" varchar;
  ALTER TABLE "tip_selections" ADD COLUMN "snapshot_away_name" varchar;
  ALTER TABLE "tip_selections" ADD COLUMN "snapshot_starts_at" timestamp(3) with time zone;
  ALTER TABLE "tip_selections" ADD COLUMN "snapshot_competition_name" varchar;
  ALTER TABLE "tip_selections" ADD COLUMN "snapshot_taken_at" timestamp(3) with time zone;
  ALTER TABLE "tip_selections" ADD COLUMN "snapshot_reconstructed" boolean DEFAULT false;
  ALTER TABLE "sports" DROP COLUMN "record_locked_at";
  ALTER TABLE "competitions" DROP COLUMN "record_locked_at";
  ALTER TABLE "sporting_events" DROP COLUMN "record_locked_at";`)

  await db.execute(sql.raw(GUARD))
  await db.execute(sql.raw(NEW_TIPS_FUNCTION))
  await db.execute(sql.raw(NEW_SELECTIONS_FUNCTION))

  // Reconstruct the snapshot of rows published before it existed, with every
  // trigger active: the triggers accept exactly this, once.
  await db.execute(sql`
    UPDATE "tips" t
       SET snapshot_sport_code = sp.code,
           snapshot_sport_name = sp.name,
           snapshot_taken_at = now(),
           snapshot_reconstructed = true
      FROM "sports" sp
     WHERE sp.id = t.sport_id AND t.status <> 'DRAFT' AND t.snapshot_taken_at IS NULL;

    UPDATE "tip_selections" s
       SET snapshot_home_name = e.home_name,
           snapshot_away_name = e.away_name,
           snapshot_starts_at = e.starts_at,
           snapshot_competition_name = c.name,
           snapshot_taken_at = now(),
           snapshot_reconstructed = true
      FROM "tips" t, "sporting_events" e, "competitions" c
     WHERE t.id = s.tip_id AND t.status <> 'DRAFT'
       AND e.id = s.sporting_event_id AND c.id = e.competition_id
       AND s.snapshot_taken_at IS NULL;
  `)

  await db.execute(sql`
    CREATE TRIGGER sporting_events_guard_published_dependency
    BEFORE UPDATE OR DELETE ON "sporting_events"
    FOR EACH ROW EXECUTE FUNCTION record_reference_guard('competition_id', 'external_refs');

    CREATE TRIGGER competitions_guard_published_dependency
    BEFORE UPDATE OR DELETE ON "competitions"
    FOR EACH ROW EXECUTE FUNCTION record_reference_guard('sport_id', 'external_refs');

    CREATE TRIGGER sports_guard_published_dependency
    BEFORE UPDATE OR DELETE ON "sports"
    FOR EACH ROW EXECUTE FUNCTION record_reference_guard('', '');
  `)

  const result = (await db.execute(sql`
    SELECT (SELECT count(*) FROM "tips" WHERE snapshot_reconstructed)::int AS tips,
           (SELECT count(*) FROM "tip_selections" WHERE snapshot_reconstructed)::int AS selections
  `)) as unknown as { rows?: { tips?: unknown; selections?: unknown }[] }
  const row = result.rows?.[0] ?? {}
  const message =
    'SC-023 publication snapshots installed. Reconstructed (not verified at publication): ' +
    JSON.stringify({ tips: Number(row.tips ?? 0), selections: Number(row.selections ?? 0) })

  if (Number(row.tips ?? 0) > 0 || Number(row.selections ?? 0) > 0) {
    payload.logger.warn(message)
  } else {
    payload.logger.info(message)
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "tips" WHERE snapshot_taken_at IS NOT NULL)
         OR EXISTS (SELECT 1 FROM "tip_selections" WHERE snapshot_taken_at IS NOT NULL) THEN
        RAISE EXCEPTION
          'refusing to roll back: published snapshots exist and this rollback would discard them'
          USING ERRCODE = 'object_in_use',
                HINT = 'Keep the migration, or export and archive the snapshots and get the owner''s approval first.';
      END IF;
    END
    $$;
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS sporting_events_guard_published_dependency ON "sporting_events";
    DROP TRIGGER IF EXISTS competitions_guard_published_dependency ON "competitions";
    DROP TRIGGER IF EXISTS sports_guard_published_dependency ON "sports";
    DROP FUNCTION IF EXISTS record_reference_guard();
    DROP FUNCTION IF EXISTS sc023_sport_is_depended_on(integer);
    DROP FUNCTION IF EXISTS sc023_competition_is_depended_on(integer);
    DROP FUNCTION IF EXISTS sc023_event_is_depended_on(integer);
  `)

  // The previous bodies, copied verbatim from 20261130_100210 (tips) and
  // 20261128_192000 (selections and the reference freeze).
  await db.execute(sql.raw(PREVIOUS_SELECTIONS_FUNCTION))
  await db.execute(sql.raw(PREVIOUS_TIPS_FUNCTION))

  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TABLE "sports" ADD COLUMN "record_locked_at" timestamp(3) with time zone;
  ALTER TABLE "competitions" ADD COLUMN "record_locked_at" timestamp(3) with time zone;
  ALTER TABLE "sporting_events" ADD COLUMN "record_locked_at" timestamp(3) with time zone;
  CREATE INDEX "sports_record_locked_at_idx" ON "sports" USING btree ("record_locked_at");
  CREATE INDEX "competitions_record_locked_at_idx" ON "competitions" USING btree ("record_locked_at");
  CREATE INDEX "sporting_events_record_locked_at_idx" ON "sporting_events" USING btree ("record_locked_at");
  ALTER TABLE "tips" DROP COLUMN "snapshot_sport_code";
  ALTER TABLE "tips" DROP COLUMN "snapshot_sport_name";
  ALTER TABLE "tips" DROP COLUMN "snapshot_taken_at";
  ALTER TABLE "tips" DROP COLUMN "snapshot_reconstructed";
  ALTER TABLE "tip_selections" DROP COLUMN "snapshot_home_name";
  ALTER TABLE "tip_selections" DROP COLUMN "snapshot_away_name";
  ALTER TABLE "tip_selections" DROP COLUMN "snapshot_starts_at";
  ALTER TABLE "tip_selections" DROP COLUMN "snapshot_competition_name";
  ALTER TABLE "tip_selections" DROP COLUMN "snapshot_taken_at";
  ALTER TABLE "tip_selections" DROP COLUMN "snapshot_reconstructed";`)

  await db.execute(sql.raw(PREVIOUS_REFERENCE_FUNCTIONS))
  await db.execute(sql`
    CREATE TRIGGER sporting_events_locked_after_publication
    BEFORE UPDATE ON "sporting_events"
    FOR EACH ROW EXECUTE FUNCTION
      record_reference_enforce_lock('status', 'final_score', 'external_refs');

    CREATE TRIGGER sporting_events_no_delete_after_publication
    BEFORE DELETE ON "sporting_events"
    FOR EACH ROW EXECUTE FUNCTION record_reference_block_delete();

    CREATE TRIGGER competitions_locked_after_publication
    BEFORE UPDATE ON "competitions"
    FOR EACH ROW EXECUTE FUNCTION record_reference_enforce_lock('external_refs');

    CREATE TRIGGER competitions_no_delete_after_publication
    BEFORE DELETE ON "competitions"
    FOR EACH ROW EXECUTE FUNCTION record_reference_block_delete();

    CREATE TRIGGER sports_locked_after_publication
    BEFORE UPDATE ON "sports"
    FOR EACH ROW EXECUTE FUNCTION record_reference_enforce_lock('active', 'sort_order');

    CREATE TRIGGER sports_no_delete_after_publication
    BEFORE DELETE ON "sports"
    FOR EACH ROW EXECUTE FUNCTION record_reference_block_delete();
  `)
}
