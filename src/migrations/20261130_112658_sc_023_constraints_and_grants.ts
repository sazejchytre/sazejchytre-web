import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * SC-023: constraints, the rollback guard and the grant check.
 *
 * 1. EXPLICIT RESTRICT. The foreign keys of the audit trail were generated
 *    as ON DELETE SET NULL on NOT NULL columns (or, for the author, on an
 *    append-only row), which refuses a delete only through an unrelated
 *    error. They now say what they mean: a selection, a tip or an
 *    administrator that the audit trail refers to cannot be deleted.
 *    Payload's own snapshot still records SET NULL; the database is what
 *    holds, as with the triggers.
 *
 * 2. THE ROLLBACK GUARD. This is the newest SC-023 migration, so its `down`
 *    runs first in any rollback. It refuses while a correction, a void or a
 *    cancellation record exists, instead of letting an older `down` drop the
 *    trail and leave the corrected results behind. Every SC-023 migration
 *    after `20261128_192000` also guards its own `down`.
 *
 * 3. THE GRANT CHECK. Tables a migration creates are usable by the runtime
 *    role only through a grant. With default privileges set as
 *    `docs/DATABASE.md` describes, that is automatic. On a database whose
 *    grants were given by hand before this package, it is not: the migration
 *    logs every role that can write `tips` but not the audit tables, with
 *    the statement to fix it. It grants nothing itself; it cannot know which
 *    role is the runtime one.
 */

const AUDIT_FOREIGN_KEYS = [
  ['tip_corrections', 'tip_corrections_selection_id_tip_selections_id_fk', 'selection_id', 'tip_selections'],
  ['tip_corrections', 'tip_corrections_tip_id_tips_id_fk', 'tip_id', 'tips'],
  ['tip_corrections', 'tip_corrections_author_id_users_id_fk', 'author_id', 'users'],
  ['tip_audit_events', 'tip_audit_events_author_id_users_id_fk', 'author_id', 'users'],
] as const

const rebuild = (action: 'restrict' | 'set null') =>
  AUDIT_FOREIGN_KEYS.map(
    ([table, name, column, target]) =>
      `ALTER TABLE "${table}" DROP CONSTRAINT IF EXISTS "${name}";
       ALTER TABLE "${table}" ADD CONSTRAINT "${name}" FOREIGN KEY ("${column}")
         REFERENCES "public"."${target}"("id") ON DELETE ${action} ON UPDATE no action;`,
  ).join('\n')

export async function up({ db, payload }: MigrateUpArgs): Promise<void> {
  await db.execute(sql.raw(rebuild('restrict')))

  const result = (await db.execute(sql`
    SELECT r.rolname AS role
      FROM pg_catalog.pg_roles r
     WHERE NOT r.rolsuper
       AND r.rolname <> current_user
       AND r.rolname !~ '^pg_'
       AND pg_catalog.has_table_privilege(r.oid, 'public.tips', 'INSERT')
       AND (NOT pg_catalog.has_table_privilege(r.oid, 'public.tip_corrections', 'INSERT')
            OR NOT pg_catalog.has_sequence_privilege(r.oid, 'public.tip_corrections_id_seq', 'USAGE'))
     ORDER BY 1
  `)) as unknown as { rows?: { role?: unknown }[] }
  const missing = (result.rows ?? []).map((row) => String(row.role))

  if (missing.length > 0) {
    payload.logger.warn(
      `SC-023 grant check: these roles can write "tips" but not the audit tables: ${missing.join(', ')}. ` +
        'Run, as the schema owner, for each: GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO <role>; ' +
        'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO <role>; and set default privileges as docs/DATABASE.md describes.',
    )
  } else {
    payload.logger.info('SC-023 grant check: no role is missing access to the audit tables.')
  }
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  // The guard for the whole SC-023 trail: an older down would drop the
  // corrections table and leave the corrected results behind.
  await db.execute(sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM "tip_corrections")
         OR EXISTS (SELECT 1 FROM "tip_audit_events"
                     WHERE type::text IN ('VOIDED', 'CANCELLED')) THEN
        RAISE EXCEPTION
          'refusing to roll back: correction, void or cancellation records exist and the rollback chain would destroy them'
          USING ERRCODE = 'object_in_use',
                HINT = 'Keep the migrations, or export and archive the audit trail and get the owner''s approval first.';
      END IF;
    END
    $$;
  `)

  await db.execute(sql.raw(rebuild('set null')))
}
