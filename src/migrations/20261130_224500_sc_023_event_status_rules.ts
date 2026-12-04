import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-025: event status rules.
 *
 *  - FINISHED is terminal for an event's status. The score stays correctable
 *    as D-019 allows; only the status cannot leave FINISHED.
 *  - A change to POSTPONED or CANCELLED at or after the event's deadline
 *    needs a reason of at least 10 characters, written with the change into
 *    `status_change_reason`. The event history records it, and the projection
 *    shows it with every tip on that event.
 *  - A SETTLED tip never becomes VOIDED: already refused by the status
 *    whitelist of `tips_enforce_immutability` and by the void trigger, which
 *    takes only a PUBLISHED tip. Asserted by the tests, unchanged here.
 *
 * The event's deadline is the earliest D-025 deadline over the legs on it
 * (`sc023_event_deadline`), or its current start when no leg refers to it.
 */

const REFUSE = `USING ERRCODE = 'integrity_constraint_violation'`

const FUNCTIONS = `
  CREATE OR REPLACE FUNCTION sporting_events_status_rules()
  RETURNS TRIGGER AS $$
  DECLARE
    d timestamptz;
  BEGIN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;

    IF OLD.status::text = 'FINISHED' THEN
      RAISE EXCEPTION
        'Událost % je ukončená (FINISHED) a její stav už se nemění (pokus: %). Opravit lze jen výsledek.',
        OLD.id, NEW.status ${REFUSE};
    END IF;

    IF NEW.status::text IN ('POSTPONED', 'CANCELLED') THEN
      SELECT COALESCE(
               min(sc023_event_deadline(OLD.id, s.snapshot_starts_at, clock_timestamp(), 3600)),
               sc023_event_deadline(OLD.id, NULL, clock_timestamp(), 3600))
        INTO d
        FROM tip_selections s WHERE s.sporting_event_id = OLD.id;

      IF clock_timestamp() >= d
         AND (NEW.status_change_reason IS NOT DISTINCT FROM OLD.status_change_reason
              OR NEW.status_change_reason IS NULL
              OR char_length(btrim(NEW.status_change_reason)) < 10) THEN
        RAISE EXCEPTION
          'Změna stavu události % na % po termínu (%) potřebuje nový důvod o alespoň 10 znacích (status_change_reason). Důvod se zobrazí u každého tipu na tuto událost.',
          OLD.id, NEW.status, d ${REFUSE};
      END IF;
    END IF;

    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
`

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(FUNCTIONS))
  await db.execute(sql`
    CREATE TRIGGER sporting_events_status_rules
    BEFORE UPDATE ON "sporting_events"
    FOR EACH ROW EXECUTE FUNCTION sporting_events_status_rules();
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DROP TRIGGER IF EXISTS sporting_events_status_rules ON "sporting_events";
    DROP FUNCTION IF EXISTS sporting_events_status_rules();
  `)
}
