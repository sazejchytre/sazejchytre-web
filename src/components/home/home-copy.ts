/**
 * Czech copy of the public homepage.
 *
 * The approved V3 sentences are reused from the preview (`COPY`), not
 * retyped. Only what the artifact does not contain is written here: the
 * empty, small-sample, unavailable and delayed states (DESIGN.md rules 51, 52
 * and 77), and sentences the artifact could write only for its own data.
 *
 * TEMPORARY HOME. These strings belong in `src/i18n/messages/cs.ts`
 * (AGENTS.md rule 15). That file is owned by PR #21 while it is open, so they
 * move there after it merges.
 */
import { COPY } from '../../app/(preview)/nahled/homepage/copy.ts'
import { NBSP, plural } from './home-format.ts'

export const HOME_COPY = {
  hero: {
    noRecord: 'Zatím bez vyhodnocených tipů',
  },

  states: {
    emptyTitle: 'Zatím žádné vyhodnocené analýzy',
    emptyBody:
      'Až nějakou vyhodnotíme, najdete tu všechny výsledky, i ty prohrané.',
    unavailableTitle: 'Čísla teď nejdou načíst',
    unavailableBody:
      'Historii se nepodařilo načíst, proto tu neukazujeme žádná čísla. Zkuste to prosím za chvíli znovu.',
    notComputable: 'Zatím nelze spočítat',
  },

  smallSample: (count: number) =>
    `Malý vzorek: ${String(count)}${NBSP}${plural(count, {
      one: 'vyhodnocený tip',
      few: 'vyhodnocené tipy',
      many: 'vyhodnocených tipů',
    })}. Z tak malého počtu se výsledky nedají spolehlivě posoudit.`,

  roiNote: (profit: string, staked: string) =>
    `Zisk ${profit} při vsazených ${staked}. Vrácené sázky se nepočítají.`,

  averageOddsNote: 'Průměr kurzů v době zveřejnění.',

  results: {
    delayed: 'Zveřejníme po 24 hodinách',
    multiple: (first: string, others: number) =>
      others === 0
        ? first
        : `${first} a${NBSP}${String(others)} ${plural(others, {
            one: 'další zápas',
            few: 'další zápasy',
            many: 'dalších zápasů',
          })}`,
    unknownMatch: 'Zápas bez názvu',
  },

  freeTip: {
    latestTitle: 'Poslední tip zdarma',
    none: 'Zatím není žádný tip, který bychom mohli zdarma ukázat. Každý tip se tu objeví 24 hodin po zveřejnění.',
    unavailable:
      'Tip se teď nepodařilo načíst. Zkuste to prosím za chvíli znovu.',
    side: 'Tady vidíte výběr, kurz v době zveřejnění a výsledek, jakmile je znám. Plný rozbor veřejně nezobrazujeme.',
    link: 'Zobrazit tip',
    published: (when: string) => `Zveřejněno ${when}`,
    pending: 'Výsledek zatím není',
  },

  finalCta: {
    noRecord:
      'Každý vyhodnocený tip, i ty prohrané, bez registrace a bez plateb.',
  },

  /** The approved sentences, used unchanged. */
  base: COPY,
} as const
