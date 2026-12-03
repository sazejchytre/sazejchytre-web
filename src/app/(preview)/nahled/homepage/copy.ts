/**
 * Czech copy of the V3 homepage preview, character for character.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * SOURCE AND RULES
 *
 * Copied from the approved artifact (D-005), non-breaking spaces included.
 * Not retyped, not "improved": `copy.test.ts` pins every string.
 *
 *   - Strings are stored in the case a reader would write them. The design
 *     shows headings, labels and the navigation in capitals through CSS
 *     (`text-transform: uppercase`), so a screen reader and a copy and
 *     paste get the sentence, not shouting. The demonstration banner is the
 *     one exception: the artifact writes its warning in capitals in the text
 *     itself, so it is stored that way.
 *   - Sentences built from figures are functions of already formatted
 *     values (see `format.ts`), so a number never appears here.
 *   - The operator line is the artifact's visible placeholder. It is not
 *     operator data and must never be made to look like it: the real
 *     details arrive with SC-015 through `src/lib/legal/operator.ts`.
 *
 * Kept with the preview rather than in `src/i18n/messages/cs.ts`: this is
 * the copy of a design preview that answers 404 in production, and SC-006
 * decides which of it becomes the public homepage's.
 */
import { NBSP, plural } from './format.ts'

const wins = (count: number) =>
  `${count} ${plural(count, { one: 'výhra', few: 'výhry', many: 'výher' })}`
const losses = (count: number) =>
  `${count} ${plural(count, { one: 'prohra', few: 'prohry', many: 'proher' })}`
const voids = (count: number) => `${count} vráceno`

export const COPY = {
  skipLink: 'Přejít na obsah',

  banner: {
    label: 'Ukázková data',
    desktop:
      'ILUSTRAČNÍ NÁVRH, UKÁZKOVÁ DATA. Týmy, zápasy, kurzy a výsledky jsou smyšlené a nejsou výsledky služby.',
    mobile:
      'UKÁZKOVÁ DATA. Týmy, zápasy, kurzy a výsledky jsou smyšlené, nejsou výsledky služby.',
  },

  brand: 'Sázej chytře',
  ageBadge: '18+',

  header: {
    navLabel: 'Hlavní navigace',
    nav: ['Historie', 'Metodika', 'Ceník', 'Kontakt'],
    cta: 'Zobrazit historii',
    themeToggle: {
      dark: 'Přepnout na světlý režim',
      light: 'Přepnout na tmavý režim',
    },
    menu: { open: 'Otevřít menu', close: 'Zavřít menu' },
  },

  hero: {
    updatedDesktop: (date: string, time: string) =>
      `Historie aktualizována ${date}, ${time}`,
    updatedMobile: (date: string, time: string) =>
      `Aktualizace ${date}, ${time}`,
    title: ['Výsledky', 'neschováváme.', 'Ani ty špatné.'],
    lead: 'U každého tipu je rozbor zápasu, kurz a velikost sázky. Celá historie je veřejná a bez registrace.',
    primary: 'Zobrazit historii',
    secondary: 'Jak počítáme ROI',
    disclaimer:
      'Informační a analytická služba o sportu. Nepřijímáme sázky a neprovozujeme hazardní hru.',
  },

  dashboard: {
    title: 'Veřejná historie',
    asOf: (date: string) => `k ${date}`,
    profitLabel: (since: string) => `Zisk od ${since}`,
    roi: (roi: string) => `ROI ${roi}`,
    chartLabel: (since: string, profit: string, drawdown: string) =>
      `Kumulativní zisk v jednotkách od ${since}: ${profit}, největší propad ${drawdown}`,
    stats: { tips: 'Tipů', hitRate: 'Úspěšnost', drawdown: 'Propad' },
    history: 'Celá historie',
    methodology: 'Metodika',
  },

  numbers: {
    eyebrow: 'Z veřejné historie',
    title: ['Čísla, která', 'se dají ověřit'],
    leadDesktop:
      'Každé číslo vychází z řádků v historii. Nic se nepočítá jen z vybraných tipů a malý vzorek říkáme nahlas.',
    leadMobile:
      'Každé číslo vychází z řádků v historii. Malý vzorek říkáme nahlas.',
    metrics: {
      hitRate: 'Úspěšnost',
      roi: 'ROI',
      avgOdds: 'Průměrný kurz',
    },
    hitRateNote: (winCount: number, decided: number, since: string) =>
      `${wins(winCount)} z ${decided} rozhodnutých tipů od ${since}.`,
    roiNote: (profit: string, staked: string) =>
      `Zisk ${profit} při vsazených ${staked}, jedna jednotka na tip.`,
    avgOddsNote: 'Průměr kurzů v době zveřejnění, bez vrácených sázek.',
    source: 'Z čeho se to počítá',
    distribution: {
      label: 'Rozdělení výsledků',
      note: 'Prohry mají stejný prostor jako výhry.',
      wins,
      losses,
      voids,
    },
    kpi: {
      evaluated: 'Vyhodnoceno',
      profit: 'Zisk',
      drawdownDesktop: 'Největší propad',
      drawdownMobile: 'Propad',
      streakDesktop: 'Nejdelší série proher',
      streakMobile: 'Série proher',
      evaluatedNote: (winCount: number, lossCount: number, voidCount: number) =>
        `${wins(winCount)}, ${losses(lossCount)}, ${voids(voidCount)}`,
      profitNote: (since: string) => `od ${since}`,
      drawdownNote: 'od vrcholu k dnu křivky',
      streakNote: (count: number) =>
        `${plural(count, { one: 'tip', few: 'tipy', many: 'tipů' })} po sobě`,
    },
  },

  results: {
    title: 'Poslední výsledky',
    history: 'Celá historie',
    caption: 'Poslední výsledky',
    columns: {
      date: 'Datum',
      match: 'Zápas',
      tip: 'Tip',
      odds: 'Kurz',
      result: 'Výsledek',
      profit: 'Zisk (j.)',
    },
    pending: 'zatím',
    note: 'Časy jsou v pásmu Europe/Prague. Kurz je kurz v době zveřejnění tipu. Výsledek se po vyhodnocení nemění.',
  },

  methodology: {
    eyebrow: 'Metodika',
    title: 'Jak vzniká tip',
    lead: 'Žádné desítky tipů denně. U každého je napsané, proč tenhle zápas, proč tenhle kurz a proč tahle velikost sázky.',
    button: 'Celá metodika',
    steps: [
      {
        number: '01',
        title: 'Vybereme zápas',
        body: 'Projdeme program a vybereme jen zápasy, kde máme k čemu se vyjádřit. Většinu dní to znamená jeden tip, někdy žádný.',
      },
      {
        number: '02',
        title: 'Napíšeme rozbor',
        body: 'Forma, sestavy, kontext zápasu a doporučený minimální kurz. Vždy i to, co může rozbor vyvrátit.',
      },
      {
        number: '03',
        title: 'Vyhodnotíme veřejně',
        body: 'Výsledek se zapíše do historie a už se nemění. Prohry zůstávají vidět stejně jako výhry.',
      },
    ],
  },

  freeTip: {
    title: 'Včerejší tip zdarma',
    odds: (value: string) => `Kurz ${value}`,
    /**
     * The artifact writes this one figure with an ordinary space, unlike
     * every other unit on the page. Joined with a non-breaking space here, as
     * the typography rule requires (handoff 4, DESIGN.md): it renders the same
     * and only stops "j." from wrapping away from its figure.
     */
    profit: (value: string) => `${value}${NBSP}j.`,
    note: 'Zdarma zobrazeno s odstupem 24 hodin od zveřejnění. Výsledek je veřejný vždy.',
    analysis: 'Celá analýza',
  },

  trust: {
    title: 'Proč nám můžete věřit',
    items: [
      {
        number: '01',
        title: 'Historie je veřejná',
        body: 'Každý tip i jeho výsledek vidíte bez registrace. Nic se nemaže ani neupravuje.',
        link: 'Zobrazit historii',
      },
      {
        number: '02',
        title: 'Špatné období zůstává vidět',
        body: 'Největší propad a nejdelší sérii proher ukazujeme vedle zisku, ne až na vyžádání.',
        link: 'Jak to počítáme',
      },
      {
        number: '03',
        title: 'Neprodáváme sázky',
        body: 'Nemáme partnerské odkazy na sázkové kanceláře a nikoho k sázení nenutíme.',
        link: 'Metodika a pravidla',
      },
    ],
  },

  finalCta: {
    title: ['Podívejte se na', 'celou historii'],
    lead: (since: string) =>
      `Každý tip od ${since}, i ty prohrané, bez registrace a bez plateb.`,
    button: 'Zobrazit historii',
  },

  footer: {
    disclaimer:
      'Hazardní hra může způsobit závislost. Máte pocit, že ztrácíte kontrolu? Pomoc najdete na stránce Pomoc při problémech s hazardem.',
    navLabel: 'Patička',
    nav: ['Metodika', 'Ceník', 'Kontakt', 'Podmínky', 'Ochrana soukromí'],
    operatorPlaceholder:
      'Provozovatel: [jméno provozovatele], IČO [doplní se], [adresa], kontakt [e-mail]. Údaje doplní SC-015.',
    copyright: '© 2026 Sázej chytře',
  },
} as const

/** Re-exported so the copy test can assert where NBSP is required. */
export { NBSP }
