import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createTranslator } from 'next-intl'

import { cs } from '../../i18n/messages/cs.ts'
import {
  isSmallSample,
  periodLabel,
  publicationPeriod,
  SMALL_SAMPLE,
} from './history-format.ts'

/** The catalogue as the page renders it, through the same formatter. */
const t = createTranslator({ locale: 'cs', messages: cs, namespace: 'history' })

describe('history-format', () => {
  it('uses the Czech form that fits the number, glued to it', () => {
    const sample = (count: number) => t('smallSample', { count })

    assert.match(sample(1), /Malý vzorek: 1 vyhodnocený tip\./u)
    assert.match(sample(2), /2 vyhodnocené tipy\./u)
    assert.match(sample(4), /4 vyhodnocené tipy\./u)
    assert.match(sample(5), /5 vyhodnocených tipů\./u)
    assert.match(sample(14), /14 vyhodnocených tipů\./u)
    assert.match(sample(29), /nedají spolehlivě posoudit\.$/u)
  })

  it('calls a sample small below the limit, and never an empty one', () => {
    assert.equal(isSmallSample(0), false)
    assert.equal(isSmallSample(1), true)
    assert.equal(isSmallSample(SMALL_SAMPLE - 1), true)
    assert.equal(isSmallSample(SMALL_SAMPLE), false)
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
    const range = (first: string, last: string) => t('period', { first, last })

    assert.ok(!periodLabel(day, day, range).includes('až'))
    assert.match(
      periodLabel(new Date('2026-10-24T10:00:00Z'), day, range),
      / až /u,
    )
  })
})
