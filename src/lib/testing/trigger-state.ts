import assert from 'node:assert/strict'
import type pg from 'pg'

// Include foreign-key triggers in the snapshot as well as the domain triggers.
export async function readProtectedTriggers(client: pg.Client) {
  const { rows } = await client.query<{
    relation: string
    name: string
    state: string
  }>(`
    SELECT c.relname AS relation, t.tgname AS name, t.tgenabled AS state
      FROM pg_catalog.pg_trigger t
      JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'auth')
     ORDER BY n.nspname, c.relname, t.tgname
  `)
  const names = new Set(rows.map((row) => row.name))
  for (const required of [
    'tips_immutable_after_publication',
    'tips_no_delete_after_publication',
    'tip_selections_immutable_after_publication',
    'tip_selections_no_insert_after_publication',
    'tip_selections_no_delete_after_publication',
    'tip_audit_events_no_update',
    'tip_audit_events_no_delete',
    // Published-record invariants (SC-023).
    'tips_insert_as_draft',
    'tips_closure_requires_record',
    'tips_publication_deadline_at_commit',
    'tips_settlement_awaits_cancellation',
    'tip_selections_settlement_awaits_cancellation',
    'sporting_events_observe_start',
    'tip_corrections_refuse_cancelled',
    // Observer evidence (D-025).
    'record_settings_validate',
    'record_settings_no_delete',
    'record_settings_no_truncate',
    'sporting_events_record_history',
    'sporting_events_attribution_scope',
    'tips_fixture_observation',
    // Honest path and recovery freeze (D-025).
    'tips_publication_honest_path',
    'sporting_events_status_rules',
    'tip_audit_events_request_honest_path',
    'record_settings_validate_freeze',
    'tips_writes_frozen',
    'tip_selections_writes_frozen',
    'tip_audit_events_writes_frozen',
    'tip_corrections_writes_frozen',
    'sporting_events_writes_frozen',
    'competitions_writes_frozen',
    'sports_writes_frozen',
    'observer_runs_prepare',
    'observer_runs_append_only',
    'observer_runs_no_truncate',
    'record_observations_prepare',
    'record_observations_append_only',
    'record_observations_no_truncate',
    'cancellation_applications_prepare',
    'cancellation_applications_append_only',
    'cancellation_applications_no_truncate',
    'event_history_prepare',
    'event_history_append_only',
    'event_history_no_truncate',
    'restoration_log_prepare',
    'restoration_log_append_only',
    'restoration_log_no_truncate',
    'tip_audit_events_prepare',
    'tip_audit_events_apply_closure',
    'tips_no_truncate',
    'tip_selections_no_truncate',
    'tip_audit_events_no_truncate',
    'tip_corrections_prepare',
    'tip_corrections_apply',
    'tip_corrections_no_update',
    'tip_corrections_no_delete',
    'tip_corrections_no_truncate',
    'sporting_events_guard_published_dependency',
    'competitions_guard_published_dependency',
    'sports_guard_published_dependency',
    'credit_notes_total_within_invoice',
  ]) {
    assert.ok(names.has(required), `Missing database protection: ${required}`)
  }
  for (const row of rows) {
    assert.ok(
      ['O', 'A'].includes(row.state),
      `Inactive trigger: ${row.relation}.${row.name}`,
    )
  }
  return rows
}
