/**
 * Pure helpers of the history page. No React, no database, and no customer
 * text: the words live in `src/i18n/messages/cs.ts` (`history`).
 */
import { formatDate } from '../../lib/format/czech.ts'

/** Below this many settled tips the page says the sample is small (rule 51). */
export const SMALL_SAMPLE = 30

export const isSmallSample = (settled: number): boolean =>
  settled > 0 && settled < SMALL_SAMPLE

/** First and last publication dates of the rows. Null when none has a date. */
export const publicationPeriod = (
  rows: readonly { publishedAt: Date | string | null }[],
): { first: Date; last: Date } | null => {
  let first: number | null = null
  let last: number | null = null

  for (const { publishedAt } of rows) {
    if (publishedAt === null) continue

    const time = new Date(publishedAt).getTime()

    if (Number.isNaN(time)) continue
    if (first === null || time < first) first = time
    if (last === null || time > last) last = time
  }

  if (first === null || last === null) return null

  return { first: new Date(first), last: new Date(last) }
}

/**
 * The publication period as text: one date when the whole record is from one
 * day, otherwise `range` (the catalogue's `history.period`) of the two dates.
 */
export const periodLabel = (
  first: Date | string,
  last: Date | string,
  range: (first: string, last: string) => string,
): string => {
  const from = formatDate(first)
  const to = formatDate(last)

  return from === to ? from : range(from, to)
}
