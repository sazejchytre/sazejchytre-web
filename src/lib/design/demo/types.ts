/**
 * The shape of a demonstration dataset for the design preview. Types only.
 *
 * Every value in a dataset of this type is invented. The `isDemo: true`
 * literal is the flag the handoff requires (section 8): a value of this type
 * cannot be built without saying what it is, and the preview renders the
 * demonstration banner whenever it renders one (`banner.test.ts`).
 *
 * Display strings are kept where the design shows a value exactly as
 * written (dates, team names, tip wording); figures are numbers, formatted
 * at render time by the preview's formatters, so the formatting is tested
 * rather than typed in.
 */

export type DemoOutcome = 'WON' | 'LOST' | 'VOID' | 'PENDING'

export type DemoResultRow = {
  /** Short date as the table shows it, "d. m." with spaces. */
  date: string
  match: string
  tip: string
  odds: number
  outcome: DemoOutcome
  /** Units won or lost; `null` while pending. */
  profit: number | null
}

export type DemoFreeTip = {
  /** Publication time as shown, "d. m. yyyy, hh:mm". */
  when: string
  match: string
  tip: string
  odds: number
  outcome: Exclude<DemoOutcome, 'PENDING'>
  profit: number
  analysis: string
}

export type DemoSummary = {
  tips: number
  wins: number
  losses: number
  voids: number
  decided: number
  hitRatePercent: number
  profitUnits: number
  roiPercent: number
  staked: number
  avgOdds: number
  maxDrawdownUnits: number
  longestLosingStreak: number
}

export type DemoDataset = {
  readonly isDemo: true
  /** A marker string that exists only in a fixture module (build test). */
  readonly fixtureId: string
  /** Last update as shown, "d. m. yyyy" and "hh:mm". */
  readonly asOf: { readonly date: string; readonly time: string }
  /** First tip of the record, "d. m. yyyy". */
  readonly since: string
  readonly summary: DemoSummary
  /** Cumulative units after each tip, starting with the 0 before the first. */
  readonly cumulative: readonly number[]
  /** Newest first. */
  readonly recent: readonly DemoResultRow[]
  readonly freeTip: DemoFreeTip
}
