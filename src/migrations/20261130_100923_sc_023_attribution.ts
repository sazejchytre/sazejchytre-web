import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023: attribution from the administrator session.
 *
 * Adds `author_id` (the administrator's stable id) to `tip_corrections`
 * and `tip_audit_events`, and makes the database derive `actor`, the display
 * identity, instead of storing what the caller sent:
 *
 *  - with an `author_id`, the administrator's name, or
 *    `Administrátor #<id>` when the name is empty or looks like an email
 *    address. A private address never becomes the display identity;
 *  - without one, `db:<session_user>`. A direct SQL write, or an automated
 *    process under its own role, is therefore distinguishable from an
 *    administrator's write in the stored record.
 *
 * `database_role` stays the separate witness of the login that wrote the
 * row. The application sets `author_id` only from a verified administrator
 * session; a role that can write these tables directly can claim any
 * `author_id`, which is the trust boundary `docs/DATABASE.md` describes.
 *
 * Replaces `tip_corrections_prepare()` (from
 * `20261128_192000_sc_023_record_invariant_triggers`) and
 * `tip_audit_events_prepare()` (from
 * `20261130_095557_sc_023_void_requires_record`); `down` restores both
 * verbatim. Earlier migrations stay as committed.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const DISPLAY = `
  CREATE OR REPLACE FUNCTION sc023_administrator_display(administrator integer)
  RETURNS text
  LANGUAGE sql STABLE AS $$
    SELECT CASE
             WHEN btrim(COALESCE(u.name, '')) <> '' AND position('@' IN u.name) = 0
               THEN btrim(u.name)
             ELSE 'Administrátor #' || u.id
           END
      FROM "users" u
     WHERE u.id = administrator
  $$;
`

const NEW_CORRECTIONS_PREPARE = `
    CREATE OR REPLACE FUNCTION tip_corrections_prepare()
    RETURNS TRIGGER AS $$
    DECLARE
      leg record;
      parent_status text;
    BEGIN
      -- Same lock order as an ordinary selection update: the selection row,
      -- then its tip.
      SELECT s.id, s.tip_id, s.outcome::text AS outcome, s.closing_odds
        INTO leg
        FROM "tip_selections" s
       WHERE s.id = NEW.selection_id
         FOR NO KEY UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'correction refers to unknown selection %',
          NEW.selection_id ${REFUSE};
      END IF;

      SELECT t.status INTO parent_status FROM "tips" t
       WHERE t.id = leg.tip_id FOR NO KEY UPDATE;

      IF parent_status = 'DRAFT' THEN
        RAISE EXCEPTION
          'selection % belongs to a draft; edit the draft instead of recording a correction',
          leg.id ${REFUSE};
      END IF;

      IF NEW.tip_id IS DISTINCT FROM leg.tip_id THEN
        RAISE EXCEPTION
          'correction names tip % but selection % belongs to tip %',
          NEW.tip_id, leg.id, leg.tip_id ${REFUSE};
      END IF;

      -- The previous value is read here, never taken from the caller.
      NEW.previous_outcome := leg.outcome::enum_tip_corrections_previous_outcome;
      NEW.previous_closing_odds := leg.closing_odds;

      -- An empty new closing price means "unchanged".
      IF NEW.new_closing_odds IS NULL THEN
        NEW.new_closing_odds := leg.closing_odds;
      END IF;

      IF (leg.outcome = 'PENDING') <> (NEW.new_outcome::text = 'PENDING') THEN
        RAISE EXCEPTION
          'a correction cannot settle a pending selection or return a decided one to PENDING (selection %: % -> %)',
          leg.id, leg.outcome, NEW.new_outcome ${REFUSE};
      END IF;

      IF NEW.new_outcome::text = leg.outcome
         AND NEW.new_closing_odds IS NOT DISTINCT FROM leg.closing_odds THEN
        RAISE EXCEPTION 'correction of selection % changes nothing', leg.id ${REFUSE};
      END IF;

      IF NEW.new_closing_odds IS NOT NULL
         AND (NEW.new_closing_odds < 1001 OR NEW.new_closing_odds > 1000000) THEN
        RAISE EXCEPTION 'correction of selection %: closing odds % out of range',
          leg.id, NEW.new_closing_odds ${REFUSE};
      END IF;

      IF NEW.reason IS NULL OR char_length(btrim(NEW.reason)) < 10 THEN
        RAISE EXCEPTION 'a correction needs a reason of at least 10 characters'
          ${REFUSE};
      END IF;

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

      -- Attribution the caller cannot choose.
      NEW.recorded_at := now();
      NEW.database_role := session_user;
      NEW.transaction_id := pg_current_xact_id()::text;
      NEW.created_at := now();
      NEW.updated_at := now();

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
`

const NEW_AUDIT_PREPARE = `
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
`

const PREVIOUS_CORRECTIONS_PREPARE = `
    CREATE OR REPLACE FUNCTION tip_corrections_prepare()
    RETURNS TRIGGER AS $$
    DECLARE
      leg record;
      parent_status text;
    BEGIN
      -- Same lock order as an ordinary selection update: the selection row,
      -- then its tip.
      SELECT s.id, s.tip_id, s.outcome::text AS outcome, s.closing_odds
        INTO leg
        FROM "tip_selections" s
       WHERE s.id = NEW.selection_id
         FOR NO KEY UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'correction refers to unknown selection %',
          NEW.selection_id ${REFUSE};
      END IF;

      SELECT t.status INTO parent_status FROM "tips" t
       WHERE t.id = leg.tip_id FOR NO KEY UPDATE;

      IF parent_status = 'DRAFT' THEN
        RAISE EXCEPTION
          'selection % belongs to a draft; edit the draft instead of recording a correction',
          leg.id ${REFUSE};
      END IF;

      IF NEW.tip_id IS DISTINCT FROM leg.tip_id THEN
        RAISE EXCEPTION
          'correction names tip % but selection % belongs to tip %',
          NEW.tip_id, leg.id, leg.tip_id ${REFUSE};
      END IF;

      -- The previous value is read here, never taken from the caller.
      NEW.previous_outcome := leg.outcome::enum_tip_corrections_previous_outcome;
      NEW.previous_closing_odds := leg.closing_odds;

      -- An empty new closing price means "unchanged".
      IF NEW.new_closing_odds IS NULL THEN
        NEW.new_closing_odds := leg.closing_odds;
      END IF;

      IF (leg.outcome = 'PENDING') <> (NEW.new_outcome::text = 'PENDING') THEN
        RAISE EXCEPTION
          'a correction cannot settle a pending selection or return a decided one to PENDING (selection %: % -> %)',
          leg.id, leg.outcome, NEW.new_outcome ${REFUSE};
      END IF;

      IF NEW.new_outcome::text = leg.outcome
         AND NEW.new_closing_odds IS NOT DISTINCT FROM leg.closing_odds THEN
        RAISE EXCEPTION 'correction of selection % changes nothing', leg.id ${REFUSE};
      END IF;

      IF NEW.new_closing_odds IS NOT NULL
         AND (NEW.new_closing_odds < 1001 OR NEW.new_closing_odds > 1000000) THEN
        RAISE EXCEPTION 'correction of selection %: closing odds % out of range',
          leg.id, NEW.new_closing_odds ${REFUSE};
      END IF;

      IF NEW.reason IS NULL OR char_length(btrim(NEW.reason)) < 10 THEN
        RAISE EXCEPTION 'a correction needs a reason of at least 10 characters'
          ${REFUSE};
      END IF;

      IF NEW.actor IS NULL OR btrim(NEW.actor) = '' THEN
        RAISE EXCEPTION 'a correction needs an author' ${REFUSE};
      END IF;

      -- Attribution the caller cannot choose.
      NEW.recorded_at := now();
      NEW.database_role := session_user;
      NEW.transaction_id := pg_current_xact_id()::text;
      NEW.created_at := now();
      NEW.updated_at := now();

      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
`

const PREVIOUS_AUDIT_PREPARE = `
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

    IF NEW.actor IS NULL OR btrim(NEW.actor) = '' THEN
      RAISE EXCEPTION 'a void of tip % needs an author', NEW.tip_id ${REFUSE};
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

export async function up({ db }: MigrateUpArgs): Promise<void> {
  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TABLE "tip_audit_events" ADD COLUMN "author_id" integer;
  ALTER TABLE "tip_corrections" ADD COLUMN "author_id" integer;
  ALTER TABLE "tip_audit_events" ADD CONSTRAINT "tip_audit_events_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  ALTER TABLE "tip_corrections" ADD CONSTRAINT "tip_corrections_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  CREATE INDEX "tip_audit_events_author_idx" ON "tip_audit_events" USING btree ("author_id");
  CREATE INDEX "tip_corrections_author_idx" ON "tip_corrections" USING btree ("author_id");`)

  await db.execute(sql.raw(DISPLAY))
  await db.execute(sql.raw(NEW_CORRECTIONS_PREPARE))
  await db.execute(sql.raw(NEW_AUDIT_PREPARE))
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  // Dropping author_id would discard who made each correction and closure.
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "tip_corrections" WHERE author_id IS NOT NULL)
         OR EXISTS (SELECT 1 FROM "tip_audit_events" WHERE author_id IS NOT NULL) THEN
        RAISE EXCEPTION
          'refusing to roll back: corrections or audit events are attributed to administrators and this rollback would discard who made them'
          USING ERRCODE = 'object_in_use',
                HINT = 'Keep the migration, or export and archive the audit trail and get the owner''s approval first.';
      END IF;
    END
    $$;
  `)

  await db.execute(sql.raw(PREVIOUS_AUDIT_PREPARE))
  await db.execute(sql.raw(PREVIOUS_CORRECTIONS_PREPARE))
  await db.execute(sql`DROP FUNCTION IF EXISTS sc023_administrator_display(integer);`)

  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   ALTER TABLE "tip_audit_events" DROP CONSTRAINT "tip_audit_events_author_id_users_id_fk";
  
  ALTER TABLE "tip_corrections" DROP CONSTRAINT "tip_corrections_author_id_users_id_fk";
  
  DROP INDEX "tip_audit_events_author_idx";
  DROP INDEX "tip_corrections_author_idx";
  ALTER TABLE "tip_audit_events" DROP COLUMN "author_id";
  ALTER TABLE "tip_corrections" DROP COLUMN "author_id";`)
}
