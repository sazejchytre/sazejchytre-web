/**
 * Settlement and track-record mathematics. PURE — no database, no clock.
 *
 * This module decides the published ROI. Everything about it is built around
 * that one fact:
 *
 *  - NO FLOATS, not even intermediately. Decimal odds like 2.1 are not
 *    representable in binary floating point, so a few hundred of them summed
 *    in a different order give a different last digit. A track record that
 *    answers differently depending on how it was computed proves nothing.
 *    Exact arithmetic is done in `BigInt`, which is integer arithmetic, and
 *    only the final rounded result becomes a `number`.
 *
 *  - ONE ROUNDING, AT THE END. Intermediate values are kept as exact
 *    fractions (numerator and denominator), so rounding happens once per
 *    reported figure rather than accumulating at every step.
 *
 *  - ROUND HALF AWAY FROM ZERO, everywhere, via one helper. "Half up" would
 *    be biased: it rounds +0.5 up but −0.5 toward zero, so a long record of
 *    small wins and losses drifts in our favour. Away-from-zero is symmetric,
 *    which is the only defensible choice for a number we publish as evidence.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE ACCUMULATOR MATHS
 *
 * The non-obvious part is how half-outcomes behave in an accumulator. An
 * Asian-handicap quarter line splits the stake in two: half runs with the leg
 * at its full price, half runs with the leg void. The rest of the accumulator
 * applies to BOTH halves identically, which means the split FACTORISES — it
 * does not need the 2^k enumeration of branches it first appears to:
 *
 *     WON        multiplier ×= odds / 1000
 *     VOID       multiplier ×= 1                (the leg is removed)
 *     HALF_WON   multiplier ×= (odds + 1000) / 2000
 *     HALF_LOST  multiplier ×= 1 / 2
 *     LOST       the whole accumulator is lost, whatever the other legs did
 *
 * `HALF_WON` is the average of "leg at full odds" and "leg void", which is
 * exactly what splitting the stake in half produces. `HALF_LOST` is the
 * average of "that half lost" (zero) and "leg void" (one).
 *
 * A VOID leg therefore does NOT void the accumulator — it drops out at 1.000
 * and the remaining legs still decide it. A LOST leg loses the whole thing
 * regardless of the others, because the legs are an AND.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * A TIP THAT IS VOID OVERALL LEAVES THE ROI ENTIRELY
 *
 * The operator's methodology: a void bet is neither a win nor a loss. The
 * stake comes back, nothing was risked, so it is excluded from BOTH sides of
 * the ROI fraction — numerator and denominator.
 *
 * Excluding it from the numerator changes nothing arithmetically, because a
 * void tip's profit is exactly zero by construction. The denominator is where
 * it matters: leaving the stake in would divide the same profit by a larger
 * number and report a return lower than the one actually achieved on the
 * money that was at risk.
 *
 * The distinction to hold on to is BETWEEN A LEG AND A TIP:
 *
 *   - a VOID LEG inside an accumulator changes nothing here. That tip
 *     settled, it had money at risk, and it counts in full;
 *   - only a tip whose OVERALL result is VOID drops out.
 *
 * "Void overall" is what `tipResult` says, which includes a push — an
 * accumulator whose multiplier lands on exactly 1.000. That is the right
 * reading: the stake came back, so nothing was at risk either way.
 *
 * Void tips are NOT hidden. They keep their own count in the record and stay
 * fully visible in the history, marked as void. A record that quietly dropped
 * them would be understating its own sample size.
 */
import {
  BASIS_POINTS_SCALE,
  EVEN_ODDS,
  ODDS_SCALE,
  PROFIT_SCALE,
  type SelectionOutcome,
  type TipStatus,
} from './constants.ts'

/* -------------------------------------------------------------------------- */
/* Exact rational helpers                                                     */
/* -------------------------------------------------------------------------- */

/** An exact value, numerator over denominator. Denominator is always > 0. */
type Fraction = { num: bigint; den: bigint }

const ZERO: Fraction = { num: 0n, den: 1n }

/**
 * Round a fraction to the nearest integer, halves away from zero.
 *
 * The single rounding primitive in this module. Implemented as
 * `floor((2|num| + den) / (2den))` with the sign reapplied, which is exact in
 * integers and needs no comparison against 0.5.
 */
export const roundHalfAwayFromZero = ({ num, den }: Fraction): bigint => {
  if (den <= 0n) {
    throw new RangeError('denominator must be positive')
  }

  const negative = num < 0n
  const magnitude = negative ? -num : num
  const rounded = (2n * magnitude + den) / (2n * den)

  return negative ? -rounded : rounded
}

/** Narrow a BigInt back to a JS number, refusing silent precision loss. */
const toNumber = (value: bigint): number => {
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new RangeError(
      `result ${value.toString()} exceeds the safe integer range; ` +
        'the inputs are implausible for a sports tip',
    )
  }

  return Number(value)
}

const round = (fraction: Fraction): number =>
  toNumber(roundHalfAwayFromZero(fraction))

/* -------------------------------------------------------------------------- */
/* Inputs                                                                    */
/* -------------------------------------------------------------------------- */

/** The part of a selection that decides money. */
export type SelectionResult = {
  outcome: SelectionOutcome
  /** Decimal odds at publication, in thousandths. 2.100 → 2100. */
  oddsAtPublication: number
  /** Decimal odds at kick-off, in thousandths. Null until recorded. */
  closingOdds?: number | null
}

/** A tip, as far as the mathematics is concerned. */
export type TipResultInput = {
  stakeUnits: number
  selections: readonly SelectionResult[]
}

/** The tip-level verdict derived from its legs. */
export type TipResult = 'PENDING' | 'WON' | 'LOST' | 'VOID'

const assertInteger = (name: string, value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(
      `${name} must be an integer, received ${String(value)}. ` +
        'Odds are in thousandths and profit in hundredths — never a decimal.',
    )
  }

  return value
}

/* -------------------------------------------------------------------------- */
/* Combined odds                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Exact product of the legs' odds, as a fraction in units of 1 (not scaled).
 *
 * For n legs with odds in thousandths, the product is `Πodds / 1000^n`.
 */
const oddsProduct = (odds: readonly number[]): Fraction => {
  let num = 1n
  let den = 1n

  for (const value of odds) {
    num *= BigInt(assertInteger('odds', value))
    den *= BigInt(ODDS_SCALE)
  }

  return { num, den }
}

/**
 * Combined decimal odds of a tip, in thousandths.
 *
 * One selection is a single and returns its own price. Several make an
 * accumulator, whose price is the product. Rounded once, at the end.
 */
export const combinedOddsThousandths = (
  selections: readonly { oddsAtPublication: number }[],
): number => {
  if (selections.length === 0) {
    throw new RangeError('a tip must have at least one selection')
  }

  const product = oddsProduct(selections.map((s) => s.oddsAtPublication))

  // Scale back into thousandths.
  return round({ num: product.num * BigInt(ODDS_SCALE), den: product.den })
}

/**
 * Combined closing odds, in thousandths, or `null` if any leg lacks them.
 *
 * Null rather than a partial product on purpose: an accumulator's closing
 * price is only meaningful if every leg has one, and silently dropping a leg
 * would flatter the closing-line figure.
 */
export const combinedClosingOddsThousandths = (
  selections: readonly { closingOdds?: number | null }[],
): number | null => {
  if (selections.length === 0) {
    return null
  }

  const closing: number[] = []

  for (const selection of selections) {
    if (selection.closingOdds === null || selection.closingOdds === undefined) {
      return null
    }

    closing.push(selection.closingOdds)
  }

  const product = oddsProduct(closing)

  return round({ num: product.num * BigInt(ODDS_SCALE), den: product.den })
}

/* -------------------------------------------------------------------------- */
/* Profit                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The exact payout multiplier of a settled set of legs.
 *
 * See the factorisation table at the top of this file. Returns `null` when the
 * accumulator is lost outright.
 */
const payoutMultiplier = (
  selections: readonly SelectionResult[],
): Fraction | null => {
  let num = 1n
  let den = 1n

  for (const selection of selections) {
    const odds = BigInt(
      assertInteger('oddsAtPublication', selection.oddsAtPublication),
    )

    switch (selection.outcome) {
      case 'WON':
        num *= odds
        den *= BigInt(ODDS_SCALE)
        break

      case 'VOID':
        // The leg drops out at 1.000. It does NOT void the accumulator.
        break

      case 'HALF_WON':
        // Half at full price, half void: the average of the two.
        num *= odds + BigInt(EVEN_ODDS)
        den *= 2n * BigInt(ODDS_SCALE)
        break

      case 'HALF_LOST':
        // Half lost outright, half void.
        den *= 2n
        break

      case 'LOST':
        // One failed leg loses the accumulator, whatever the rest did.
        return null

      case 'PENDING':
        throw new RangeError(
          'cannot settle a tip while a selection is still PENDING',
        )

      default: {
        const exhaustive: never = selection.outcome
        throw new RangeError(`unhandled outcome ${String(exhaustive)}`)
      }
    }
  }

  return { num, den }
}

/**
 * Profit in hundredths of a unit.
 *
 * Positive is a win, negative a loss, zero a push. The stake is returned on a
 * void, so a fully-void tip is exactly zero — not a loss.
 *
 * @param selections every leg, each already settled
 * @param stakeUnits the recommended stake, in whole units
 */
export const profitHundredths = (
  selections: readonly SelectionResult[],
  stakeUnits: number,
): number => {
  if (selections.length === 0) {
    throw new RangeError('a tip must have at least one selection')
  }

  assertInteger('stakeUnits', stakeUnits)

  if (stakeUnits <= 0) {
    throw new RangeError(`stakeUnits must be positive, received ${stakeUnits}`)
  }

  const multiplier = payoutMultiplier(selections)
  const stake = BigInt(stakeUnits) * BigInt(PROFIT_SCALE)

  // Lost outright: the whole stake is gone.
  if (multiplier === null) {
    return -toNumber(stake)
  }

  // profit = stake × (multiplier − 1)
  return round({
    num: stake * (multiplier.num - multiplier.den),
    den: multiplier.den,
  })
}

/**
 * Alias matching the name in the brief.
 *
 * The brief writes `profitUnits(selectionOutcomes, stakeUnits, odds)`. The
 * odds cannot be a separate argument: a VOID leg has to be recalculated at
 * 1.000 and a HALF_WON leg at half its own price, so the per-leg prices are
 * needed, not just the combined figure. They therefore travel with the
 * outcomes, and the combined price is available from
 * `combinedOddsThousandths` when it is wanted for display.
 *
 * The unit is hundredths of a unit, as the name says — a profit of 1.5 units
 * is 150. Returning whole units would mean either a float or a lost half.
 */
export const profitUnits = profitHundredths

/* -------------------------------------------------------------------------- */
/* Tip-level verdict                                                          */
/* -------------------------------------------------------------------------- */

/**
 * What happened to the tip as a whole.
 *
 * A single selection's outcome does not decide this: the tip is PENDING until
 * every leg has one. Half-outcomes are classified by the money — a HALF_LOST
 * single lost money, so it counts as a loss.
 */
export const tipResult = (
  selections: readonly SelectionResult[],
): TipResult => {
  if (selections.length === 0) {
    return 'PENDING'
  }

  if (selections.some((s) => s.outcome === 'PENDING')) {
    return 'PENDING'
  }

  if (selections.some((s) => s.outcome === 'LOST')) {
    return 'LOST'
  }

  if (selections.every((s) => s.outcome === 'VOID')) {
    return 'VOID'
  }

  // Stake is irrelevant to the sign, so any positive stake answers it.
  const profit = profitHundredths(selections, 1)

  if (profit > 0) {
    return 'WON'
  }

  if (profit < 0) {
    return 'LOST'
  }

  return 'VOID'
}

/** Is every leg decided? This is what allows a tip to move to SETTLED. */
export const isFullySettled = (
  selections: readonly SelectionResult[],
): boolean =>
  selections.length > 0 && selections.every((s) => s.outcome !== 'PENDING')

/* -------------------------------------------------------------------------- */
/* Track record                                                               */
/* -------------------------------------------------------------------------- */

/** The publication verdict the observer recorded (D-025). */
export type PublicationVerdict =
  | 'VALID'
  | 'LATE'
  | 'OBSERVER_GAP'
  | 'PRE_VERIFICATION'

/** A tip as the track record sees it. */
export type TrackRecordTip = {
  id: string | number
  sportCode: string
  status: TipStatus
  /** When the claim was made. The date a record is filtered on. */
  publishedAt: Date | string | null
  settledAt?: Date | string | null
  stakeUnits: number
  selections: readonly SelectionResult[]
  /**
   * The committed publication verdict. When present, only `VALID` tips enter
   * any figure; every other verdict is counted on its own (D-025 section 7).
   * The loader always sets it; it is optional so the arithmetic can be tested
   * without a database.
   */
  verdict?: PublicationVerdict
}

export type TrackRecordFilter = {
  /** Restrict to one or more sports, by code. */
  sportCodes?: readonly string[]
  /** Inclusive lower bound on `publishedAt`. */
  from?: Date
  /** EXCLUSIVE upper bound on `publishedAt`, so periods tile without overlap. */
  to?: Date
  /** Restrict to particular tip statuses. */
  statuses?: readonly TipStatus[]
}

/**
 * The published figures, as the D-025 table defines them, over VALID tips
 * only. W won, L lost, R returned (a VOIDED tip, or a SETTLED tip whose result
 * is VOID; never both), P pending.
 */
export type TrackRecord = {
  /** Tips: W + L + R. Pending tips are not counted. */
  settled: number
  won: number
  lost: number
  /** Returned (R, "Vráceno"): VOIDED tips plus SETTLED tips with result VOID, once each. */
  void: number
  /** Decided: W + L. */
  decided: number
  /** Hit rate W / (W + L), in basis points. Null when nothing is decided. */
  hitRateBasisPoints: number | null
  /** Staked: the sum of stakes over W and L, in whole units. R is excluded. */
  stakedUnits: number
  /** Profit over W and L, in HUNDREDTHS of a unit. R contributes 0. */
  profitHundredths: number
  /** Return on investment, in basis points. Null if nothing staked. */
  roiBasisPoints: number | null
  /** Mean settlement odds over W and L, in thousandths. Null if none. */
  averageOddsThousandths: number | null
  /**
   * The largest fall from a running peak of cumulative profit, in hundredths,
   * over W, L and R in settlement order. R adds 0. Zero on a record that
   * never fell.
   */
  drawdownHundredths: number
  /** The most consecutive L in settlement order. R neither extends nor breaks a run. */
  longestLosingRun: number
  /**
   * Closing line value, in basis points, over the SETTLED tips that have
   * closing odds on every leg. Positive means we took a better price than the
   * close.
   */
  closingLineValueBasisPoints: number | null
  /** How many tips contributed to the CLV figure. */
  closingLineSampleSize: number
  /** VALID tips with an applied cancellation, on their own; in no figure above. */
  cancelled: number
  /** VALID tips published and not yet closed (P). In no figure above. */
  pending: number
  /** Separate counts of records that are not VALID; in no figure above. */
  late: number
  observerGap: number
  preVerification: number
}

const asTime = (value: Date | string | null | undefined): number | null => {
  if (value === null || value === undefined) {
    return null
  }

  const time =
    value instanceof Date ? value.getTime() : new Date(value).getTime()

  return Number.isNaN(time) ? null : time
}

const matchesFilter = (
  tip: TrackRecordTip,
  filter: TrackRecordFilter,
): boolean => {
  if (filter.sportCodes && !filter.sportCodes.includes(tip.sportCode)) {
    return false
  }

  if (filter.statuses && !filter.statuses.includes(tip.status)) {
    return false
  }

  if (filter.from || filter.to) {
    const published = asTime(tip.publishedAt)

    // A tip with no publication date cannot be placed in a window. It is
    // excluded rather than guessed at.
    if (published === null) {
      return false
    }

    if (filter.from && published < filter.from.getTime()) {
      return false
    }

    if (filter.to && published >= filter.to.getTime()) {
      return false
    }
  }

  return true
}

/**
 * The settlement odds of a tip: the price taken on every leg, with a VOID leg
 * at 1.000 (an accumulator with void legs settles at its adjusted odds).
 */
export const settlementOddsThousandths = (
  selections: readonly SelectionResult[],
): number =>
  combinedOddsThousandths(
    selections.map((s) => ({
      oddsAtPublication: s.outcome === 'VOID' ? ODDS_SCALE : s.oddsAtPublication,
    })),
  )

type Classified = { tip: TrackRecordTip; result: 'WON' | 'LOST' | 'VOID' }

/** Settlement order: settled_at, then publication, then id. */
const bySettlement = (a: Classified, b: Classified): number => {
  const at = (tip: TrackRecordTip) =>
    asTime(tip.settledAt) ?? asTime(tip.publishedAt) ?? 0
  const diff = at(a.tip) - at(b.tip)
  if (diff !== 0) return diff
  return String(a.tip.id).localeCompare(String(b.tip.id), 'en', {
    numeric: true,
  })
}

const isValid = (tip: TrackRecordTip): boolean =>
  tip.verdict === undefined || tip.verdict === 'VALID'

/**
 * Aggregate a set of tips into a track record (D-025 section 7).
 *
 * Only VALID tips enter a figure, and of those only closed ones: SETTLED
 * (won, lost or returned by its legs) and VOIDED (returned). A pending tip
 * has no result. Records with another verdict, cancelled tips and pending
 * tips are counted on their own and change no figure.
 *
 * A returned tip (R) is counted in `settled` and `void`, adds 0 to the
 * profit and the drawdown, and is left out of the stake, the ROI, the hit
 * rate and the average odds: its stake came back.
 */
export const trackRecord = (
  tips: readonly TrackRecordTip[],
  filter: TrackRecordFilter = {},
): TrackRecord => {
  const valid = tips.filter(isValid)
  const counted = valid.filter(
    (tip) =>
      (tip.status === 'SETTLED' || tip.status === 'VOIDED') &&
      matchesFilter(tip, filter),
  )

  const classified: Classified[] = counted.map((tip) => ({
    tip,
    // A VOIDED tip is returned whatever its legs say; a SETTLED tip by its result.
    result:
      tip.status === 'VOIDED'
        ? 'VOID'
        : (tipResult(tip.selections) as Classified['result']),
  }))

  let won = 0
  let lost = 0
  let returned = 0
  let stakedUnits = 0
  let profitTotal = 0n
  let decidedOddsSum = 0n

  // Exact running sums, rounded once at the end. CLV is a sum of fractions
  // and needs the exact form.
  let clvSum: Fraction = ZERO
  let clvSample = 0

  for (const { tip, result } of classified) {
    if (result === 'VOID') {
      returned += 1
    } else {
      if (result === 'WON') won += 1
      else lost += 1
      stakedUnits += tip.stakeUnits
      profitTotal += BigInt(profitHundredths(tip.selections, tip.stakeUnits))
      decidedOddsSum += BigInt(settlementOddsThousandths(tip.selections))
    }

    // CLV stays a SETTLED-tip figure, as before: a voided tip may have no
    // closing price, and its legs never ran.
    if (tip.status === 'SETTLED') {
      const taken = combinedOddsThousandths(tip.selections)
      const closing = combinedClosingOddsThousandths(tip.selections)

      if (closing !== null && closing > 0) {
        // CLV = taken/closing − 1, in basis points. Accumulated exactly:
        // Σ (taken − closing) / closing.
        const term: Fraction = {
          num: BigInt(taken - closing),
          den: BigInt(closing),
        }

        clvSum = {
          num: clvSum.num * term.den + term.num * clvSum.den,
          den: clvSum.den * term.den,
        }
        clvSample += 1
      }
    }
  }

  // Drawdown and the losing run, in settlement order. R adds 0 and neither
  // extends nor breaks a run.
  let cumulative = 0n
  let peak = 0n
  let drawdown = 0n
  let run = 0
  let longestRun = 0

  for (const { tip, result } of [...classified].sort(bySettlement)) {
    if (result === 'VOID') continue
    cumulative += BigInt(profitHundredths(tip.selections, tip.stakeUnits))
    if (cumulative > peak) peak = cumulative
    if (peak - cumulative > drawdown) drawdown = peak - cumulative
    if (result === 'LOST') {
      run += 1
      if (run > longestRun) longestRun = run
    } else {
      run = 0
    }
  }

  const decided = won + lost

  // Separate counts. The status filter is about the figures above; these are
  // always the counts of what they name, within the other filters.
  const { statuses: _statuses, ...withoutStatuses } = filter
  const inWindow = tips.filter((tip) => matchesFilter(tip, withoutStatuses))
  const countVerdict = (verdict: PublicationVerdict) =>
    inWindow.filter((tip) => tip.verdict === verdict).length

  return {
    settled: won + lost + returned,
    won,
    lost,
    void: returned,
    decided,
    hitRateBasisPoints:
      decided > 0
        ? round({
            num: BigInt(won) * BigInt(BASIS_POINTS_SCALE),
            den: BigInt(decided),
          })
        : null,
    stakedUnits,
    profitHundredths: toNumber(profitTotal),
    // ROI = profit / staked. Profit is in hundredths, so ×100 converts the
    // ratio straight into basis points.
    roiBasisPoints:
      stakedUnits > 0
        ? round({
            num: profitTotal * BigInt(BASIS_POINTS_SCALE),
            den: BigInt(stakedUnits) * BigInt(PROFIT_SCALE),
          })
        : null,
    averageOddsThousandths:
      decided > 0
        ? round({ num: decidedOddsSum, den: BigInt(decided) })
        : null,
    drawdownHundredths: toNumber(drawdown),
    longestLosingRun: longestRun,
    closingLineValueBasisPoints:
      clvSample > 0
        ? round({
            num: clvSum.num * BigInt(BASIS_POINTS_SCALE),
            den: clvSum.den * BigInt(clvSample),
          })
        : null,
    closingLineSampleSize: clvSample,
    cancelled: inWindow.filter(
      (tip) => isValid(tip) && tip.status === 'CANCELLED',
    ).length,
    pending: inWindow.filter(
      (tip) => isValid(tip) && tip.status === 'PUBLISHED',
    ).length,
    late: countVerdict('LATE'),
    observerGap: countVerdict('OBSERVER_GAP'),
    preVerification: countVerdict('PRE_VERIFICATION'),
  }
}
