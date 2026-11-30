/**
 * Immutability of a published tip — the Payload-side half.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE THREAT MODEL IS US
 *
 * Everywhere else in this codebase, a hook is enough: the thing it defends
 * against is a bad request, and a request has to go through Payload. Here it is
 * not enough, because the thing worth defending against is **our own server
 * code** quietly improving the record after the fact — a migration, a support
 * script, a "fix" applied with `overrideAccess: true`, a well-meant patch that
 * nudges an odds figure from 1.900 to 2.100 on a tip that won.
 *
 * A hook cannot see any of that. So these rules exist TWICE:
 *
 *   - here, so a rejected edit produces a readable error naming the field;
 *   - as DATABASE TRIGGERS (migration `…_tip_immutability_triggers`), which
 *     hold against `overrideAccess`, against raw SQL, against a migration and
 *     against anything that reaches Postgres at all.
 *
 * The trigger is the guarantee. This file is the error message. Where they
 * disagree, the trigger wins — and the trigger is deliberately the stricter of
 * the two, so an edit that slips past a bug here still fails at the database.
 *
 * The complete set of database rules (publication locking, the frozen event,
 * competition and sport fields, one-way settlement and recorded corrections)
 * is in migration `…_sc_023_record_invariant_triggers` and in
 * `docs/DATABASE.md`.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE WHITELIST
 *
 * `MUTABLE_*_AFTER_PUBLICATION` lists what may still change, and everything
 * else is frozen. A whitelist rather than a list of locked fields on purpose:
 * a field somebody adds next month must be frozen by default, not accidentally
 * editable because nobody remembered to add it to a blacklist.
 */
import type {
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionBeforeValidateHook,
  Field,
  PayloadHandler,
} from 'payload'
import { APIError, addDataAndFileToRequest } from 'payload'

import { USERS_SLUG } from '../access.ts'
import { isSameValue } from '../billing/append-only.ts'
import {
  CANCEL_REASONS,
  CLOSURE_AUDIT_EVENT_TYPES,
  type TipAuditEventType,
  type TipStatus,
  VOID_REASONS,
  type VoidReason,
  isFrozenStatus,
  isLegalTipTransition,
} from './constants.ts'

/** Fields Payload manages itself; a change to these is never a user edit. */
const PAYLOAD_MANAGED = new Set(['id', 'updatedAt', 'createdAt'])

/**
 * What may still change on a published tip.
 *
 * `status` only along its legal transitions — enforced separately below.
 * `settledAt` is written once, when the last selection settles.
 */
export const MUTABLE_TIP_FIELDS_AFTER_PUBLICATION: readonly string[] = [
  'status',
  'settledAt',
] as const

/**
 * What may still change on a selection of a published tip.
 *
 * The result, and the closing price recorded at kick-off. Nothing about the
 * pick itself: not the event, the market, the selection, the line, the price
 * taken or the minimum price.
 *
 * Even these move ONE WAY only, and only while the tip is PUBLISHED: an
 * outcome from PENDING to a decided value, a closing price and `settledAt`
 * from empty to a value. Changing a value that is already recorded is a
 * correction, and a correction is a new `tip-corrections` document — see
 * `lockPublishedSelection` and `src/collections/tips/TipCorrections.ts`.
 */
export const MUTABLE_SELECTION_FIELDS_AFTER_PUBLICATION: readonly string[] = [
  'outcome',
  'closingOdds',
  'settledAt',
] as const

/**
 * The parent references of a reference row: what it hangs under, and the
 * provider ids that say which real-world fixture or league it is. Once a
 * published tip depends on a row, these cannot be re-pointed and the row
 * cannot be deleted. Everything else stays editable: the published record
 * reads its own snapshot, not these rows.
 */
export const PARENT_REFERENCE_FIELDS: Readonly<
  Record<'sporting-events' | 'competitions' | 'sports', readonly string[]>
> = Object.freeze({
  'sporting-events': ['competition', 'externalRefs'],
  competitions: ['sport', 'externalRefs'],
  sports: [],
})

const offendingFields = (
  data: Record<string, unknown> | undefined,
  original: Record<string, unknown>,
  allowed: readonly string[],
): string[] => {
  const permitted = new Set(allowed)

  return Object.keys(data ?? {}).filter((field) => {
    if (PAYLOAD_MANAGED.has(field) || permitted.has(field)) {
      return false
    }

    return !isSameValue(data?.[field], original[field])
  })
}

/* -------------------------------------------------------------------------- */
/* Tips                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Refuse any edit to a published tip outside the whitelist.
 *
 * Registered as `beforeValidate` and FIRST, so a frozen field is reported as
 * immutability rather than as whichever content rule the new value happened to
 * break — the same ordering lesson as the invoices in the billing model.
 */
export const lockPublishedTip: CollectionBeforeValidateHook = ({
  data,
  operation,
  originalDoc,
}) => {
  if (operation !== 'update' || !originalDoc) {
    return data
  }

  const previousStatus = originalDoc.status as TipStatus

  if (!isFrozenStatus(previousStatus)) {
    return data
  }

  const offending = offendingFields(
    data as Record<string, unknown> | undefined,
    originalDoc as Record<string, unknown>,
    MUTABLE_TIP_FIELDS_AFTER_PUBLICATION,
  )

  if (offending.length > 0) {
    throw new APIError(
      `Tip je po publikaci neměnný. Pokus o změnu: ${offending.join(', ')}. ` +
        `Po publikaci lze změnit jen: ${MUTABLE_TIP_FIELDS_AFTER_PUBLICATION.join(', ')}. ` +
        'Oprava se řeší publikací nového tipu, nikoli úpravou starého.',
      403,
    )
  }

  // `settledAt` is written once, in the same update that gives the tip its
  // final status. Afterwards it is part of the record like everything else.
  const incoming = data as
    { status?: TipStatus; settledAt?: unknown } | undefined
  const nextStatus = incoming?.status ?? previousStatus
  const closing =
    previousStatus === 'PUBLISHED' &&
    (nextStatus === 'SETTLED' || nextStatus === 'VOIDED')

  if (
    incoming &&
    'settledAt' in incoming &&
    !closing &&
    !isSameValue(incoming.settledAt, originalDoc.settledAt)
  ) {
    throw new APIError(
      'Čas vyhodnocení tipu (settledAt) se zapisuje jen spolu s konečným stavem ' +
        'a poté se už nemění.',
      403,
    )
  }

  return data
}

/**
 * A tip is created as a DRAFT and published by a separate update.
 *
 * Publication is the moment the database locks the tip's selections and the
 * events, competitions and sport they refer to. A tip inserted directly in a
 * published state would skip that moment, so it is refused here and, as the
 * guarantee, by the database.
 */
export const requireDraftOnCreate: CollectionBeforeValidateHook = ({
  data,
  operation,
}) => {
  const status = (data as { status?: TipStatus } | undefined)?.status

  if (operation === 'create' && status !== undefined && status !== 'DRAFT') {
    throw new APIError(
      'Tip se zakládá jako koncept (DRAFT) a publikuje se samostatnou změnou stavu, ' +
        'až má všechny sázky.',
      400,
    )
  }

  return data
}

/** Publishing a tip with no selection would publish a claim with no content. */
export const requireSelectionToPublish: CollectionBeforeValidateHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  const becomingPublished =
    operation === 'update' &&
    originalDoc?.status === 'DRAFT' &&
    (data as { status?: TipStatus } | undefined)?.status === 'PUBLISHED'

  if (!becomingPublished || originalDoc?.id === undefined) {
    return data
  }

  const { totalDocs } = await req.payload.count({
    collection: 'tip-selections',
    where: { tip: { equals: originalDoc.id } },
    overrideAccess: true,
    req,
  })

  if (totalDocs === 0) {
    throw new APIError('Tip bez jediné sázky nelze publikovat.', 400)
  }

  return data
}

/** Refuse an illegal status move, including re-settling a settled tip. */
export const enforceTipStatusTransition: CollectionBeforeValidateHook = ({
  data,
  operation,
  originalDoc,
}) => {
  if (operation !== 'update' || !originalDoc) {
    return data
  }

  const from = originalDoc.status as TipStatus
  const to = (data as { status?: TipStatus } | undefined)?.status

  if (to === undefined || to === from) {
    return data
  }

  if (!isLegalTipTransition(from, to)) {
    throw new APIError(
      `Nedovolený přechod stavu tipu: ${from} → ${to}. ` +
        'SETTLED a VOIDED jsou konečné — vyhodnocený tip nelze vyhodnotit znovu.',
      403,
    )
  }

  // A void or a cancellation is a recorded act with a reason, never a
  // status edit.
  if (to === 'VOIDED') {
    throw new APIError(
      'Tip se neukončuje změnou stavu. VOIDED se zapisuje jako nový záznam ' +
        'v kolekci Záznamy o tipech s typem VOIDED, důvodem a poznámkou; databáze ' +
        'podmínky ověří a stav změní ve stejné transakci.',
      403,
    )
  }

  if (to === 'CANCELLED') {
    throw new APIError(
      'Tip se neukončuje změnou stavu. Zrušení se podává jako žádost (záznam typu ' +
        'CANCELLATION_REQUESTED); rozhodne o ní a stav změní nezávislý pozorovatel databáze.',
      403,
    )
  }

  return data
}

/* -------------------------------------------------------------------------- */
/* Attribution                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The display identity of an administrator in the audit trail.
 *
 * Their name, unless it is empty or looks like an email address, in which
 * case `Administrátor #<id>`. Never the email itself: the audit trail can be
 * shown, and a private address must not become a public label. The database
 * derives the same value (`sc023_administrator_display`) and is the one that
 * stores it; this copy exists so a document returned by Payload agrees.
 */
export const administratorDisplay = (id: number, name: unknown): string =>
  typeof name === 'string' && name.trim() !== '' && !name.includes('@')
    ? name.trim()
    : `Administrátor #${id}`

/**
 * The administrator a write is attributed to: the verified, signed-in user of
 * the `users` collection on this request, and nothing else. A value the
 * caller sends as `actor` or `author` is never consulted.
 */
export const sessionAdministrator = (
  req: Parameters<CollectionBeforeValidateHook>[0]['req'],
): { id: number; display: string } | null => {
  const user = req.user

  if (!user || user.collection !== USERS_SLUG) {
    return null
  }

  const id = Number(user.id)

  if (!Number.isInteger(id) || id <= 0) {
    return null
  }

  return {
    id,
    display: administratorDisplay(id, (user as { name?: unknown }).name),
  }
}

/**
 * Prepare an audit event that is itself a status change (`VOIDED`).
 *
 * The database checks the tip and the reason and applies the change; this
 * hook only refuses the obvious mistakes in Czech before they reach it.
 * Ordinary audit events pass through untouched.
 */
export const prepareClosureEvent: CollectionBeforeValidateHook = async ({
  data,
  operation,
  req,
}) => {
  const incoming = { ...(data ?? {}) } as Record<string, unknown>

  if (
    operation !== 'create' ||
    !CLOSURE_AUDIT_EVENT_TYPES.includes(incoming.type as TipAuditEventType)
  ) {
    return data
  }

  if (incoming.type === 'CANCELLED') {
    throw new APIError(
      'Zrušení se nezapisuje přímo. Podejte žádost o zrušení (CANCELLATION_REQUESTED); ' +
        'rozhodne o ní nezávislý pozorovatel databáze.',
      403,
      // Carries data so a production build shows the message, not a generic one.
      { rule: 'cancelled_written_directly' },
      true,
    )
  }

  const allowed: readonly string[] =
    incoming.type === 'CANCELLATION_REQUESTED' ? CANCEL_REASONS : VOID_REASONS

  if (!allowed.includes(incoming.reason as VoidReason)) {
    throw new APIError(
      `Ukončení tipu (${String(incoming.type)}) potřebuje důvod z tohoto výčtu: ` +
        `${allowed.join(', ')}.`,
      400,
      // Carries data so a production build shows the message, not a generic one.
      { rule: 'closure_reason' },
      true,
    )
  }

  if (typeof incoming.note !== 'string' || incoming.note.trim().length < 10) {
    throw new APIError(
      'Zrušení tipu potřebuje poznámku o alespoň 10 znacích. Zobrazí se veřejně.',
      400,
      // Carries data so a production build shows the message, not a generic one.
      { rule: 'closure_note' },
      true,
    )
  }

  // Only a signed-in administrator closes a tip. Whatever the caller sent as
  // the author is ignored, never used as a fallback.
  const admin = sessionAdministrator(req)

  if (!admin) {
    throw new APIError(
      'Zrušení tipu může zapsat jen přihlášený správce. Autor se bere z přihlášení, ' +
        'nikoli z odeslaných dat.',
      403,
      // Carries data so a production build shows the message, not a generic one.
      { rule: 'closure_needs_session' },
      true,
    )
  }

  // One request per tip, ever; the database enforces it with a unique index.
  if (incoming.type === 'CANCELLATION_REQUESTED') {
    const tipId = Number(
      typeof incoming.tip === 'object' && incoming.tip !== null
        ? (incoming.tip as { id?: unknown }).id
        : incoming.tip,
    )

    if (Number.isInteger(tipId) && (await findRequest({ payload: req.payload, req, tipId }))) {
      throw new APIError(
        'Tip už žádost o zrušení má. Každý tip přijme jedinou žádost, ' +
          'a to ani po jejím zamítnutí se nepodává znovu.',
        409,
        // Carries data so a production build shows the message, not a generic one.
        { rule: 'one_cancellation_request' },
        true,
      )
    }
  }

  return {
    ...incoming,
    author: admin.id,
    actor: admin.display,
    occurredAt: incoming.occurredAt ?? new Date().toISOString(),
  }
}

/**
 * Attribute a change of an event to the signed-in administrator, never to a
 * value the caller sent. The database copies it into the event history with
 * every change of the start or the status. Without a session it is empty and
 * the history records the writing database role.
 */
export const attributeEventChange: CollectionBeforeValidateHook = ({
  data,
  operation,
  req,
}) => {
  if (operation !== 'create' && operation !== 'update') {
    return data
  }

  return {
    ...(data ?? {}),
    changedBy: sessionAdministrator(req)?.id ?? null,
  }
}

/**
 * Attribute an ordinary audit event written through Payload: to the signed-in
 * administrator when there is one, otherwise to nobody, in which case the
 * database records the writing database role as the actor.
 */
export const attributeAuditEvent: CollectionBeforeValidateHook = ({
  data,
  operation,
  req,
}) => {
  if (operation !== 'create') {
    return data
  }

  const incoming = { ...(data ?? {}) } as Record<string, unknown>

  if (CLOSURE_AUDIT_EVENT_TYPES.includes(incoming.type as TipAuditEventType)) {
    return data
  }

  const admin = sessionAdministrator(req)

  return {
    ...incoming,
    author: admin?.id ?? null,
    // Replaced by the database with the writing role when there is no author.
    actor: admin?.display ?? 'system',
  }
}

/**
 * Leave the publication time to the database.
 *
 * The publication time is what the whole record is defended with: "we said
 * this before the event" is only a claim if the clock is ours. Not the
 * application server's clock either: the database stamps `published_at` with
 * its own clock, read after it has locked the tip and its events, and refuses
 * a value sent by the caller. So any incoming value is cleared here, and an
 * empty `publicAt` is left for the database to default to 24 hours after
 * that moment.
 */
export const stampPublication: CollectionBeforeChangeHook = ({
  data,
  operation,
  originalDoc,
}) => {
  const becomingPublished =
    (data as { status?: TipStatus } | undefined)?.status === 'PUBLISHED' &&
    (operation === 'create' || originalDoc?.status === 'DRAFT')

  if (!becomingPublished) {
    return data
  }

  return { ...data, publishedAt: null }
}

/**
 * Refuse, readably, a publication the database will refuse anyway: one whose
 * earliest event has started or is no longer scheduled, or whose legs are
 * already decided.
 */
export const requireOpenClaimToPublish: CollectionBeforeValidateHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  const becomingPublished =
    operation === 'update' &&
    originalDoc?.status === 'DRAFT' &&
    (data as { status?: TipStatus } | undefined)?.status === 'PUBLISHED'

  if (!becomingPublished || originalDoc?.id === undefined) {
    return data
  }

  const legs = await req.payload.find({
    collection: 'tip-selections',
    where: { tip: { equals: originalDoc.id } },
    depth: 1,
    limit: 0,
    pagination: false,
    overrideAccess: true,
    req,
  })

  const now = Date.now()

  for (const leg of legs.docs) {
    if (leg.outcome !== 'PENDING' || leg.settledAt) {
      throw new APIError(
        'Tip s již rozhodnutou sázkou nelze publikovat. Tvrzení musí vzniknout před výsledkem.',
        400,
      )
    }

    const event = leg.sportingEvent

    if (typeof event === 'object' && event !== null) {
      const startsAt = Date.parse(String(event.startsAt))

      if (event.status !== 'SCHEDULED' || !(startsAt > now)) {
        throw new APIError(
          'Tip nelze publikovat: alespoň jedna jeho událost už začala, skončila, ' +
            'byla odložena nebo zrušena.',
          400,
        )
      }
    }
  }

  return data
}

/** A published tip is a permanent record. It cannot be deleted. */
export const blockPublishedTipDeletion: CollectionBeforeDeleteHook = async ({
  id,
  req,
}) => {
  const tip = await req.payload.findByID({
    collection: 'tips',
    id: String(id),
    depth: 0,
    overrideAccess: true,
    req,
  })

  if (tip && isFrozenStatus(tip.status as TipStatus)) {
    throw new APIError(
      'Publikovaný tip nelze smazat. Je součástí veřejné bilance; ' +
        'odstranění prohraného tipu by znehodnotilo celý track record.',
      403,
    )
  }
}

/* -------------------------------------------------------------------------- */
/* Selections                                                                 */
/* -------------------------------------------------------------------------- */

const tipIdOf = (value: unknown): string | null => {
  if (value === null || value === undefined) {
    return null
  }

  if (typeof value === 'object' && 'id' in (value as Record<string, unknown>)) {
    return String((value as { id: unknown }).id)
  }

  return String(value)
}

/** Status of the tip a selection belongs to, or null if it cannot be found. */
const parentTipStatus = async (
  tipId: string | null,
  req: Parameters<CollectionBeforeValidateHook>[0]['req'],
): Promise<TipStatus | null> => {
  if (!tipId) {
    return null
  }

  try {
    const tip = await req.payload.findByID({
      collection: 'tips',
      id: tipId,
      depth: 0,
      overrideAccess: true,
      req,
    })

    return (tip?.status as TipStatus | undefined) ?? null
  } catch {
    return null
  }
}

/** Refuse any edit to a selection of a published tip outside the whitelist. */
export const lockPublishedSelection: CollectionBeforeValidateHook = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'update' || !originalDoc) {
    return data
  }

  const incoming = (data ?? {}) as Record<string, unknown>
  const original = originalDoc as Record<string, unknown>
  const sourceTipId = tipIdOf(original.tip)
  const targetTipId = 'tip' in incoming ? tipIdOf(incoming.tip) : sourceTipId

  const status = await parentTipStatus(sourceTipId, req)

  // Moving a selection changes the shape of BOTH tips involved, so the
  // destination is checked as well as the origin: a leg must not be slipped
  // into a published accumulator any more than it may be taken out of one.
  if (targetTipId !== sourceTipId) {
    const targetStatus = await parentTipStatus(targetTipId, req)

    if (
      (status !== null && isFrozenStatus(status)) ||
      (targetStatus !== null && isFrozenStatus(targetStatus))
    ) {
      throw new APIError(
        'Sázku nelze přesunout z publikovaného tipu ani do něj. ' +
          'Složení publikovaného tipu je uzavřené.',
        403,
      )
    }
  }

  if (status === null || !isFrozenStatus(status)) {
    return data
  }

  const offending = offendingFields(
    incoming,
    original,
    MUTABLE_SELECTION_FIELDS_AFTER_PUBLICATION,
  )

  if (offending.length > 0) {
    throw new APIError(
      `Sázka publikovaného tipu je neměnná. Pokus o změnu: ${offending.join(', ')}. ` +
        `Po publikaci lze změnit jen: ${MUTABLE_SELECTION_FIELDS_AFTER_PUBLICATION.join(', ')}.`,
      403,
    )
  }

  // The result fields move one way, and only while the tip is still open.
  // Anything else rewrites a recorded result, which is a correction.
  const rewritten = MUTABLE_SELECTION_FIELDS_AFTER_PUBLICATION.filter(
    (field) => {
      if (!(field in incoming)) return false

      const before = original[field]
      const after = incoming[field]

      if (isSameValue(after, before)) return false

      const firstWrite =
        field === 'outcome'
          ? before === 'PENDING' && after !== 'PENDING'
          : before === null || before === undefined

      return !(status === 'PUBLISHED' && firstWrite)
    },
  )

  if (rewritten.length > 0) {
    throw new APIError(
      `Zaznamenaný výsledek sázky nelze přepsat (${rewritten.join(', ')}). ` +
        'Oprava se zapisuje jako nový záznam v kolekci Opravy výsledků ' +
        '(tip-corrections) s důvodem; databáze ji provede ve stejné transakci.',
      403,
    )
  }

  const nextOutcome =
    'outcome' in incoming ? incoming.outcome : original.outcome
  const nextSettledAt =
    'settledAt' in incoming ? incoming.settledAt : original.settledAt

  if (
    nextOutcome === 'PENDING' &&
    nextSettledAt !== null &&
    nextSettledAt !== undefined
  ) {
    throw new APIError(
      'Čas vyhodnocení (settledAt) patří jen k rozhodnuté sázce.',
      400,
    )
  }

  return data
}

/** A published tip's set of selections is closed. Nothing may be added. */
export const blockSelectionAddedToPublishedTip: CollectionBeforeValidateHook =
  async ({ data, operation, req }) => {
    if (operation !== 'create') {
      return data
    }

    const status = await parentTipStatus(
      tipIdOf((data as { tip?: unknown } | undefined)?.tip),
      req,
    )

    if (status !== null && isFrozenStatus(status)) {
      throw new APIError(
        'K publikovanému tipu nelze přidat sázku. Počet nohou akumulátoru ' +
          'je součástí publikovaného tvrzení.',
        403,
      )
    }

    return data
  }

/** Nor removed. */
export const blockSelectionRemovedFromPublishedTip: CollectionBeforeDeleteHook =
  async ({ id, req }) => {
    const selection = await req.payload.findByID({
      collection: 'tip-selections',
      id: String(id),
      depth: 0,
      overrideAccess: true,
      req,
    })

    const status = await parentTipStatus(tipIdOf(selection?.tip), req)

    if (status !== null && isFrozenStatus(status)) {
      throw new APIError(
        'Sázku publikovaného tipu nelze smazat. Odstranění prohrané nohy ' +
          'by změnilo výsledek už zveřejněného tipu.',
        403,
      )
    }
  }

/* -------------------------------------------------------------------------- */
/* Events, competitions and sports a published tip depends on                 */
/* -------------------------------------------------------------------------- */

/**
 * A published tip keeps its meaning through the snapshot written onto it and
 * its selections at publication (D-019), so these rows are ordinary editable
 * data again: a renamed league, a corrected typo, a new kick-off time. Two
 * narrow guards remain on a row a published tip depends on, enforced by the
 * database (`record_reference_guard`) and mirrored here for a readable
 * error: it cannot be deleted, and its parent reference cannot be re-pointed
 * (an existing provider id in `externalRefs` cannot be changed or removed;
 * a new one may be added).
 */
type ReferenceSlug = keyof typeof PARENT_REFERENCE_FIELDS

const REFERENCE_LABELS: Readonly<Record<ReferenceSlug, string>> = {
  'sporting-events': 'Událost',
  competitions: 'Soutěž',
  sports: 'Sport',
}

/** Ids of the events a published (non-draft) tip refers to, among `eventIds`. */
const dependedEventCount = async (
  req: Parameters<CollectionBeforeValidateHook>[0]['req'],
  eventIds: readonly (number | string)[],
): Promise<number> => {
  if (eventIds.length === 0) return 0

  const { totalDocs } = await req.payload.count({
    collection: 'tip-selections',
    where: {
      and: [
        { sportingEvent: { in: [...eventIds] } },
        { 'tip.status': { not_equals: 'DRAFT' } },
      ],
    },
    overrideAccess: true,
    req,
  })

  return totalDocs
}

const idsOf = async (
  req: Parameters<CollectionBeforeValidateHook>[0]['req'],
  collection: 'sporting-events' | 'competitions',
  field: 'competition' | 'sport',
  parentIds: readonly (number | string)[],
): Promise<(number | string)[]> => {
  if (parentIds.length === 0) return []

  const found = await req.payload.find({
    collection,
    where: { [field]: { in: [...parentIds] } },
    depth: 0,
    limit: 0,
    pagination: false,
    overrideAccess: true,
    req,
  })

  return found.docs.map((doc) => doc.id)
}

/** Does a published tip depend on this row? */
const isDependedOn = async (
  req: Parameters<CollectionBeforeValidateHook>[0]['req'],
  slug: ReferenceSlug,
  id: number | string,
): Promise<boolean> => {
  if (slug === 'sporting-events') {
    return (await dependedEventCount(req, [id])) > 0
  }

  if (slug === 'competitions') {
    const events = await idsOf(req, 'sporting-events', 'competition', [id])
    return (await dependedEventCount(req, events)) > 0
  }

  const { totalDocs } = await req.payload.count({
    collection: 'tips',
    where: {
      and: [{ sport: { equals: id } }, { status: { not_equals: 'DRAFT' } }],
    },
    overrideAccess: true,
    req,
  })

  if (totalDocs > 0) return true

  const competitions = await idsOf(req, 'competitions', 'sport', [id])
  const events = await idsOf(
    req,
    'sporting-events',
    'competition',
    competitions,
  )
  return (await dependedEventCount(req, events)) > 0
}

/** True when an existing provider id is changed or removed. */
const repointsExternalRefs = (before: unknown, after: unknown): boolean => {
  if (before === null || before === undefined) return false

  if (typeof before !== 'object' || Array.isArray(before)) {
    return !isSameValue(after, before)
  }

  const next = (after ?? {}) as Record<string, unknown>

  return Object.entries(before as Record<string, unknown>).some(
    ([key, value]) => !isSameValue(next[key], value),
  )
}

/** Refuse re-pointing the parent reference of a row a published tip needs. */
export const guardParentReference =
  (slug: ReferenceSlug): CollectionBeforeValidateHook =>
  async ({ data, operation, originalDoc, req }) => {
    if (operation !== 'update' || !originalDoc) {
      return data
    }

    const incoming = (data ?? {}) as Record<string, unknown>
    const original = originalDoc as Record<string, unknown>

    const repointed = PARENT_REFERENCE_FIELDS[slug].filter((field) => {
      if (!(field in incoming)) return false

      return field === 'externalRefs'
        ? repointsExternalRefs(original[field], incoming[field])
        : !isSameValue(incoming[field], original[field])
    })

    if (repointed.length === 0) {
      return data
    }

    if (await isDependedOn(req, slug, original.id as number)) {
      throw new APIError(
        `${REFERENCE_LABELS[slug]} je součástí publikovaného tipu a její nadřazenou vazbu nelze ` +
          `přesměrovat (${repointed.join(', ')}). Názvy a čas lze upravit; publikovaný ` +
          'záznam si drží svůj snímek.',
        403,
      )
    }

    return data
  }

/** A row a published tip depends on cannot be deleted. */
export const blockDependedReferenceDeletion =
  (slug: ReferenceSlug): CollectionBeforeDeleteHook =>
  async ({ id, req }) => {
    if (await isDependedOn(req, slug, id)) {
      throw new APIError(
        `${REFERENCE_LABELS[slug]} je součástí publikovaného tipu a nelze ji smazat.`,
        403,
      )
    }
  }

/**
 * Snapshot fields, written by the database at publication and frozen with the
 * tip. Read-only in the panel; the hooks and triggers refuse any change once
 * the tip is published.
 */
const snapshotNote =
  'Captured by the database at publication and frozen with the tip. ' +
  'If "reconstructed" is set, the value was copied from live data when this ' +
  'snapshot was introduced and is not a verified value at publication.'

export const snapshotStateFields: Field[] = [
  {
    name: 'snapshotTakenAt',
    type: 'date',
    admin: { readOnly: true, position: 'sidebar', description: snapshotNote },
  },
  {
    name: 'snapshotReconstructed',
    type: 'checkbox',
    defaultValue: false,
    admin: { readOnly: true, position: 'sidebar', description: snapshotNote },
  },
]

/* -------------------------------------------------------------------------- */
/* Cancellation requests (D-025)                                              */
/* -------------------------------------------------------------------------- */

type CancellationRequestArgs = {
  payload: Parameters<CollectionBeforeValidateHook>[0]['req']['payload']
  req: Parameters<CollectionBeforeValidateHook>[0]['req']
  tipId: number
  reason: string
  note: string
}

const findRequest = async ({
  payload,
  req,
  tipId,
}: Pick<CancellationRequestArgs, 'payload' | 'req' | 'tipId'>) => {
  const found = await payload.find({
    collection: 'tip-audit-events',
    where: {
      and: [{ tip: { equals: tipId } }, { type: { equals: 'CANCELLATION_REQUESTED' } }],
    },
    limit: 1,
    pagination: false,
    overrideAccess: true,
    depth: 0,
    req,
  })
  return found.docs[0] ?? null
}

/**
 * Ask for a tip to be cancelled. One request per tip, ever: a repeated call
 * returns the request that exists and creates nothing. The observer decides
 * it; the tip stays PUBLISHED until then. The author comes from `req`.
 */
export const requestCancellation = async (args: CancellationRequestArgs) => {
  const existing = await findRequest(args)

  if (existing) {
    return { request: existing, created: false as const }
  }

  try {
    const request = await args.payload.create({
      collection: 'tip-audit-events',
      data: {
        tip: args.tipId,
        type: 'CANCELLATION_REQUESTED',
        reason: args.reason as never,
        note: args.note,
        actor: 'system',
        occurredAt: new Date().toISOString(),
      },
      overrideAccess: true,
      depth: 0,
      req: args.req,
    })
    return { request, created: true as const }
  } catch (error) {
    // A concurrent first request won the unique index: return that one.
    const raced = await findRequest(args)
    if (raced) return { request: raced, created: false as const }
    throw error
  }
}

/**
 * `POST /api/tip-audit-events/cancellation-requests` with `{ tip, reason,
 * note }`: the application path for a cancellation request. Only a signed-in
 * administrator; the author is the session's. A repeated call returns the
 * existing request with status 200 and creates nothing.
 */
export const cancellationRequestEndpoint: PayloadHandler = async (req) => {
  if (!sessionAdministrator(req)) {
    return Response.json(
      { errors: [{ message: 'Žádost o zrušení může podat jen přihlášený správce.' }] },
      { status: 403 },
    )
  }

  await addDataAndFileToRequest(req)
  const data = (req.data ?? {}) as Record<string, unknown>
  const tipId = Number(data.tip)

  if (!Number.isInteger(tipId) || tipId <= 0) {
    return Response.json(
      { errors: [{ message: 'Chybí tip, kterého se žádost týká.' }] },
      { status: 400 },
    )
  }

  try {
    const { request, created } = await requestCancellation({
      payload: req.payload,
      req,
      tipId,
      reason: typeof data.reason === 'string' ? data.reason : '',
      note: typeof data.note === 'string' ? data.note : '',
    })
    return Response.json({ doc: request, created }, { status: created ? 201 : 200 })
  } catch (error) {
    if (error instanceof APIError) {
      return Response.json({ errors: [{ message: error.message }] }, { status: error.status })
    }
    throw error
  }
}
