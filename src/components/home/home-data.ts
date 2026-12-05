/**
 * What the public homepage may show, built from already loaded tips. PURE.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE RULES
 *
 *   - Every figure comes from `publicTrackRecord` and the series functions in
 *     `src/lib/tips`. Nothing is filtered, and nothing is recalculated here
 *     by other rules. A figure the domain does not provide yet is `null` and
 *     the page leaves it out.
 *   - What a visitor may see of one tip is decided by `tipDisclosure` with no
 *     entitlements. A settled tip whose public delay has not elapsed shows
 *     its match and result, and neither the selection nor the odds.
 *   - The output holds ready values only. The tips themselves, with titles,
 *     rationales and stakes, never leave this function, so a component cannot
 *     render what it was not given.
 *   - The tip title is never used: an editor may have written the pick in it.
 */
import type { PublicTip } from '../../lib/tips/loader.ts'
import { cumulativeSeries, maxDrawdown } from '../../lib/tips/series.ts'
import {
  combinedOddsThousandths,
  profitHundredths,
  roundHalfAwayFromZero,
  tipResult,
  type TipResult,
} from '../../lib/tips/settlement.ts'
import { publicTrackRecord, tipDisclosure } from '../../lib/tips/visibility.ts'

/** How many rows "Poslední výsledky" lists, as drawn in the artifact. */
export const RECENT_ROWS = 8

/** Below this many settled tips the page says the sample is small (rule 51). */
export const SMALL_SAMPLE = 30

export type HomeSummary = {
  settled: number
  won: number
  lost: number
  returned: number
  decided: number
  profitHundredths: number
  stakedUnits: number
  roiBasisPoints: number | null
  hitRateBasisPoints: number | null
  averageOddsThousandths: number | null
  drawdownHundredths: number
  /** Only when the domain computes it (SC-023). Never counted here. */
  longestLosingRun: number | null
  /** First publication in the record. */
  since: Date
  /** Last settlement in the record, or null when none is recorded. */
  updatedAt: Date | null
  /** Running total in hundredths, starting with the zero before the first. */
  series: readonly number[]
}

export type HomeResultRow = {
  id: string
  publishedAt: Date | null
  matches: readonly string[]
  /** Null while the public delay is running. */
  pick: { label: string; oddsThousandths: number } | null
  outcome: TipResult
  profitHundredths: number
}

export type HomeFreeTip = {
  slug: string
  publishedAt: Date | null
  /** Published on the previous Prague calendar day. */
  fromYesterday: boolean
  matches: readonly string[]
  picks: readonly string[]
  oddsThousandths: number
  /** `PENDING` until the tip has a public result. */
  outcome: TipResult
  profitHundredths: number | null
}

export type HomeData = {
  summary: HomeSummary | null
  recent: readonly HomeResultRow[]
  freeTip: HomeFreeTip | null
}

const asDate = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null

  const date = value instanceof Date ? value : new Date(value)

  return Number.isNaN(date.getTime()) ? null : date
}

const byTime = (a: Date, b: Date) => a.getTime() - b.getTime()

const dates = (values: readonly (Date | string | null)[]): Date[] =>
  values
    .map(asDate)
    .filter((date): date is Date => date !== null)
    .sort(byTime)

const matchesOf = (tip: PublicTip): string[] => [
  ...new Set(
    tip.selections.map(({ eventName }) => eventName).filter((name) => name),
  ),
]

const pickLabel = (selection: PublicTip['selections'][number]): string =>
  [selection.market, selection.selection, selection.line ?? '']
    .filter((part) => part !== '')
    .join(' ')

/** D-025: decided tips that were won, as basis points. Null with none. */
const hitRate = (won: number, decided: number): number | null =>
  decided === 0
    ? null
    : Number(
        roundHalfAwayFromZero({
          num: BigInt(won) * 10_000n,
          den: BigInt(decided),
        }),
      )

/**
 * The figures SC-023 (PR #35) adds to the record. Read when present, so the
 * homepage follows the domain once that lands and claims nothing before.
 */
type RecordWithSc023 = {
  hitRateBasisPoints?: number | null
  drawdownHundredths?: number
  longestLosingRun?: number
}

const summarise = (
  tips: readonly PublicTip[],
  now: Date,
): HomeSummary | null => {
  const record = publicTrackRecord(tips, now)
  const next: typeof record & RecordWithSc023 = record
  const since = dates(tips.map((tip) => tip.publishedAt))[0]

  if (record.settled === 0 || since === undefined) return null

  const decided = record.won + record.lost
  const points = cumulativeSeries(tips)

  return {
    settled: record.settled,
    won: record.won,
    lost: record.lost,
    returned: record.void,
    decided,
    profitHundredths: record.profitHundredths,
    stakedUnits: record.stakedUnits,
    roiBasisPoints: record.roiBasisPoints,
    hitRateBasisPoints: next.hitRateBasisPoints ?? hitRate(record.won, decided),
    averageOddsThousandths: record.averageOddsThousandths,
    drawdownHundredths:
      next.drawdownHundredths ?? maxDrawdown(points)?.depthHundredths ?? 0,
    longestLosingRun: next.longestLosingRun ?? null,
    since,
    updatedAt: dates(tips.map((tip) => tip.settledAt)).at(-1) ?? null,
    series: [0, ...points.map((point) => point.cumulativeHundredths)],
  }
}

const resultRow = (tip: PublicTip, now: Date): HomeResultRow => {
  const disclosure = tipDisclosure(tip, [], now)

  return {
    id: String(tip.id),
    publishedAt: asDate(tip.publishedAt),
    matches: matchesOf(tip),
    pick:
      disclosure.showSelections && disclosure.showOdds
        ? {
            label: tip.selections.map(pickLabel).join(', '),
            oddsThousandths: combinedOddsThousandths(tip.selections),
          }
        : null,
    outcome: tipResult(tip.selections),
    profitHundredths: profitHundredths(tip.selections, tip.stakeUnits),
  }
}

const pragueDay = (date: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Prague',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)

const isYesterday = (date: Date, now: Date): boolean => {
  const [year, month, day] = pragueDay(now).split('-').map(Number) as [
    number,
    number,
    number,
  ]
  const yesterday = new Date(Date.UTC(year, month - 1, day - 1))

  return pragueDay(date) === yesterday.toISOString().slice(0, 10)
}

const freeTipOf = (tip: PublicTip | null, now: Date): HomeFreeTip | null => {
  if (tip === null || tip.selections.length === 0) return null

  const disclosure = tipDisclosure(tip, [], now)

  // The loader has already applied the delay; this is the rule itself, so a
  // changed query cannot publish a locked tip.
  if (!disclosure.showSelections || !disclosure.showOdds) return null

  const publishedAt = asDate(tip.publishedAt)
  const settled = tip.status === 'SETTLED'

  return {
    slug: tip.slug,
    publishedAt,
    fromYesterday: publishedAt !== null && isYesterday(publishedAt, now),
    matches: matchesOf(tip),
    picks: tip.selections.map(pickLabel),
    oddsThousandths: combinedOddsThousandths(tip.selections),
    // A voided tip is a returned stake (D-025), whatever its legs say.
    outcome:
      tip.status === 'VOIDED'
        ? 'VOID'
        : settled
          ? tipResult(tip.selections)
          : 'PENDING',
    profitHundredths:
      tip.status === 'VOIDED'
        ? 0
        : settled
          ? profitHundredths(tip.selections, tip.stakeUnits)
          : null,
  }
}

export const buildHomeData = ({
  settledTips,
  latestPublicTip,
  now,
}: {
  settledTips: readonly PublicTip[]
  latestPublicTip: PublicTip | null
  now: Date
}): HomeData => ({
  summary: summarise(settledTips, now),
  recent: settledTips
    .filter((tip) => tip.status === 'SETTLED')
    .slice()
    .sort(
      (a, b) =>
        (asDate(b.publishedAt)?.getTime() ?? 0) -
          (asDate(a.publishedAt)?.getTime() ?? 0) ||
        String(b.id).localeCompare(String(a.id), 'en', { numeric: true }),
    )
    .slice(0, RECENT_ROWS)
    .map((tip) => resultRow(tip, now)),
  freeTip: freeTipOf(latestPublicTip, now),
})
