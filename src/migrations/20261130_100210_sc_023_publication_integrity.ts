import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023: publication integrity, the database clock and the commit-time
 * deadline.
 *
 * Replaces `tips_enforce_immutability()` (last defined by
 * `20261128_192000_sc_023_record_invariant_triggers`, which stays as
 * committed) so that publication:
 *
 *  - takes its time from the database: `published_at` is stamped with
 *    `clock_timestamp()` read after the row locks, and a caller-supplied
 *    value is refused. The one exception is a database its owner marked as
 *    disposable (SC-022: the `sc_fixture_` name and the
 *    `sazejchytre:disposable:v1:<name>` comment, read live on every
 *    publication), and only when the session asks for it with
 *    `sazejchytre.fixture_publication = 'backdate'`. A runtime role cannot set
 *    a database comment, so it cannot create that exception;
 *  - refuses a tip whose rows carry a fixture marker outside such a database;
 *  - refuses once the earliest event has started (judged against the
 *    publication time, under the event locks), and refuses an event already
 *    marked as started, finished, postponed or cancelled;
 *  - refuses a draft with a decided leg or with `settled_at` set;
 *  - defaults `public_at` to 24 hours after the publication time.
 *
 * A deferred constraint trigger repeats the deadline at commit and refuses a
 * commit more than PUBLICATION_COMMIT_TOLERANCE after the stamped publication
 * time. LIMITS, stated rather than implied: a client can fire deferred
 * constraints early with `SET CONSTRAINTS ALL IMMEDIATE` and then hold the
 * transaction open; the session timeouts that would bound that are role
 * defaults a session can override, and PostgreSQL 16 has no transaction
 * timeout. A role that owns the tables can disable any trigger. See
 * `docs/DATABASE.md`, "Deadline integrity".
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

/** How long a publishing transaction may stay open after it stamped its time. */
const PUBLICATION_COMMIT_TOLERANCE = `interval '15 seconds'`

const IS_DISPOSABLE = `
  CREATE OR REPLACE FUNCTION sc023_is_disposable_database()
  RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT current_database() ~ '^sc_fixture_[a-z0-9_]{1,40}$'
       AND pg_catalog.shobj_description(d.oid, 'pg_database')
           = 'sazejchytre:disposable:v1:' || current_database()
      FROM pg_catalog.pg_database d
     WHERE d.datname = current_database()
  $$;
`

const NEW_FUNCTION = `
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

const AT_COMMIT = `
  CREATE OR REPLACE FUNCTION tips_publication_deadline_at_commit()
  RETURNS TRIGGER AS $$
  DECLARE
    earliest_start timestamptz;
    not_scheduled integer;
    at_commit timestamptz := clock_timestamp();
  BEGIN
    IF current_setting('sazejchytre.fixture_publication', true) = 'backdate'
       AND sc023_is_disposable_database() THEN
      RETURN NULL;
    END IF;

    SELECT min(e.starts_at), count(*) FILTER (WHERE e.status <> 'SCHEDULED')
      INTO earliest_start, not_scheduled
      FROM "sporting_events" e
     WHERE e.id IN (SELECT s.sporting_event_id FROM "tip_selections" s
                     WHERE s.tip_id = NEW.id);

    IF at_commit >= earliest_start OR not_scheduled > 0 THEN
      RAISE EXCEPTION
        'tip % reached commit at or after the start of its earliest event (% >= %)',
        NEW.id, at_commit, earliest_start ${REFUSE};
    END IF;

    IF at_commit - NEW.published_at > ${PUBLICATION_COMMIT_TOLERANCE} THEN
      RAISE EXCEPTION
        'tip % committed % after its database publication time; the tolerance is %',
        NEW.id, at_commit - NEW.published_at, ${PUBLICATION_COMMIT_TOLERANCE} ${REFUSE};
    END IF;

    RETURN NULL;
  END;
  $$ LANGUAGE plpgsql;
`

const PREVIOUS_FUNCTION = `
    CREATE OR REPLACE FUNCTION tips_enforce_immutability()
    RETURNS TRIGGER AS $$
    DECLARE
      changed text[];
      leg_count integer;
      pending_count integer;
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

        IF NEW.published_at IS NULL THEN
          RAISE EXCEPTION 'tip % cannot be published without published_at',
            OLD.id ${REFUSE};
        END IF;

        -- This UPDATE holds the tip row, and every selection writer takes the
        -- same row lock first, so the set of selections read here is final.
        SELECT count(*) INTO leg_count
          FROM "tip_selections" s WHERE s.tip_id = NEW.id;

        IF leg_count = 0 THEN
          RAISE EXCEPTION 'tip % cannot be published without a selection',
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

export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(IS_DISPOSABLE))
  await db.execute(sql.raw(NEW_FUNCTION))
  await db.execute(sql.raw(AT_COMMIT))

  await db.execute(sql`
    CREATE CONSTRAINT TRIGGER tips_publication_deadline_at_commit
    AFTER UPDATE ON "tips"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (OLD.status = 'DRAFT' AND NEW.status = 'PUBLISHED')
    EXECUTE FUNCTION tips_publication_deadline_at_commit();
  `)

  // What the new rules cannot vouch for among rows published before them.
  const count = async (query: ReturnType<typeof sql>): Promise<number> => {
    const result = (await db.execute(query)) as unknown as {
      rows?: { n?: unknown }[]
    }
    return Number(result.rows?.[0]?.n ?? 0)
  }

  const findings = {
    publishedAtOrAfterEarliestStart: await count(sql`
      SELECT count(*)::int AS n FROM "tips" t
       WHERE t.status <> 'DRAFT' AND t.published_at IS NOT NULL
         AND t.published_at >= (SELECT min(e.starts_at) FROM "sporting_events" e
                                  JOIN "tip_selections" s ON s.sporting_event_id = e.id
                                 WHERE s.tip_id = t.id)
    `),
    publishedWithLegDecidedBeforePublication: await count(sql`
      SELECT count(DISTINCT t.id)::int AS n FROM "tips" t
        JOIN "tip_selections" s ON s.tip_id = t.id
       WHERE t.status <> 'DRAFT' AND t.published_at IS NOT NULL
         AND s.settled_at IS NOT NULL AND s.settled_at <= t.published_at
    `),
  }

  const message =
    'SC-023 publication integrity installed. Pre-existing rows the new rules cannot vouch for: ' +
    JSON.stringify(findings)

  if (Object.values(findings).some((n) => n > 0)) {
    payload.logger.warn(message)
  } else {
    payload.logger.info(message)
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DROP TRIGGER IF EXISTS tips_publication_deadline_at_commit ON "tips";
    DROP FUNCTION IF EXISTS tips_publication_deadline_at_commit();
  `)

  // The body defined by 20261128_192000_sc_023_record_invariant_triggers,
  // copied verbatim.
  await db.execute(sql.raw(PREVIOUS_FUNCTION))

  await db.execute(sql`DROP FUNCTION IF EXISTS sc023_is_disposable_database();`)
}
