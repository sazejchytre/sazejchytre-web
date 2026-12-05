import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { profitHundredths, tipResult } from '../../lib/tips/settlement.ts'
import { shownResult } from './tip-result.ts'

const leg = (outcome: 'PENDING' | 'WON' | 'LOST' | 'VOID') => ({
  outcome,
  oddsAtPublication: 2000,
})

describe('what the tip page says about the result', () => {
  it('a returned tip is returned, whatever its selections say', () => {
    for (const selections of [
      [leg('PENDING')],
      [leg('VOID')],
      [leg('VOID'), leg('PENDING')],
    ]) {
      assert.deepEqual(
        shownResult({ status: 'VOIDED', selections, stakeUnits: 2 }),
        { result: 'VOID', profit: null },
      )
    }
  })

  it('a settled tip has the result and profit of the settlement rules', () => {
    for (const outcome of ['WON', 'LOST', 'VOID'] as const) {
      const selections = [leg(outcome)]

      assert.deepEqual(
        shownResult({ status: 'SETTLED', selections, stakeUnits: 3 }),
        {
          result: tipResult(selections),
          profit: profitHundredths(selections, 3),
        },
      )
    }
  })

  it('an open tip is refused, as before (SC-024 decides its page)', () => {
    assert.throws(() =>
      shownResult({
        status: 'PUBLISHED',
        selections: [leg('PENDING')],
        stakeUnits: 1,
      }),
    )
  })
})
