/** Pure helpers of the history page. No React, no database. */

/** Non-breaking space, so a number is never parted from its word. */
export const NBSP = '\u00a0'

/** Below this many settled tips the page says the sample is small (rule 51). */
export const SMALL_SAMPLE = 30

/** "vyhodnocený tip" in the form that Czech needs after the number. */
export const pluralTips = (count: number): string => {
  if (count === 1) return 'vyhodnocený tip'
  if (count >= 2 && count <= 4) return 'vyhodnocené tipy'

  return 'vyhodnocených tipů'
}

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
