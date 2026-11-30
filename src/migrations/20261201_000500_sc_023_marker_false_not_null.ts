import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023 / SC-022: a missing disposable marker reads as false, never NULL.
 *
 * `sc023_is_disposable_database()` compared the database comment with the
 * expected marker. With the name marker present and no comment at all, the
 * comparison is NULL, so the function returned NULL instead of false. Every
 * `IF <marker>` treats NULL as false, but a negated test does not: in
 * `record_evidence_prepare()` (the FIXTURE observation gate) and
 * `tips_fixture_observation()` (F2), `NOT NULL` is NULL, which is not true,
 * so the refusal did not fire. F1, the back-dated publication those depend
 * on, was still refused on such a database, so no fixture observation could
 * arise through the application; this closes the gap at its root for every
 * caller. Found by the T20 scenario on a database with the name marker only.
 *
 * As the newest SC-023 migration it also carries the rollback refusal of
 * `…230000…` (assignment 14.11), checked before anything is changed.
 */

const PREVIOUS = `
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

const NULL_SAFE = `
  CREATE OR REPLACE FUNCTION sc023_is_disposable_database()
  RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT COALESCE(
      (SELECT current_database() ~ '^sc_fixture_[a-z0-9_]{1,40}$'
              AND pg_catalog.shobj_description(d.oid, 'pg_database')
                  = 'sazejchytre:disposable:v1:' || current_database()
         FROM pg_catalog.pg_database d
        WHERE d.datname = current_database()),
      false)
  $$;
`

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(NULL_SAFE))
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

  await db.execute(sql.raw(PREVIOUS))
}
