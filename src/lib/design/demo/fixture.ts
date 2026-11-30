/**
 * THE demonstration dataset of the design preview. Every value is invented.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS, AND WHAT IT IS NOT
 *
 * A synthetic fixture, so the preview route has something to draw: obviously
 * invented team names, figures generated to be internally consistent (the
 * summary, the cumulative series and the rows agree with each other). It is
 * NOT the private reference dataset the design was approved with, which is
 * kept out of this public repository; the pixel comparison against the
 * reference is run on a private local copy that swaps this file for that
 * data.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ISOLATION (handoff section 8, SC-024 on issue #29)
 *
 * Only `load.ts` imports this module, and only inside a branch that a
 * production build compiles away. Three tests hold that line:
 *
 *   - `isolation.test.ts` walks the import graph from every production entry
 *     point and fails if this file is reachable;
 *   - `artifact.build-test.ts` runs after `next build` and fails if any of
 *     the strings below appears anywhere in the build output;
 *   - `banner.test.ts` renders the preview with this dataset and fails if the
 *     demonstration banner is missing.
 */
import type { DemoDataset } from './types.ts'

export const DEMO_DATASET: DemoDataset = {
  isDemo: true,
  fixtureId: 'sc005-synthetic-demo-fixture',
  asOf: { date: '30. 11. 2026', time: '21:10' },
  since: '2. 4. 2026',
  summary: {
    tips: 58,
    wins: 30,
    losses: 26,
    voids: 2,
    decided: 56,
    hitRatePercent: 53.57,
    profitUnits: 3.24,
    roiPercent: 5.79,
    staked: 56,
    avgOdds: 1.968,
    maxDrawdownUnits: -5.17,
    longestLosingStreak: 4,
  },
  cumulative: [
    0, 0.84, 1.99, 2.98, 3.84, 4.86, 3.86, 5.1, 4.1, 5.34, 4.34, 5.47, 6.26,
    5.26, 4.26, 3.26, 3.94, 4.66, 3.66, 4.39, 3.39, 4.14, 3.14, 4.37, 5.58,
    4.58, 3.58, 4.43, 5.48, 4.48, 5.59, 5.59, 4.59, 3.59, 2.59, 1.59, 2.34,
    3.63, 4.34, 3.34, 2.34, 3.06, 3.79, 4.91, 3.91, 2.91, 4.2, 3.2, 2.2, 3.09,
    2.09, 1.09, 1.09, 2.11, 1.11, 1.9, 3, 2, 3.24,
  ],
  recent: [
    {
      date: '1. 12.',
      match: 'Tým Kappa – Tým Lambda',
      tip: 'Více než 4,5 gólu',
      odds: 1.87,
      outcome: 'PENDING',
      profit: null,
    },
    {
      date: '30. 11.',
      match: 'Tým Alfa – Tým Beta',
      tip: 'Oba týmy dají gól',
      odds: 2.24,
      outcome: 'WON',
      profit: 1.24,
    },
    {
      date: '29. 11.',
      match: 'Tým Gama – Tým Delta',
      tip: 'Méně než 2,5 gólu',
      odds: 1.94,
      outcome: 'LOST',
      profit: -1,
    },
    {
      date: '28. 11.',
      match: 'Tým Epsilon – Tým Zéta',
      tip: 'Hosté nebo remíza',
      odds: 2.1,
      outcome: 'WON',
      profit: 1.1,
    },
    {
      date: '26. 11.',
      match: 'Tým Éta – Tým Théta',
      tip: 'Více než 1,5 gólu',
      odds: 1.79,
      outcome: 'WON',
      profit: 0.79,
    },
    {
      date: '25. 11.',
      match: 'Tým Ióta – Tým Alfa',
      tip: 'Výhra domácích',
      odds: 1.88,
      outcome: 'LOST',
      profit: -1,
    },
    {
      date: '24. 11.',
      match: 'Tým Beta – Tým Gama',
      tip: 'Více než 2,5 gólu',
      odds: 2.02,
      outcome: 'WON',
      profit: 1.02,
    },
    {
      date: '23. 11.',
      match: 'Tým Delta – Tým Epsilon',
      tip: 'Hosté, remíza vrací sázku',
      odds: 1.66,
      outcome: 'VOID',
      profit: 0,
    },
  ],
  freeTip: {
    when: '30. 11. 2026, 12:15',
    match: 'Tým Alfa – Tým Beta',
    tip: 'Oba týmy dají gól',
    odds: 2.24,
    outcome: 'WON',
    profit: 1.24,
    analysis:
      'Ukázkový rozbor s vymyšlenými údaji. Oba týmy skórovaly v sedmi z posledních osmi zápasů a kurz 2,24 odpovídá pravděpodobnosti 45 %, ukázkový odhad je 52 %.',
  },
}
