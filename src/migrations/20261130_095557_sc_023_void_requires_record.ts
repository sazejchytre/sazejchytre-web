import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023: a published tip is voided only by a recorded, corroborated act.
 *
 * Adds the reason and the database's own witness (`recorded_at`,
 * `database_role`, `transaction_id`) to `tip_audit_events`, and makes an
 * event of type VOIDED the only way a PUBLISHED tip becomes VOIDED. The rule:
 *
 *  - no leg may be decided won or lost (WON, LOST, HALF_WON, HALF_LOST);
 *  - every leg must be dead: VOID, or on an event recorded as POSTPONED or
 *    CANCELLED. A leg that can still produce a result is never a reason;
 *  - the reason, from a closed set, must match the recorded state:
 *    EVENT_POSTPONED and EVENT_CANCELLED an event status, MARKET_VOIDED a
 *    leg recorded as VOID;
 *  - a note of at least 10 characters and an author.
 *
 * The status change and its record are one statement, so a rollback removes
 * both. Earlier migrations stay as committed.
 */

/* ---------------------------------------------------------------------------
 * Hand-written part: a void is a recorded, corroborated act.
 *
 * Runs after the generated DDL in `up`. A published tip moves to VOIDED only
 * by inserting a `tip_audit_events` row of type VOIDED. The insert checks the
 * tip under its row lock, stamps the record with the database's own clock,
 * role and transaction, and applies the status change in the same statement.
 * A plain status update to VOIDED is refused unless such a row was written for
 * that tip in the same transaction.
 *
 * Lock order matches publication: the tip row first, then its events in id
 * order (FOR SHARE here, because a void only reads them).
 * ------------------------------------------------------------------------- */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const VOID_FUNCTIONS = `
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
   CREATE TYPE "public"."enum_tip_audit_events_reason" AS ENUM('EVENT_POSTPONED', 'EVENT_CANCELLED', 'MARKET_VOIDED');
  ALTER TABLE "tip_audit_events" ADD COLUMN "reason" "enum_tip_audit_events_reason";
  ALTER TABLE "tip_audit_events" ADD COLUMN "recorded_at" timestamp(3) with time zone;
  ALTER TABLE "tip_audit_events" ADD COLUMN "database_role" varchar;
  ALTER TABLE "tip_audit_events" ADD COLUMN "transaction_id" varchar;
  CREATE INDEX "tip_audit_events_recorded_at_idx" ON "tip_audit_events" USING btree ("recorded_at");`)

  await db.execute(sql.raw(VOID_FUNCTIONS))

  await db.execute(sql`
    CREATE TRIGGER tip_audit_events_prepare
    BEFORE INSERT ON "tip_audit_events"
    FOR EACH ROW EXECUTE FUNCTION tip_audit_events_prepare();

    CREATE TRIGGER tip_audit_events_apply_closure
    AFTER INSERT ON "tip_audit_events"
    FOR EACH ROW EXECUTE FUNCTION tip_audit_events_apply_closure();

    CREATE TRIGGER tips_closure_requires_record
    BEFORE UPDATE ON "tips"
    FOR EACH ROW EXECUTE FUNCTION tips_closure_requires_record();
  `)

  // Report what the new rule cannot vouch for: tips voided before it existed
  // with a leg decided won or lost. Nothing is changed to make them fit.
  const result = (await db.execute(sql`
    SELECT count(DISTINCT t.id)::int AS n FROM "tips" t
      JOIN "tip_selections" s ON s.tip_id = t.id
     WHERE t.status = 'VOIDED'
       AND s.outcome IN ('WON', 'LOST', 'HALF_WON', 'HALF_LOST')
  `)) as unknown as { rows?: { n?: unknown }[] }
  const voidedWithDecidedLegs = Number(result.rows?.[0]?.n ?? 0)
  const message = `SC-023 void rule installed. Pre-existing VOIDED tips with a leg decided won or lost: ${voidedWithDecidedLegs}`

  if (voidedWithDecidedLegs > 0) {
    payload.logger.warn(message)
  } else {
    payload.logger.info(message)
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  // Dropping these columns would discard the reason and the database's
  // witness of every event written since. Refuse instead of losing them.
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "tip_audit_events"
                  WHERE reason IS NOT NULL OR transaction_id IS NOT NULL) THEN
        RAISE EXCEPTION
          'refusing to roll back: tip_audit_events holds void records or database-stamped events that this rollback would destroy'
          USING ERRCODE = 'object_in_use',
                HINT = 'Keep the migration, or export and archive the audit trail and get the owner''s approval first.';
      END IF;
    END
    $$;
  `)

  await db.execute(sql`
    DROP TRIGGER IF EXISTS tips_closure_requires_record ON "tips";
    DROP TRIGGER IF EXISTS tip_audit_events_apply_closure ON "tip_audit_events";
    DROP TRIGGER IF EXISTS tip_audit_events_prepare ON "tip_audit_events";
    DROP FUNCTION IF EXISTS tips_closure_requires_record();
    DROP FUNCTION IF EXISTS tip_audit_events_apply_closure();
    DROP FUNCTION IF EXISTS tip_audit_events_prepare();
  `)

  // Generated by `pnpm migrate:create`.
  await db.execute(sql`
   DROP INDEX "tip_audit_events_recorded_at_idx";
  ALTER TABLE "tip_audit_events" DROP COLUMN "reason";
  ALTER TABLE "tip_audit_events" DROP COLUMN "recorded_at";
  ALTER TABLE "tip_audit_events" DROP COLUMN "database_role";
  ALTER TABLE "tip_audit_events" DROP COLUMN "transaction_id";
  DROP TYPE "public"."enum_tip_audit_events_reason";`)
}
