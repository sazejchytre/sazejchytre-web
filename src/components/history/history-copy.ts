/**
 * Czech copy added to the history page by SC-007.
 *
 * TEMPORARY HOME. These strings belong in `src/i18n/messages/cs.ts`
 * (AGENTS.md rule 15). That file is owned by PR #21 while it is open, so they
 * move there after it merges.
 */
import { formatDate, formatCount } from '../../lib/format/czech.ts'
import { NBSP, pluralTips } from './history-format.ts'

export const HISTORY_COPY = {
  emptyTitle: 'Zatím žádné vyhodnocené analýzy',
  emptyBody:
    'Až nějakou vyhodnotíme, najdete tu všechny výsledky, i ty prohrané.',
  lead: 'Každý vyhodnocený tip, jak byl zveřejněn, včetně proher. Filtr mění jen to, které tipy vidíte v tabulce.',
  resultFilter: 'Výsledek',
  allResults: 'Všechny výsledky',
  resultFilterNote:
    'Filtr mění jen tabulku. Čísla a graf se vždy počítají z celé historie.',
  howWeCount: 'Jak to počítáme',
  toRows: 'Přejít na tipy',
  oddsNote: 'Kurz je ten, který platil v době zveřejnění.',
  sortLabel: 'Řadit podle',
  oddsShort: 'kurz',
  stakeShort: 'sázka',
  period: (first: string, last: string) =>
    first === last ? first : `${first}${NBSP}až${NBSP}${last}`,
  smallSample: (count: number) =>
    `Malý vzorek: ${formatCount(count)}${NBSP}${pluralTips(count)}. Z tak malého počtu se výsledky nedají spolehlivě posoudit.`,
} as const

export const periodLabel = (
  first: Date | string,
  last: Date | string,
): string => HISTORY_COPY.period(formatDate(first), formatDate(last))
