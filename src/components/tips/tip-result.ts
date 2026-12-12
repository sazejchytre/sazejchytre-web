import type { TipStatus } from '../../lib/tips/constants.ts'
import {
  profitHundredths,
  type SelectionResult,
  tipResult,
  type TipResult,
} from '../../lib/tips/settlement.ts'

/**
 * What the tip page says about the result. PURE.
 *
 * A returned tip (`VOIDED`) is "Vráceno" by its state (D-024). Its selections
 * may never have been settled, so there is no profit to compute and the page
 * shows a dash. Every other tip is settled exactly as before: this still throws for
 * an open one, whose page SC-024 defines.
 */
export const shownResult = (tip: {
  status: TipStatus
  selections: readonly SelectionResult[]
  stakeUnits: number
}): { result: TipResult; profit: number | null } =>
  tip.status === 'VOIDED'
    ? { result: 'VOID', profit: null }
    : {
        result: tipResult(tip.selections),
        profit: profitHundredths(tip.selections, tip.stakeUnits),
      }
