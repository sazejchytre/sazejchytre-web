import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / D-025 (assignment 14.11): refuse rollback on a populated database.
 *
 * The newest SC-023 migration. Its `up` changes nothing. Its `down` runs
 * first in any rollback (newest first) and refuses before anything is
 * changed:
 *  - on ANY database that holds observer evidence (observations, runs,
 *    cancellation requests or applications), so a rollback never undoes
 *    the newer migrations and then stops at an older refusal half way;
 *  - on a database WITHOUT both SC-022 markers that holds accounts,
 *    published tips, audit records, corrections or observations.
 * On an empty disposable database the whole chain goes down. The historical
 * `create_auth_schema` migration is not touched.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  // Nothing to change: this migration exists for its `down`.
  await db.execute(sql`SELECT 1`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
    DO $$
    DECLARE
      found text[] := ARRAY[]::text[];
    BEGIN
      IF EXISTS (SELECT 1 FROM "record_observations") OR EXISTS (SELECT 1 FROM "observer_runs")
         OR EXISTS (SELECT 1 FROM "cancellation_applications")
         OR EXISTS (SELECT 1 FROM "tip_audit_events" WHERE type::text = 'CANCELLATION_REQUESTED') THEN
        RAISE EXCEPTION
          'refusing to roll back SC-023: observer evidence exists and this rollback would discard it'
          USING ERRCODE = 'object_in_use',
                HINT = 'Nothing was rolled back. Keep the migrations, or export and archive the evidence and get the owner''s approval first.';
      END IF;

      IF sc023_is_disposable_database() THEN
        RETURN;
      END IF;

      IF EXISTS (SELECT 1 FROM "users") THEN found := array_append(found, 'administrator accounts'); END IF;
      IF to_regclass('auth."user"') IS NOT NULL AND EXISTS (SELECT 1 FROM auth."user") THEN
        found := array_append(found, 'customer accounts');
      END IF;
      IF EXISTS (SELECT 1 FROM "customers") THEN found := array_append(found, 'customers'); END IF;
      IF EXISTS (SELECT 1 FROM "tips" WHERE status::text <> 'DRAFT') THEN found := array_append(found, 'published tips'); END IF;
      IF EXISTS (SELECT 1 FROM "tip_audit_events") THEN found := array_append(found, 'audit records'); END IF;
      IF EXISTS (SELECT 1 FROM "tip_corrections") THEN found := array_append(found, 'corrections'); END IF;
      IF EXISTS (SELECT 1 FROM "record_observations") THEN found := array_append(found, 'observations'); END IF;

      IF cardinality(found) > 0 THEN
        RAISE EXCEPTION
          'refusing to roll back SC-023 on a database without both disposable markers that holds %',
          array_to_string(found, ', ')
          USING ERRCODE = 'object_in_use',
                HINT = 'Nothing was rolled back. Keep the migrations; a rollback is verified only on an empty disposable database.';
      END IF;
    END
    $$;
  `)
}
