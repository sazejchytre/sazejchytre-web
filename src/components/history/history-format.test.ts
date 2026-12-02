import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { HISTORY_COPY, periodLabel } from './history-copy.ts'
import {
  isSmallSample,
  pluralTips,
  publicationPeriod,
  SMALL_SAMPLE,
} from './history-format.ts'

describe('history-format', () => {
  it('uses the Czech form that fits the number', () => {
    assert.equal(pluralTips(1), 'vyhodnocený tip')
    assert.equal(pluralTips(2), 'vyhodnocené tipy')
    assert.equal(pluralTips(4), 'vyhodnocené tipy')
    assert.equal(pluralTips(5), 'vyhodnocených tipů')
    assert.equal(pluralTips(14), 'vyhodnocených tipů')
  })

  it('calls a sample small below the limit, and never an empty one', () => {
    assert.equal(isSmallSample(0), false)
    assert.equal(isSmallSample(1), true)
    assert.equal(isSmallSample(SMALL_SAMPLE - 1), true)
    assert.equal(isSmallSample(SMALL_SAMPLE), false)
    assert.match(HISTORY_COPY.smallSample(14), /14\u00a0vyhodnocených tipů/u)
  })

  it('finds the first and last publication date in any order', () => {
    const period = publicationPeriod([
      { publishedAt: '2026-11-03T10:00:00Z' },
      { publishedAt: null },
      { publishedAt: new Date('2026-10-24T10:00:00Z') },
      { publishedAt: 'not a date' },
    ])

    assert.ok(period)
    assert.equal(period.first.toISOString(), '2026-10-24T10:00:00.000Z')
    assert.equal(period.last.toISOString(), '2026-11-03T10:00:00.000Z')
    assert.equal(publicationPeriod([{ publishedAt: null }]), null)
  })

  it('prints one date when the whole record is from one day', () => {
    const day = new Date('2026-11-03T10:00:00Z')

    assert.ok(!periodLabel(day, day).includes('až'))
    assert.ok(periodLabel(new Date('2026-10-24T10:00:00Z'), day).includes('až'))
  })
})
