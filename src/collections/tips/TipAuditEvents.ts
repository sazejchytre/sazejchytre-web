import type { CollectionConfig } from 'payload'

import { canAccessAdminPanel, denyAll, isAdmin } from '@/lib/access'
import { blockDeletes, lockFieldsAfterCreate } from '@/lib/billing/append-only'
import {
  CLOSURE_REASONS,
  TIP_AUDIT_EVENT_TYPES,
  toOptions,
} from '@/lib/tips/constants'
import {
  attributeAuditEvent,
  cancellationRequestEndpoint,
  prepareClosureEvent,
} from '@/lib/tips/immutability'

/**
 * Append-only history of everything that happened to a tip.
 *
 * WHY IT MATTERS HERE MORE THAN ANYWHERE ELSE
 *
 * The immutability rules stop a published tip being edited. This is what shows
 * that nothing was: every status transition and every settlement leaves a row
 * with who did it, when, and the before and after values. Immutability is the
 * lock; this is the record of the lock never having been forced.
 *
 * Without it, "we never edited that tip" is a claim about our own behaviour
 * that nobody can check. With it, the absence of a row is itself evidence.
 *
 * Blocked TWICE over, as with the billing model's subscription events:
 *
 *   - `access.update` / `access.delete` deny it, which stops a caller that
 *     should not be writing at all;
 *   - the hooks also fire for `overrideAccess: true`, which every server-side
 *     path uses — including the settlement automation that writes these rows.
 *     Without the hooks, our own code could rewrite the history it just made.
 *
 * `before` and `after` are JSON because the shape differs per event type: a
 * status transition carries two statuses, a settlement carries a list of
 * outcomes. Typed columns would fit one and be null for the rest.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * A `VOIDED` EVENT IS THE VOID
 *
 * A published tip is never voided by editing its status. Inserting an event
 * of type `VOIDED`, with a `reason` from `VOID_REASONS` and a note, makes the
 * database check the tip (no leg won or lost, every leg dead, the reason
 * corroborated by an event status or a void leg), stamp the record with its
 * own clock, role and transaction, and only then move the tip to `VOIDED`, in
 * the same statement. A plain status update to `VOIDED` is refused. A
 * rollback removes the event and the void together.
 *
 * `recordedAt`, `databaseRole` and `transactionId` are stamped by the
 * database on every event, whatever the caller sends. `occurredAt` stays the
 * caller's own account of when something happened.
 */
export const TipAuditEvents: CollectionConfig = {
  slug: 'tip-audit-events',
  admin: {
    useAsTitle: 'type',
    defaultColumns: ['tip', 'type', 'occurredAt', 'actor'],
    group: 'Tipy',
    description:
      'Neměnná historie. Zápis je možný jen přidáním, nikdy úpravou.',
  },
  access: {
    create: isAdmin,
    read: isAdmin,
    // Append-only: a history that can be edited is not a history.
    update: denyAll,
    delete: denyAll,
    admin: canAccessAdminPanel,
  },
  // The cancellation request path (D-025): idempotent, session-attributed.
  endpoints: [
    {
      path: '/cancellation-requests',
      method: 'post',
      handler: cancellationRequestEndpoint,
    },
  ],
  indexes: [
    { fields: ['tip', 'occurredAt'], unique: false },
    { fields: ['type', 'occurredAt'], unique: false },
  ],
  fields: [
    {
      name: 'tip',
      type: 'relationship',
      relationTo: 'tips',
      required: true,
      hasMany: false,
      index: true,
    },
    {
      name: 'type',
      type: 'select',
      options: toOptions(TIP_AUDIT_EVENT_TYPES),
      required: true,
    },
    {
      name: 'occurredAt',
      type: 'date',
      required: true,
      index: true,
      admin: {
        description:
          'When it happened, as reported by whatever caused it. `createdAt` is when we stored it.',
      },
    },
    {
      name: 'author',
      type: 'relationship',
      relationTo: 'users',
      hasMany: false,
      index: true,
      admin: {
        readOnly: true,
        description:
          'The administrator, taken from the signed-in session. Stable when a display name changes. Empty when the write did not come from an administrator session; the database role then identifies the writer.',
      },
    },
    {
      name: 'actor',
      type: 'text',
      required: true,
      admin: {
        readOnly: true,
        description:
          'Display identity, derived by the database: the administrator name (never an email address), or `db:<role>` for a write that did not come from an administrator session.',
      },
    },
    {
      name: 'before',
      type: 'json',
      admin: { description: 'Relevant values before the change.' },
    },
    {
      name: 'after',
      type: 'json',
      admin: { description: 'Relevant values after the change.' },
    },
    {
      name: 'reason',
      type: 'select',
      options: toOptions(CLOSURE_REASONS),
      admin: {
        description:
          'Required for VOIDED and CANCELLATION_REQUESTED. A void reason is checked against the event status or the leg outcomes. A cancellation request is decided by the database observer: accepted only when the publication is verified and the request was observed before the deadline.',
      },
    },
    {
      name: 'note',
      type: 'textarea',
      admin: {
        description:
          'Human explanation. Required for VOIDED and CANCELLATION_REQUESTED, at least 10 characters, and shown publicly with the record.',
      },
    },
    {
      name: 'recordedAt',
      type: 'date',
      index: true,
      access: { create: () => false, update: () => false },
      admin: {
        readOnly: true,
        description: 'Transaction time, stamped by the database.',
      },
    },
    {
      name: 'databaseRole',
      type: 'text',
      access: { create: () => false, update: () => false },
      admin: {
        readOnly: true,
        description: 'The database login that wrote the event.',
      },
    },
    {
      name: 'transactionId',
      type: 'text',
      access: { create: () => false, update: () => false },
      admin: {
        hidden: true,
        description:
          'Database transaction that wrote the event. Ties a closure to the status change it records.',
      },
    },
  ],
  hooks: {
    beforeValidate: [
      lockFieldsAfterCreate('A tip audit event', []),
      prepareClosureEvent,
      attributeAuditEvent,
    ],
    beforeDelete: [blockDeletes('A tip audit event')],
  },
  labels: { singular: 'Záznam o tipu', plural: 'Záznamy o tipech' },
  timestamps: true,
}
