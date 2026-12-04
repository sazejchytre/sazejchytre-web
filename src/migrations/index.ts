import * as migration_20260810_180420_initial from './20260810_180420_initial';
import * as migration_20261015_085252_upgrade_payload_3_90 from './20261015_085252_upgrade_payload_3_90';
import * as migration_20261015_094554_step_2_billing_model from './20261015_094554_step_2_billing_model';
import * as migration_20261015_174626_step_3_carryover_fixes from './20261015_174626_step_3_carryover_fixes';
import * as migration_20261015_180000_create_auth_schema from './20261015_180000_create_auth_schema';
import * as migration_20261015_192555_step_3_auth_lockouts from './20261015_192555_step_3_auth_lockouts';
import * as migration_20261015_192644_step_3_lockout_integers from './20261015_192644_step_3_lockout_integers';
import * as migration_20261015_201043_step_3b_tips_model from './20261015_201043_step_3b_tips_model';
import * as migration_20261015_201500_tip_immutability_triggers from './20261015_201500_tip_immutability_triggers';
import * as migration_20261015_220849_step_4_billing from './20261015_220849_step_4_billing';
import * as migration_20261016_083730_step_5b_invoicing from './20261016_083730_step_5b_invoicing';
import * as migration_20261016_084500_credit_note_total_trigger from './20261016_084500_credit_note_total_trigger';
import * as migration_20261017_110000_step_5c_fakturoid from './20261017_110000_step_5c_fakturoid';
import * as migration_20261105_111540_step_6_public_site from './20261105_111540_step_6_public_site';
import * as migration_20261128_191937_sc_023_record_invariants from './20261128_191937_sc_023_record_invariants';
import * as migration_20261128_192000_sc_023_record_invariant_triggers from './20261128_192000_sc_023_record_invariant_triggers';
import * as migration_20261130_095557_sc_023_void_requires_record from './20261130_095557_sc_023_void_requires_record';
import * as migration_20261130_100210_sc_023_publication_integrity from './20261130_100210_sc_023_publication_integrity';
import * as migration_20261130_100923_sc_023_attribution from './20261130_100923_sc_023_attribution';
import * as migration_20261130_102113_sc_023_publication_snapshots from './20261130_102113_sc_023_publication_snapshots';
import * as migration_20261130_110249_sc_023_cancellation from './20261130_110249_sc_023_cancellation';
import * as migration_20261130_112658_sc_023_constraints_and_grants from './20261130_112658_sc_023_constraints_and_grants';
import * as migration_20261130_214348_sc_023_observer_evidence from './20261130_214348_sc_023_observer_evidence';
import * as migration_20261130_215640_sc_023_observer_function from './20261130_215640_sc_023_observer_function';
import * as migration_20261130_220542_sc_023_cancellation_request_type from './20261130_220542_sc_023_cancellation_request_type';
import * as migration_20261130_221500_sc_023_cancellation_request from './20261130_221500_sc_023_cancellation_request';
import * as migration_20261130_223000_sc_023_honest_path_and_freeze from './20261130_223000_sc_023_honest_path_and_freeze';
import * as migration_20261130_224500_sc_023_event_status_rules from './20261130_224500_sc_023_event_status_rules';
import * as migration_20261130_230000_sc_023_rollback_guard from './20261130_230000_sc_023_rollback_guard';
import * as migration_20261201_000500_sc_023_marker_false_not_null from './20261201_000500_sc_023_marker_false_not_null';

export const migrations = [
  {
    up: migration_20260810_180420_initial.up,
    down: migration_20260810_180420_initial.down,
    name: '20260810_180420_initial',
  },
  {
    up: migration_20261015_085252_upgrade_payload_3_90.up,
    down: migration_20261015_085252_upgrade_payload_3_90.down,
    name: '20261015_085252_upgrade_payload_3_90',
  },
  {
    up: migration_20261015_094554_step_2_billing_model.up,
    down: migration_20261015_094554_step_2_billing_model.down,
    name: '20261015_094554_step_2_billing_model',
  },
  {
    up: migration_20261015_174626_step_3_carryover_fixes.up,
    down: migration_20261015_174626_step_3_carryover_fixes.down,
    name: '20261015_174626_step_3_carryover_fixes',
  },
  {
    up: migration_20261015_180000_create_auth_schema.up,
    down: migration_20261015_180000_create_auth_schema.down,
    name: '20261015_180000_create_auth_schema',
  },
  {
    up: migration_20261015_192555_step_3_auth_lockouts.up,
    down: migration_20261015_192555_step_3_auth_lockouts.down,
    name: '20261015_192555_step_3_auth_lockouts',
  },
  {
    up: migration_20261015_192644_step_3_lockout_integers.up,
    down: migration_20261015_192644_step_3_lockout_integers.down,
    name: '20261015_192644_step_3_lockout_integers',
  },
  {
    up: migration_20261015_201043_step_3b_tips_model.up,
    down: migration_20261015_201043_step_3b_tips_model.down,
    name: '20261015_201043_step_3b_tips_model',
  },
  {
    up: migration_20261015_201500_tip_immutability_triggers.up,
    down: migration_20261015_201500_tip_immutability_triggers.down,
    name: '20261015_201500_tip_immutability_triggers',
  },
  {
    up: migration_20261015_220849_step_4_billing.up,
    down: migration_20261015_220849_step_4_billing.down,
    name: '20261015_220849_step_4_billing',
  },
  {
    up: migration_20261016_083730_step_5b_invoicing.up,
    down: migration_20261016_083730_step_5b_invoicing.down,
    name: '20261016_083730_step_5b_invoicing',
  },
  {
    up: migration_20261016_084500_credit_note_total_trigger.up,
    down: migration_20261016_084500_credit_note_total_trigger.down,
    name: '20261016_084500_credit_note_total_trigger',
  },
  {
    up: migration_20261017_110000_step_5c_fakturoid.up,
    down: migration_20261017_110000_step_5c_fakturoid.down,
    name: '20261017_110000_step_5c_fakturoid',
  },
  {
    up: migration_20261105_111540_step_6_public_site.up,
    down: migration_20261105_111540_step_6_public_site.down,
    name: '20261105_111540_step_6_public_site',
  },
  {
    up: migration_20261128_191937_sc_023_record_invariants.up,
    down: migration_20261128_191937_sc_023_record_invariants.down,
    name: '20261128_191937_sc_023_record_invariants',
  },
  {
    up: migration_20261128_192000_sc_023_record_invariant_triggers.up,
    down: migration_20261128_192000_sc_023_record_invariant_triggers.down,
    name: '20261128_192000_sc_023_record_invariant_triggers',
  },
  {
    up: migration_20261130_095557_sc_023_void_requires_record.up,
    down: migration_20261130_095557_sc_023_void_requires_record.down,
    name: '20261130_095557_sc_023_void_requires_record',
  },
  {
    up: migration_20261130_100210_sc_023_publication_integrity.up,
    down: migration_20261130_100210_sc_023_publication_integrity.down,
    name: '20261130_100210_sc_023_publication_integrity',
  },
  {
    up: migration_20261130_100923_sc_023_attribution.up,
    down: migration_20261130_100923_sc_023_attribution.down,
    name: '20261130_100923_sc_023_attribution',
  },
  {
    up: migration_20261130_102113_sc_023_publication_snapshots.up,
    down: migration_20261130_102113_sc_023_publication_snapshots.down,
    name: '20261130_102113_sc_023_publication_snapshots',
  },
  {
    up: migration_20261130_110249_sc_023_cancellation.up,
    down: migration_20261130_110249_sc_023_cancellation.down,
    name: '20261130_110249_sc_023_cancellation',
  },
  {
    up: migration_20261130_112658_sc_023_constraints_and_grants.up,
    down: migration_20261130_112658_sc_023_constraints_and_grants.down,
    name: '20261130_112658_sc_023_constraints_and_grants',
  },
  {
    up: migration_20261130_214348_sc_023_observer_evidence.up,
    down: migration_20261130_214348_sc_023_observer_evidence.down,
    name: '20261130_214348_sc_023_observer_evidence',
  },
  {
    up: migration_20261130_215640_sc_023_observer_function.up,
    down: migration_20261130_215640_sc_023_observer_function.down,
    name: '20261130_215640_sc_023_observer_function',
  },
  {
    up: migration_20261130_220542_sc_023_cancellation_request_type.up,
    down: migration_20261130_220542_sc_023_cancellation_request_type.down,
    name: '20261130_220542_sc_023_cancellation_request_type',
  },
  {
    up: migration_20261130_221500_sc_023_cancellation_request.up,
    down: migration_20261130_221500_sc_023_cancellation_request.down,
    name: '20261130_221500_sc_023_cancellation_request',
  },
  {
    up: migration_20261130_223000_sc_023_honest_path_and_freeze.up,
    down: migration_20261130_223000_sc_023_honest_path_and_freeze.down,
    name: '20261130_223000_sc_023_honest_path_and_freeze',
  },
  {
    up: migration_20261130_224500_sc_023_event_status_rules.up,
    down: migration_20261130_224500_sc_023_event_status_rules.down,
    name: '20261130_224500_sc_023_event_status_rules',
  },
  {
    up: migration_20261130_230000_sc_023_rollback_guard.up,
    down: migration_20261130_230000_sc_023_rollback_guard.down,
    name: '20261130_230000_sc_023_rollback_guard',
  },
  {
    up: migration_20261201_000500_sc_023_marker_false_not_null.up,
    down: migration_20261201_000500_sc_023_marker_false_not_null.down,
    name: '20261201_000500_sc_023_marker_false_not_null',
  },
];
