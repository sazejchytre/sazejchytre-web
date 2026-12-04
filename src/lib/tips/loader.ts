/**
 * Reading tips out of the database for the public site.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THIS MODULE IS THE ONE `visibility.ts` HAS BEEN WAITING FOR
 *
 * `publicTrackRecord` has a note saying "`loadAllSettledTips` in the loader
 * module is the intended source and applies no filter of its own". Until now
 * that module did not exist, so the pure logic step 3b shipped had nothing
 * feeding it. This is it.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE QUERY IS UNFILTERED, AND THAT IS THE WHOLE POINT
 *
 * `loadAllSettledTips` takes NO filter argument. Not "takes an optional
 * one" — takes none. A published track record whose query could be narrowed
 * is a track record that proves nothing, because the narrowing is invisible
 * in the output.
 *
 * Filtering for display happens AFTER the figures are computed, in the page,
 * over the rows this returns. So the headline numbers are always the whole
 * sample, and a filter changes which rows are listed rather than what the
 * record says. `consideredTips` and `countedTipIds` come back with the record
 * so the arithmetic can be reconciled row by row.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY IT PAGES RATHER THAN TRUSTING `limit: 0`
 *
 * Payload's `limit: 0` means "no limit", which is correct until the table is
 * large enough that one query is a bad idea. Paging in blocks keeps the
 * memory and the statement time bounded, and — more importantly — makes a
 * truncated read impossible to miss: a page that came back short ends the
 * loop, and a page that came back full is followed by another request.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * IT READS THE SNAPSHOT, NOT THE LIVE ROWS (D-019)
 *
 * The fixture names, the kick-off, the competition and the sport come from
 * the snapshot the database wrote onto the tip and its selections at
 * publication, never from the live event, competition or sport, which stay
 * editable. A snapshot reconstructed when snapshots were introduced is not a
 * verified value at publication, so it is left out (empty name, no start,
 * `snapshotReconstructed: true`) rather than passed off as one.
 *
 * Corrections and closures are disclosed on the record they belong to
 * (D-022 rule 4): every `tip-corrections` row and the closing audit event.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ONLY A COMMITTED VALID VERDICT MAKES A TIP (D-025)
 *
 * Every function here that returns tip content returns it ONLY for tips
 * whose publication has a committed `VALID` verdict from the independent
 * observer. A tip without an observation yet returns nothing; a tip with any
 * other verdict (LATE, OBSERVER_GAP, PRE_VERIFICATION) is never a tip and
 * appears only through `loadRecordAudit`, which carries no analysis body
 * and no premium-only field, and the claim only after the deadline. A
 * CANCELLED tip counts as cancelled only with an applied cancellation.
 *
 * The public time of a tip is `observedAt` ("uloženo nejpozději"), the time
 * the observer proved it committed. The free delay counts from
 * `freeDelayBase` = observed_at + B, and `publicAt` is moved later by the
 * same amount, never earlier. No availability time is claimed.
 *
 * While a database recovery is in progress (`writes_frozen`, logged in
 * `restoration_log`), every function raises `RecordMaintenanceError`
 * instead of serving a partial or unreconciled record.
 *
 * The gate is read with SQL from `record_observations` and
 * `cancellation_applications`, which the runtime role may read and never
 * write. Verdicts are written once, so a verdict read here cannot be undone
 * by the time the content is read.
 */
import type { Payload, PayloadRequest } from 'payload'

import type { FeatureKey } from '../billing/constants.ts'
import {
  OBSERVER_RUN_BOUND_SECONDS,
  POSTPONEMENT_NOTICE_SECONDS,
  type SelectionOutcome,
  type TipStatus,
} from './constants.ts'
import type {
  PublicationVerdict,
  SelectionResult,
  TrackRecordTip,
} from './settlement.ts'
import type { VisibilityTip } from './visibility.ts'

/** How many tips to fetch per round trip. */
const PAGE_SIZE = 200

/** A guard against an unbounded loop if a page never comes back short. */
const MAX_PAGES = 100

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A tip as the public pages need it.
 *
 * Deliberately a superset of `TrackRecordTip` and `VisibilityTip`, so one
 * read serves the arithmetic, the visibility decision and the table. The
 * alternative — three queries returning three shapes — is three chances for
 * them to disagree about which tips exist.
 */
/**
 * `selections` is OMITTED from `TrackRecordTip` before the intersection and
 * redeclared below. Intersecting two array properties
 * (`readonly SelectionResult[]` and `readonly PublicSelection[]`) narrows
 * element access to the first of them, so `tip.selections[0].eventName` stops
 * existing — a confusing error a long way from its cause.
 */
export type PublicTip = Omit<TrackRecordTip, 'selections'> &
  VisibilityTip & {
    slug: string
    title: string
    sportName: string
    settledAt: Date | string | null
    /** Only ever rendered when `tipDisclosure` says so. */
    rationale: unknown
    selections: readonly PublicSelection[]
    /** The sport snapshot was reconstructed, not recorded at publication. */
    snapshotReconstructed: boolean
    /** Every recorded correction of a result of this tip, oldest first. */
    corrections: readonly PublicCorrection[]
    /** How the tip was closed when that was a recorded act (a void). */
    closure: PublicClosure | null
    /** Only VALID tips are tips. */
    verdict: 'VALID'
    /** "uloženo nejpozději": when the observer proved the tip committed. */
    observedAt: string
    /** observed_at + B: the base the free delay counts from. */
    freeDelayBase: string
    /** Every recorded change of the tip's events, oldest first. */
    eventHistory: readonly PublicEventChange[]
    /** The tip's single cancellation request and its decision, if any. */
    cancellationRequest: PublicCancellationRequest | null
  }

export type PublicSelection = SelectionResult & {
  id: number | string
  market: string
  selection: string
  line: string | null
  /** From the publication snapshot; empty when it was reconstructed. */
  eventName: string
  eventStartsAt: Date | string | null
  minimumOddsThousandths: number | null
  snapshotReconstructed: boolean
}

/**
 * A correction, as the public record discloses it. No author: the record says
 * that and when a result was corrected and why, not who in the team did it.
 * Closing prices are disclosed only once the tip is closed, like the price.
 */
export type PublicCorrection = {
  selectionId: number | string
  recordedAt: Date | string | null
  previousOutcome: SelectionOutcome
  newOutcome: SelectionOutcome
  previousClosingOdds: number | null
  newClosingOdds: number | null
  reason: string
}

export type PublicClosure = {
  kind: 'VOIDED' | 'CANCELLED'
  reason: string | null
  note: string | null
  recordedAt: Date | string | null
}

/** One row of an event's append-only history, as it is disclosed. */
export type PublicEventChange = {
  eventId: number
  changeKind: string
  oldStartsAt: string | null
  newStartsAt: string | null
  oldStatus: string | null
  newStatus: string | null
  reason: string | null
  recordedAt: string
}

export type PublicCancellationRequest = {
  reason: string | null
  note: string | null
  recordedAt: string | null
  /** PENDING until the observer has decided it. */
  decision: 'PENDING' | 'ACCEPTED' | 'REJECTED'
  observedAt: string | null
}

/**
 * A record that is NOT a tip: published, observed, and not VALID. Shown only
 * as an audit entry. No title, slug, analysis body, stake or premium-only
 * field, ever; the claim (selection and odds) only once the deadline passed.
 */
export type PublicRecordAudit = {
  id: number
  status: TipStatus
  sportCode: string
  verdict: Exclude<PublicationVerdict, 'VALID'>
  finding: 'PROVEN_AFTER_DEADLINE' | 'NOT_DETERMINED' | null
  observedAt: string
  notBefore: string | null
  deadlineAt: string | null
  /** Display identities of the attributed acts on the record, never an email. */
  auditEvents: readonly { type: string; actor: string; recordedAt: string | null }[]
  events: readonly {
    eventName: string
    startsAt: string | null
    history: readonly PublicEventChange[]
  }[]
  /** Null until the deadline has passed. */
  claim: readonly {
    market: string
    selection: string
    line: string | null
    oddsThousandths: number
  }[] | null
}

/** The separate counts published next to the figures (D-025 section 7). */
export type RecordCounts = {
  /** Published, not observed yet: nothing of it is shown. */
  unobserved: number
  /** VALID and not yet closed. */
  pending: number
  /** VALID with an applied cancellation. */
  cancelled: number
  late: number
  observerGap: number
  preVerification: number
}

/** Raised by every projection while a database recovery is in progress. */
export class RecordMaintenanceError extends Error {
  constructor() {
    super(
      'The record is frozen for a database recovery; nothing is served until it is reconciled.',
    )
    this.name = 'RecordMaintenanceError'
  }
}

/* -------------------------------------------------------------------------- */
/* Row mapping                                                                */
/* -------------------------------------------------------------------------- */

type Related = { id: number | string } & Record<string, unknown>

/**
 * A fixture's display name: `Pardubice – Sparta`, from the snapshot.
 *
 * `sporting-events` has NO `name` field — it has `homeName` and `awayName`,
 * because a fixture is two sides and storing a joined string would mean
 * reformatting it to sort or filter by either one. So the name is composed
 * here.
 *
 * This was `relatedName(event)` reading a `.name` that does not exist, which
 * returned an empty string: the history table rendered fourteen links with no
 * text in them. Lighthouse caught it as `link-name` — a type check could not,
 * because `relatedName` is correctly typed and the field it reads is simply
 * absent at runtime.
 *
 * An en dash with spaces, which is the Czech convention for a fixture, not a
 * hyphen and not an em dash.
 */
const eventDisplayName = (row: Record<string, unknown>): string => {
  const home =
    typeof row.snapshotHomeName === 'string' ? row.snapshotHomeName : ''
  const away =
    typeof row.snapshotAwayName === 'string' ? row.snapshotAwayName : ''

  if (home !== '' && away !== '') {
    return `${home} – ${away}`
  }

  // One side is better than none, and an empty string is better than a
  // dangling dash.
  return home || away
}

/**
 * One selection row into the shape settlement expects.
 *
 * `outcome` and `oddsAtPublication` are what the arithmetic needs;
 * `closingOdds` is optional and drives the closing-line figure only when
 * every leg has one.
 */
const toSelection = (row: Record<string, unknown>): PublicSelection => {
  // A reconstructed snapshot is today's value under yesterday's label, so
  // it is left out rather than presented as the value at publication.
  const reconstructed = row.snapshotReconstructed === true

  return {
    id: row.id as number,
    outcome: row.outcome as SelectionOutcome,
    // The field names match `SelectionResult` in settlement.ts exactly, so a
    // loaded row can be handed to the arithmetic without a second mapping
    // step that could rename something wrongly.
    oddsAtPublication: Number(row.oddsAtPublication ?? 0),
    closingOdds:
      row.closingOdds === null || row.closingOdds === undefined
        ? null
        : Number(row.closingOdds),
    market: typeof row.market === 'string' ? row.market : '',
    selection: typeof row.selection === 'string' ? row.selection : '',
    line: typeof row.line === 'string' && row.line !== '' ? row.line : null,
    eventName: reconstructed ? '' : eventDisplayName(row),
    eventStartsAt: reconstructed
      ? null
      : ((row.snapshotStartsAt as string | null | undefined) ?? null),
    minimumOddsThousandths:
      row.minimumOdds === null || row.minimumOdds === undefined
        ? null
        : Number(row.minimumOdds),
    snapshotReconstructed: reconstructed,
  }
}

const iso = (value: unknown): string | null =>
  value === null || value === undefined
    ? null
    : value instanceof Date
      ? value.toISOString()
      : new Date(String(value)).toISOString()

/** publicAt moved later by however much observed_at + B trails publishedAt. */
const delayedPublicAt = (
  row: Record<string, unknown>,
  freeDelayBase: string,
): string | null => {
  const publicAt = iso(row.publicAt)
  const publishedAt = iso(row.publishedAt)
  if (publicAt === null) return null
  if (publishedAt === null) return publicAt
  const lag = Date.parse(freeDelayBase) - Date.parse(publishedAt)
  return lag > 0 ? new Date(Date.parse(publicAt) + lag).toISOString() : publicAt
}

const toPublicTip = (
  row: Record<string, unknown>,
  selections: readonly PublicSelection[],
  disclosure: Disclosure,
  observation: Observation,
): PublicTip => ({
  id: row.id as number,
  slug: typeof row.slug === 'string' ? row.slug : '',
  title: typeof row.title === 'string' ? row.title : '',
  // The code is the sport's stable identifier and is kept even for a
  // reconstructed snapshot; its display name is not.
  sportCode:
    typeof row.snapshotSportCode === 'string' ? row.snapshotSportCode : '',
  sportName:
    row.snapshotReconstructed === true ||
    typeof row.snapshotSportName !== 'string'
      ? ''
      : row.snapshotSportName,
  status: row.status as TipStatus,
  publishedAt: (row.publishedAt as string | null) ?? null,
  publicAt: delayedPublicAt(row, observation.freeDelayBase),
  requiredFeatureKey: row.requiredFeatureKey as FeatureKey,
  stakeUnits: Number(row.stakeUnits ?? 0),
  settledAt: (row.settledAt as string | null) ?? null,
  rationale: row.rationale ?? null,
  selections,
  snapshotReconstructed: row.snapshotReconstructed === true,
  corrections: (disclosure.corrections.get(row.id as number) ?? []).map(
    (correction) =>
      row.status === 'SETTLED' || row.status === 'VOIDED'
        ? correction
        : { ...correction, previousClosingOdds: null, newClosingOdds: null },
  ),
  closure: disclosure.closures.get(row.id as number) ?? null,
  verdict: 'VALID',
  observedAt: observation.observedAt,
  freeDelayBase: observation.freeDelayBase,
  eventHistory: disclosure.eventHistory.get(Number(row.id)) ?? [],
  cancellationRequest: disclosure.requests.get(Number(row.id)) ?? null,
})

/* -------------------------------------------------------------------------- */
/* Loading                                                                    */
/* -------------------------------------------------------------------------- */

type LoadArgs = {
  payload: Payload
  req?: PayloadRequest
}

type Disclosure = {
  corrections: Map<number | string, PublicCorrection[]>
  closures: Map<number | string, PublicClosure>
  eventHistory: Map<number, PublicEventChange[]>
  requests: Map<number, PublicCancellationRequest>
}

/** A committed VALID publication observation. */
type Observation = { observedAt: string; freeDelayBase: string }

type Rows = { rows: Record<string, unknown>[] }

/** Raw, parameterised SQL through the adapter's own pool. Read-only use. */
const query = (payload: Payload, text: string, params: unknown[] = []) =>
  (
    payload.db as unknown as {
      pool: { query: (text: string, params: unknown[]) => Promise<Rows> }
    }
  ).pool.query(text, params)

const idOf = (value: unknown): number | string =>
  typeof value === 'object' && value !== null
    ? (value as Related).id
    : (value as number | string)

/**
 * Refuse to serve while a recovery is in progress. The settings row is not
 * readable by the runtime; its every change is logged in `restoration_log`,
 * which is.
 */
const assertRecordServable = async (payload: Payload): Promise<void> => {
  const { rows } = await query(
    payload,
    `SELECT entry_kind FROM "restoration_log"
      WHERE entry_kind IN ('FREEZE_SET', 'FREEZE_CLEARED')
      ORDER BY id DESC LIMIT 1`,
  )
  if (rows[0]?.entry_kind === 'FREEZE_SET') {
    throw new RecordMaintenanceError()
  }
}

/**
 * The gate, in SQL: a committed VALID publication observation, and for a
 * CANCELLED tip an applied cancellation. `t` is the tip, `o` its observation.
 */
const VALID_TIP = `
  o.subject_kind = 'PUBLICATION' AND o.tip_id = t.id AND o.verdict = 'VALID'
  AND (t.status::text <> 'CANCELLED'
       OR EXISTS (SELECT 1 FROM "cancellation_applications" c WHERE c.tip_id = t.id))`

const observationsFor = async (
  payload: Payload,
  tipIds: readonly number[],
): Promise<Map<number, Observation>> => {
  const found = new Map<number, Observation>()
  if (tipIds.length === 0) return found

  const { rows } = await query(
    payload,
    `SELECT t.id, o.observed_at,
            o.observed_at + make_interval(secs => $2) AS free_delay_base
       FROM "tips" t JOIN "record_observations" o ON ${VALID_TIP}
      WHERE t.id = ANY($1::int[])`,
    [[...tipIds], OBSERVER_RUN_BOUND_SECONDS],
  )
  for (const row of rows) {
    found.set(Number(row.id), {
      observedAt: iso(row.observed_at)!,
      freeDelayBase: iso(row.free_delay_base)!,
    })
  }
  return found
}

const toEventChange = (row: Record<string, unknown>): PublicEventChange => ({
  eventId: Number(row.event_id),
  changeKind: String(row.change_kind),
  oldStartsAt: iso(row.old_starts_at),
  newStartsAt: iso(row.new_starts_at),
  oldStatus: (row.old_status as string | null) ?? null,
  newStatus: (row.new_status as string | null) ?? null,
  reason: (row.reason as string | null) ?? null,
  recordedAt: iso(row.recorded_at)!,
})

/** The history of every event of the given tips, grouped by tip id. */
const eventHistoryFor = async (
  payload: Payload,
  tipIds: readonly number[],
): Promise<Map<number, PublicEventChange[]>> => {
  const grouped = new Map<number, PublicEventChange[]>()
  if (tipIds.length === 0) return grouped

  const { rows } = await query(
    payload,
    `SELECT DISTINCT s.tip_id, h.id, h.event_id, h.change_kind, h.old_starts_at,
            h.new_starts_at, h.old_status, h.new_status, h.reason, h.recorded_at
       FROM "tip_selections" s
       JOIN "event_history" h ON h.event_id = s.sporting_event_id
      WHERE s.tip_id = ANY($1::int[])
      ORDER BY s.tip_id, h.id`,
    [[...tipIds]],
  )
  for (const row of rows) {
    const tipId = Number(row.tip_id)
    const list = grouped.get(tipId) ?? []
    list.push(toEventChange(row))
    grouped.set(tipId, list)
  }
  return grouped
}

/** Corrections, closures, event history and requests of the given tips. */
const loadDisclosureFor = async (
  { payload, req }: LoadArgs,
  tipIds: readonly (number | string)[],
): Promise<Disclosure> => {
  const disclosure: Disclosure = {
    corrections: new Map(),
    closures: new Map(),
    eventHistory: new Map(),
    requests: new Map(),
  }

  if (tipIds.length === 0) return disclosure

  const corrections = await payload.find({
    collection: 'tip-corrections',
    depth: 0,
    limit: 0,
    pagination: false,
    overrideAccess: true,
    ...(req ? { req } : {}),
    sort: 'id',
    where: { tip: { in: [...tipIds] } },
  })

  for (const row of corrections.docs as unknown as Record<string, unknown>[]) {
    const tipId = idOf(row.tip)
    const list = disclosure.corrections.get(tipId) ?? []
    list.push({
      selectionId: idOf(row.selection),
      recordedAt: (row.recordedAt as string | null) ?? null,
      previousOutcome: row.previousOutcome as SelectionOutcome,
      newOutcome: row.newOutcome as SelectionOutcome,
      previousClosingOdds:
        row.previousClosingOdds === null ||
        row.previousClosingOdds === undefined
          ? null
          : Number(row.previousClosingOdds),
      newClosingOdds:
        row.newClosingOdds === null || row.newClosingOdds === undefined
          ? null
          : Number(row.newClosingOdds),
      reason: typeof row.reason === 'string' ? row.reason : '',
    })
    disclosure.corrections.set(tipId, list)
  }

  const closures = await payload.find({
    collection: 'tip-audit-events',
    depth: 0,
    limit: 0,
    pagination: false,
    overrideAccess: true,
    ...(req ? { req } : {}),
    sort: 'id',
    where: {
      and: [
        { tip: { in: [...tipIds] } },
        { type: { in: ['VOIDED', 'CANCELLED'] } },
      ],
    },
  })

  for (const row of closures.docs as unknown as Record<string, unknown>[]) {
    disclosure.closures.set(idOf(row.tip), {
      kind: row.type as PublicClosure['kind'],
      reason: (row.reason as string | null) ?? null,
      note: (row.note as string | null) ?? null,
      recordedAt: (row.recordedAt as string | null) ?? null,
    })
  }

  const numericIds = tipIds.map(Number)
  disclosure.eventHistory = await eventHistoryFor(payload, numericIds)

  // A rejected request is disclosed on the record, like an accepted one.
  const { rows: requests } = await query(
    payload,
    `SELECT a.tip_id, a.reason::text AS reason, a.note, a.recorded_at,
            o.decision, o.observed_at
       FROM "tip_audit_events" a
       LEFT JOIN "record_observations" o
         ON o.subject_kind = 'CANCELLATION_REQUEST' AND o.audit_event_id = a.id
      WHERE a.type::text = 'CANCELLATION_REQUESTED' AND a.tip_id = ANY($1::int[])`,
    [numericIds],
  )
  for (const row of requests) {
    disclosure.requests.set(Number(row.tip_id), {
      reason: (row.reason as string | null) ?? null,
      note: (row.note as string | null) ?? null,
      recordedAt: iso(row.recorded_at),
      decision:
        (row.decision as PublicCancellationRequest['decision'] | null) ??
        'PENDING',
      observedAt: iso(row.observed_at),
    })
  }

  return disclosure
}

/** Every selection belonging to the given tips, grouped by tip id. */
const loadSelectionsFor = async (
  { payload, req }: LoadArgs,
  tipIds: readonly (number | string)[],
): Promise<Map<number | string, PublicSelection[]>> => {
  const grouped = new Map<number | string, PublicSelection[]>()

  if (tipIds.length === 0) return grouped

  // One query for the whole batch rather than one per tip: a 300-tip history
  // would otherwise be 301 round trips, which is the classic way a list page
  // becomes slow without anything looking wrong in the code.
  const found = await payload.find({
    collection: 'tip-selections',
    depth: 0,
    limit: 0,
    pagination: false,
    overrideAccess: true,
    ...(req ? { req } : {}),
    where: { tip: { in: [...tipIds] } },
  })

  for (const row of found.docs as unknown as Record<string, unknown>[]) {
    const tipRef = row.tip
    const tipId =
      typeof tipRef === 'object' && tipRef !== null
        ? (tipRef as Related).id
        : (tipRef as number | string)

    const list = grouped.get(tipId) ?? []
    list.push(toSelection(row))
    grouped.set(tipId, list)
  }

  return grouped
}

/**
 * Tip rows to public tips, keeping only those with a VALID observation. The
 * rows were selected through the gate already; checking again here means a
 * row that reached this point any other way is still dropped.
 */
const toPublicTips = async (
  args: LoadArgs,
  rows: readonly Record<string, unknown>[],
): Promise<PublicTip[]> => {
  const observations = await observationsFor(
    args.payload,
    rows.map((row) => Number(row.id)),
  )
  const valid = rows.filter((row) => observations.has(Number(row.id)))
  const ids = valid.map((row) => row.id as number)
  const selections = await loadSelectionsFor(args, ids)
  const disclosure = await loadDisclosureFor(args, ids)

  return valid.map((row) =>
    toPublicTip(
      row,
      selections.get(row.id as number) ?? [],
      disclosure,
      observations.get(Number(row.id))!,
    ),
  )
}

/** The ids of VALID tips in the given statuses, from SQL. */
const validTipIds = async (
  payload: Payload,
  statuses: readonly TipStatus[],
): Promise<number[]> => {
  const { rows } = await query(
    payload,
    `SELECT t.id FROM "tips" t JOIN "record_observations" o ON ${VALID_TIP}
      WHERE t.status::text = ANY($1::text[])`,
    [[...statuses]],
  )
  return rows.map((row) => Number(row.id))
}

/** Every VALID tip in the given statuses, paged, with no caller-supplied filter. */
const loadAllWithStatus = async (
  args: LoadArgs,
  statuses: readonly TipStatus[],
): Promise<PublicTip[]> => {
  const { payload, req } = args
  await assertRecordServable(payload)

  const ids = await validTipIds(payload, statuses)
  if (ids.length === 0) return []

  const rows: Record<string, unknown>[] = []

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const found = await payload.find({
      collection: 'tips',
      depth: 0,
      limit: PAGE_SIZE,
      page,
      overrideAccess: true,
      ...(req ? { req } : {}),
      // Newest first for display; the arithmetic is order-independent, which
      // `publicTrackRecord`'s own test asserts.
      sort: '-publishedAt',
      where: {
        and: [{ id: { in: ids } }, { status: { in: [...statuses] } }],
      },
    })

    rows.push(...(found.docs as unknown as Record<string, unknown>[]))

    if (found.docs.length < PAGE_SIZE) break

    if (page === MAX_PAGES) {
      // Loud rather than silently short. A truncated track record is a wrong
      // track record, and it would look entirely plausible.
      payload.logger.error(
        {
          scope: 'tips',
          event: 'track_record.truncated',
          statuses,
          pages: MAX_PAGES,
          pageSize: PAGE_SIZE,
        },
        `Stopped paging ${statuses.join('/')} tips at the page guard. The published record ` +
          'would be incomplete — raise MAX_PAGES.',
      )
    }
  }

  return toPublicTips(args, rows)
}

/**
 * EVERY closed VALID tip: SETTLED, VOIDED and CANCELLED (applied). No
 * filter, no limit, no caller-supplied narrowing.
 *
 * The signature takes no filter on purpose — see the module header. If you
 * are reaching for one, filter the returned array instead, and show the
 * sample size next to whatever you computed. `trackRecord` counts the
 * voided tips as returned and the cancelled ones on their own (D-025).
 */
export const loadAllSettledTips = (args: LoadArgs): Promise<PublicTip[]> =>
  loadAllWithStatus(args, ['SETTLED', 'VOIDED', 'CANCELLED'])

/**
 * EVERY VALID cancelled tip with an applied cancellation, for the history.
 * They are already in `loadAllSettledTips`; do not pass both to
 * `trackRecord`.
 */
export const loadCancelledTips = (args: LoadArgs): Promise<PublicTip[]> =>
  loadAllWithStatus(args, ['CANCELLED'])

const PUBLIC_STATUSES: readonly TipStatus[] = [
  'PUBLISHED',
  'SETTLED',
  'VOIDED',
  'CANCELLED',
]

/**
 * The VALID tips whose result is public and which are published, for the
 * archive.
 *
 * Includes VOIDED alongside SETTLED, because a voided tip resolved to "no
 * result" and that is part of the record — hiding it would make it look like
 * a tip that vanished.
 */
export const loadPublicArchive = async (
  args: LoadArgs,
): Promise<PublicTip[]> => {
  const { payload, req } = args
  await assertRecordServable(payload)

  const ids = await validTipIds(payload, PUBLIC_STATUSES)
  if (ids.length === 0) return []

  const found = await payload.find({
    collection: 'tips',
    depth: 0,
    limit: PAGE_SIZE,
    overrideAccess: true,
    ...(req ? { req } : {}),
    sort: '-publishedAt',
    where: {
      and: [{ id: { in: ids } }, { status: { in: [...PUBLIC_STATUSES] } }],
    },
  })

  return toPublicTips(args, found.docs as unknown as Record<string, unknown>[])
}

/** One VALID tip by slug, or null. Used by `/tipy/[slug]`. */
export const loadTipBySlug = async (
  args: LoadArgs,
  slug: string,
): Promise<PublicTip | null> => {
  const { payload, req } = args
  await assertRecordServable(payload)

  const found = await payload.find({
    collection: 'tips',
    depth: 0,
    limit: 1,
    pagination: false,
    overrideAccess: true,
    ...(req ? { req } : {}),
    where: {
      slug: { equals: slug },
      // A DRAFT is not reachable by URL. Not because the slug is secret, but
      // because an unpublished tip has no publication date and the visibility
      // rules have nothing to reason about.
      status: { in: [...PUBLIC_STATUSES] },
    },
  })

  const row = found.docs[0] as unknown as Record<string, unknown> | undefined

  if (!row) return null

  // Not VALID (yet, or ever): not a tip.
  return (await toPublicTips(args, [row]))[0] ?? null
}

/**
 * The most recent VALID tip whose delay has elapsed, for the homepage.
 *
 * "Yesterday's free tip": a real tip, shown late rather than a different kind
 * of tip. The page says so explicitly — a delayed tip presented as a sample
 * would be the dishonest version of this. The delay counts from
 * observed_at + B, never from an earlier time.
 */
export const loadLatestPublicTip = async (
  args: LoadArgs,
  now: Date,
): Promise<PublicTip | null> => {
  const { payload, req } = args
  await assertRecordServable(payload)

  const { rows: latest } = await query(
    payload,
    `SELECT t.id FROM "tips" t JOIN "record_observations" o ON ${VALID_TIP}
      WHERE t.status::text = ANY($1::text[])
        AND t.public_at + GREATEST(interval '0',
              (o.observed_at + make_interval(secs => $3)) - t.published_at) <= $2
      ORDER BY t.published_at DESC, t.id DESC
      LIMIT 1`,
    [[...PUBLIC_STATUSES], now, OBSERVER_RUN_BOUND_SECONDS],
  )
  const id = latest[0]?.id
  if (id === undefined) return null

  const found = await payload.find({
    collection: 'tips',
    depth: 0,
    limit: 1,
    pagination: false,
    overrideAccess: true,
    ...(req ? { req } : {}),
    where: { id: { equals: Number(id) } },
  })

  const row = found.docs[0] as unknown as Record<string, unknown> | undefined

  if (!row) return null

  return (await toPublicTips(args, [row]))[0] ?? null
}

/**
 * The audit entries: every published, observed record whose verdict is not
 * VALID. Metadata only (module header); newest observation first.
 */
export const loadRecordAudit = async ({
  payload,
}: LoadArgs): Promise<PublicRecordAudit[]> => {
  await assertRecordServable(payload)

  const { rows } = await query(
    payload,
    `SELECT t.id, t.status::text AS status, t.snapshot_sport_code,
            o.verdict, o.finding, o.observed_at, o.not_before,
            COALESCE(o.deadline_at, sc023_tip_deadline(t.id, clock_timestamp(), $1)) AS deadline_at,
            clock_timestamp() >= COALESCE(o.deadline_at, sc023_tip_deadline(t.id, clock_timestamp(), $1))
              AS after_deadline
       FROM "tips" t
       JOIN "record_observations" o
         ON o.subject_kind = 'PUBLICATION' AND o.tip_id = t.id AND o.verdict <> 'VALID'
      WHERE t.status::text <> 'DRAFT'
      ORDER BY o.observed_at DESC, t.id DESC`,
    [POSTPONEMENT_NOTICE_SECONDS],
  )
  if (rows.length === 0) return []

  const ids = rows.map((row) => Number(row.id))
  const history = await eventHistoryFor(payload, ids)

  const { rows: legs } = await query(
    payload,
    `SELECT s.tip_id, s.sporting_event_id, s.market, s.selection, s.line,
            s.odds_at_publication, s.snapshot_home_name, s.snapshot_away_name,
            s.snapshot_starts_at, s.snapshot_reconstructed
       FROM "tip_selections" s
      WHERE s.tip_id = ANY($1::int[])
      ORDER BY s.tip_id, s.id`,
    [ids],
  )
  const { rows: acts } = await query(
    payload,
    `SELECT a.tip_id, a.type::text AS type, a.actor, a.recorded_at
       FROM "tip_audit_events" a
      WHERE a.tip_id = ANY($1::int[])
      ORDER BY a.tip_id, a.id`,
    [ids],
  )

  return rows.map((row) => {
    const tipId = Number(row.id)
    const mine = legs.filter((leg) => Number(leg.tip_id) === tipId)
    const changes = history.get(tipId) ?? []
    const reconstructed = (leg: Record<string, unknown>) =>
      leg.snapshot_reconstructed === true

    return {
      id: tipId,
      status: row.status as TipStatus,
      sportCode:
        typeof row.snapshot_sport_code === 'string' ? row.snapshot_sport_code : '',
      verdict: row.verdict as PublicRecordAudit['verdict'],
      finding: (row.finding as PublicRecordAudit['finding']) ?? null,
      observedAt: iso(row.observed_at)!,
      notBefore: iso(row.not_before),
      deadlineAt: iso(row.deadline_at),
      auditEvents: acts
        .filter((act) => Number(act.tip_id) === tipId)
        .map((act) => ({
          type: String(act.type),
          actor: String(act.actor),
          recordedAt: iso(act.recorded_at),
        })),
      events: mine.map((leg) => ({
        eventName: reconstructed(leg)
          ? ''
          : eventDisplayName({
              snapshotHomeName: leg.snapshot_home_name,
              snapshotAwayName: leg.snapshot_away_name,
            }),
        startsAt: reconstructed(leg) ? null : iso(leg.snapshot_starts_at),
        history: changes.filter(
          (change) => change.eventId === Number(leg.sporting_event_id),
        ),
      })),
      claim:
        row.after_deadline === true
          ? mine.map((leg) => ({
              market: String(leg.market ?? ''),
              selection: String(leg.selection ?? ''),
              line:
                typeof leg.line === 'string' && leg.line !== '' ? leg.line : null,
              oddsThousandths: Number(leg.odds_at_publication ?? 0),
            }))
          : null,
    }
  })
}

/** The separate counts of D-025 section 7, from SQL. */
export const loadRecordCounts = async ({
  payload,
}: LoadArgs): Promise<RecordCounts> => {
  await assertRecordServable(payload)

  const { rows } = await query(
    payload,
    `SELECT
       count(*) FILTER (WHERE o.id IS NULL)::int AS unobserved,
       count(*) FILTER (WHERE o.verdict = 'VALID' AND t.status::text = 'PUBLISHED')::int AS pending,
       count(*) FILTER (WHERE o.verdict = 'VALID' AND t.status::text = 'CANCELLED'
                          AND EXISTS (SELECT 1 FROM "cancellation_applications" c
                                       WHERE c.tip_id = t.id))::int AS cancelled,
       count(*) FILTER (WHERE o.verdict = 'LATE')::int AS late,
       count(*) FILTER (WHERE o.verdict = 'OBSERVER_GAP')::int AS observer_gap,
       count(*) FILTER (WHERE o.verdict = 'PRE_VERIFICATION')::int AS pre_verification
       FROM "tips" t
       LEFT JOIN "record_observations" o
         ON o.subject_kind = 'PUBLICATION' AND o.tip_id = t.id
      WHERE t.status::text <> 'DRAFT'`,
  )
  const row = rows[0] ?? {}

  return {
    unobserved: Number(row.unobserved ?? 0),
    pending: Number(row.pending ?? 0),
    cancelled: Number(row.cancelled ?? 0),
    late: Number(row.late ?? 0),
    observerGap: Number(row.observer_gap ?? 0),
    preVerification: Number(row.pre_verification ?? 0),
  }
}

/** Distinct sports that actually have a public tip, for the filter. */
export const loadSportsWithTips = async (
  tips: readonly PublicTip[],
): Promise<readonly { code: string; name: string }[]> => {
  const seen = new Map<string, string>()

  for (const tip of tips) {
    if (tip.sportCode && !seen.has(tip.sportCode)) {
      seen.set(tip.sportCode, tip.sportName || tip.sportCode)
    }
  }

  // Derived from the loaded rows rather than queried separately: a sport with
  // no tips in the filter list is a dead option, and a second query could
  // disagree with the table about which sports exist.
  return [...seen.entries()]
    .map(([code, name]) => ({ code, name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'cs-CZ'))
}
