/**
 * The V3 design tokens (D-005), as data a test can measure.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * SOURCE
 *
 * The approved V3 artifact, copied verbatim; the same table is in
 * `docs/DESIGN.md`. `contrast.test.ts` asserts three things about them:
 * that this file equals the DESIGN.md table, that `globals.css` declares
 * exactly these values under both theme selectors, and that every text pair
 * the design draws reaches WCAG AA in both themes.
 *
 * The values are approved. If a pair does not reach AA, the colour is NOT
 * changed here on our own: the measurement is pinned in `CONTRAST_FINDINGS`
 * and reported to the owner. The two that were pinned have been fixed with
 * the owner's approval, see `APPROVED_TOKEN_ADJUSTMENTS`.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * NAMES
 *
 * The artifact's own names (`--bg`, `--surface`, `--ink`, …) are the custom
 * properties. Pages outside SC-005 still write the older semantic utility
 * names (`bg-surface-page`, `text-ink-muted`, …); `LEGACY_UTILITIES` maps
 * each of those onto a V3 token so they keep rendering, now in V3 colours.
 */

export type ThemeMode = 'dark' | 'light'

/** Opaque colours, by theme. Hex, verbatim from the artifact. */
export const PALETTE = {
  dark: {
    bg: '#0A0C0B',
    surface: '#111513',
    raised: '#181D1A',
    border: '#232A26',
    input: '#5A665F',
    ink: '#F2F4F1',
    muted: '#9AA39E',
    accent: '#4FE3A1',
    onaccent: '#04130C',
    win: '#4FE3A1',
    loss: '#FF6B5C',
    pend: '#F0B93B',
    void: '#8E9892',
    ctabg: '#0A0C0B',
    ctaink: '#F2F4F1',
    ctamuted: '#9AA39E',
  },
  light: {
    bg: '#F6F7F4',
    surface: '#FFFFFF',
    raised: '#EEF1EC',
    border: '#DCE1DD',
    input: '#88918B',
    ink: '#101412',
    muted: '#5B635E',
    accent: '#0F7A4D',
    onaccent: '#FFFFFF',
    win: '#14733F',
    loss: '#B42318',
    pend: '#865C00',
    void: '#5B635E',
    ctabg: '#0E1512',
    ctaink: '#F2F4F1',
    ctamuted: '#A7B0AB',
  },
} as const satisfies Record<ThemeMode, Record<string, string>>

/** Translucent tokens and effects, by theme. Verbatim strings. */
export const EFFECTS = {
  dark: {
    winbg: 'rgba(79,227,161,0.12)',
    lossbg: 'rgba(255,107,92,0.12)',
    pendbg: 'rgba(240,185,59,0.12)',
    voidbg: 'rgba(142,152,146,0.14)',
    glow: '0 0 56px -14px rgba(79,227,161,0.30)',
    heroglow: 'rgba(79,227,161,0.10)',
    grid: 'rgba(255,255,255,0.035)',
    ctaglow: 'rgba(79,227,161,0.14)',
    shadow: 'none',
    areafill: 'rgba(79,227,161,0.10)',
  },
  light: {
    winbg: 'rgba(20,115,63,0.10)',
    lossbg: 'rgba(180,35,24,0.08)',
    pendbg: 'rgba(138,95,0,0.10)',
    voidbg: 'rgba(91,99,94,0.10)',
    glow: 'none',
    heroglow: 'rgba(15,122,77,0.0)',
    grid: 'rgba(16,20,18,0.05)',
    ctaglow: 'rgba(79,227,161,0.16)',
    shadow: '0 1px 2px rgba(16,20,18,0.04)',
    areafill: 'rgba(15,122,77,0.08)',
  },
} as const satisfies Record<ThemeMode, Record<string, string>>

/**
 * Constants outside the themed set, identical in both themes.
 *
 * The demonstration banner pair is listed in DESIGN.md. The final call to
 * action is dark in both themes and the artifact writes its accent and its
 * button as literals there, so they are constants too.
 */
export const CONSTANTS = {
  'demo-banner-bg': '#F0B93B',
  'demo-banner-ink': '#1A1300',
  'cta-accent': '#4FE3A1',
  'cta-onaccent': '#04130C',
} as const

export type ColourToken = keyof (typeof PALETTE)['dark']
export type EffectToken = keyof (typeof EFFECTS)['dark']

/** Every token name the DESIGN.md table lists, in its order. */
export const DESIGN_TABLE_TOKENS = [
  'bg',
  'surface',
  'raised',
  'border',
  'input',
  'ink',
  'muted',
  'accent',
  'onaccent',
  'win',
  'loss',
  'pend',
  'void',
  'winbg',
  'lossbg',
  'pendbg',
  'voidbg',
  'glow',
  'heroglow',
  'grid',
  'ctabg',
  'ctaink',
  'ctamuted',
  'ctaglow',
  'shadow',
  'areafill',
] as const

/* -------------------------------------------------------------------------- */
/* Contrast rules                                                             */
/* -------------------------------------------------------------------------- */

/** The three surfaces text is drawn on in the design. */
export const SURFACES = ['bg', 'surface', 'raised'] as const
export type Surface = (typeof SURFACES)[number]

/** Every text colour the design uses on those surfaces. */
export const TEXT_TOKENS = [
  'ink',
  'muted',
  'accent',
  'win',
  'loss',
  'pend',
  'void',
] as const

/**
 * Result badges: state colour on its own tint, the tint composited over the
 * surface the badge sits on. Badges sit on `surface` (the results table,
 * the dashboard's ROI badge, the free-tip card) and on `bg` (the mobile row
 * list). The hovered desktop table row is `raised`; that placement is a
 * finding below.
 */
export const BADGE_PAIRS = [
  { fg: 'win', tint: 'winbg' },
  { fg: 'loss', tint: 'lossbg' },
  { fg: 'pend', tint: 'pendbg' },
  { fg: 'void', tint: 'voidbg' },
] as const

export const BADGE_SURFACES = ['bg', 'surface'] as const

/** Text bound to one fill. */
export const FILLED_PAIRS: readonly {
  fg: string
  bg: string
  note: string
}[] = [
  { fg: 'onaccent', bg: 'accent', note: 'primary button, logo tile' },
  { fg: 'ctaink', bg: 'ctabg', note: 'final call to action heading' },
  { fg: 'ctamuted', bg: 'ctabg', note: 'final call to action paragraph' },
  { fg: 'cta-accent', bg: 'ctabg', note: 'final call to action accent line' },
  { fg: 'cta-onaccent', bg: 'cta-accent', note: 'final call to action button' },
  { fg: 'demo-banner-ink', bg: 'demo-banner-bg', note: 'demonstration banner' },
]

/**
 * The navigation draws every item but the first in `--ink` at this opacity
 * (handoff 6.2), so the effective colour is `--ink` composited over `--bg`.
 */
export const NAV_DIM_OPACITY = 0.72

/**
 * Non-text pairs that must reach 3:1 (WCAG 1.4.11): the focus outline in
 * `--accent` against every surface it can sit on, the final call to action
 * included, because that section is dark in both themes.
 */
export const FOCUS_SURFACES = ['bg', 'surface', 'raised', 'ctabg'] as const

/**
 * Where `--input` draws a control outline: the theme toggle, the hamburger
 * and the 18+ badge on `bg`; the secondary buttons on `bg` and `surface`;
 * the free-tip chips on `surface`.
 */
export const OUTLINE_SURFACES = ['bg', 'surface'] as const

/**
 * Measured placements below a threshold, reported to the owner rather than
 * fixed, because the colours are approved. Pinned so a palette change
 * re-opens them: the test asserts each still measures what is written here,
 * and that every failing placement is listed.
 *
 * When `tint` is set, the background is that tint composited over `bg`.
 */
export type ContrastFinding = {
  theme: ThemeMode
  level: 'normal' | 'non-text'
  fg: ColourToken
  bg: ColourToken
  tint?: EffectToken
  measured: number
  note: string
}

export const CONTRAST_FINDINGS: readonly ContrastFinding[] = []

/**
 * Two light-theme values moved from the DESIGN.md table by the smallest step
 * that reaches WCAG AA, approved by the owner on 2026-11-30 (the findings
 * this branch first pinned). No other token moved and nothing was redrawn.
 *
 * - `input` `#8A938D` to `#88918B`: the control outline on `--bg` measured
 *   2.94:1, now 3.02:1 (3.25:1 on `--surface`), against the 3:1 the
 *   non-text rule asks for.
 * - `pend` `#8A5F00` to `#865C00`: the pending badge on its tint over the
 *   hovered table row (`--raised`) measured 4.34:1, now 4.56:1, against 4.5:1.
 *   The tint `pendbg` keeps its approved value.
 *
 * `docs/DESIGN.md` may list either `designValue` (before the documentation
 * owner updates it) or `value` (after). The table test accepts exactly those
 * two states for exactly these two tokens, so the documentation-only update
 * passes without a code change, and rejects every other difference. Once the
 * table carries both new values, this list may be emptied in a later code
 * change; nothing forces it.
 */
export const APPROVED_TOKEN_ADJUSTMENTS = [
  { theme: 'light', token: 'input', designValue: '#8A938D', value: '#88918B' },
  { theme: 'light', token: 'pend', designValue: '#8A5F00', value: '#865C00' },
] as const

/* -------------------------------------------------------------------------- */
/* Older utility names, kept working                                          */
/* -------------------------------------------------------------------------- */

/**
 * Utility names written by pages outside SC-005, and the V3 token each now
 * resolves to. `globals.css` declares `--color-<name>: var(--<token>)` for
 * every entry; the test checks both directions.
 */
export const LEGACY_UTILITIES = {
  'surface-page': 'bg',
  'surface-raised': 'surface',
  'surface-accent': 'raised',
  'border-subtle': 'border',
  'border-strong': 'input',
  'ink-muted': 'muted',
  'ink-on-brand': 'onaccent',
  'ink-on-result': 'onaccent',
  brand: 'accent',
  'brand-text': 'accent',
  'result-win': 'win',
  'result-loss': 'loss',
  'result-pending': 'pend',
  'result-void': 'void',
} as const satisfies Record<string, ColourToken>

/* -------------------------------------------------------------------------- */
/* Geometry and type                                                          */
/* -------------------------------------------------------------------------- */

/** Radii the artifact uses (DESIGN.md rule 44). Nothing else exists. */
export const RADII = {
  badge: 6,
  button: 10,
  input: 10,
  tile: 12,
  card: 16,
  panel: 20,
} as const

export const LAYOUT = {
  /** `width: min(1240px, 100% - 48px)` everywhere. */
  containerMax: 1240,
  containerGutterTotal: 48,
  /** Responsive bands (D-005). */
  desktopMin: 1280,
  tabletMin: 768,
  /** Section padding: desktop, mobile. */
  sectionPadDesktop: 128,
  sectionPadMobile: 64,
} as const

/**
 * Archivo is loaded at weight 800 only, from these two static subset files.
 * `contrast.test.ts` reads `fonts.ts` and rejects any other Archivo file.
 */
export const ARCHIVO_FILES = [
  '@fontsource/archivo/files/archivo-latin-800-normal.woff2',
  '@fontsource/archivo/files/archivo-latin-ext-800-normal.woff2',
] as const
