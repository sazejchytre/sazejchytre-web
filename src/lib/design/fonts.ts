/**
 * The three typefaces of the approved V3 design (D-005), self-hosted.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHERE THE FILES COME FROM
 *
 * `@fontsource/archivo`, `@fontsource/geist` and `@fontsource/geist-mono`,
 * pinned to 5.3.0 in `package.json` (SIL Open Font License 1.1; each
 * package ships its `LICENSE`). These are byte for byte the files the V3
 * reference was rendered from, so the implementation and the reference use
 * the same outlines. `next/font/local` reads them out of `node_modules` at
 * build time and serves them from our own origin with hashed names: no
 * request to any third party, at build time or at runtime.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ONE FAMILY, TWO SUBSETS, TWO @font-face RULES PER WEIGHT
 *
 * Each subset file covers part of Unicode (latin, latin-ext) and Czech needs
 * both: á, é, í, ó, ú, ý are latin; č, ď, ě, ň, ř, š, ť, ů, ž are latin-ext.
 * `next/font/local` cannot give different `unicode-range` values to files of
 * one call, so each subset is its own call, and `declarations` sets the same
 * `font-family` on both, plus the subset's `unicode-range`. The browser then
 * sees one family and downloads a subset only when a page uses it.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ARCHIVO IS THE STATIC 800 FACE AND NOTHING ELSE
 *
 * The design uses Archivo only at 800. The variable file is a different
 * rendering (it changed pixels against the reference), and a 700 face would
 * silently change the one element the artifact declared at 700, so neither
 * may be added. `contrast.test.ts` reads this file and fails on any Archivo
 * face that is not one of the two static 800 subset files.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * NO LAYOUT SHIFT ON SWAP (DESIGN.md rule 23)
 *
 * `display: 'swap'` with a metric-adjusted Arial fallback for Archivo and
 * Geist, so the swap does not re-wrap a heading. Geist Mono falls back to a
 * monospace stack with the adjustment off: an Arial-based override would
 * stretch a proportional face. Line heights are fixed by the styles, so the
 * fallback's vertical metrics cannot move anything either.
 *
 * The family names are set in CSS (`--font-display`, `--font-sans`,
 * `--font-mono` in `globals.css`), exactly as the artifact names them.
 */
import localFont from 'next/font/local'

/* -------------------------------------------------------------------------- */
/* Archivo 800, display                                                       */
/* -------------------------------------------------------------------------- */

export const archivoLatin = localFont({
  src: [
    {
      path: '../../../node_modules/@fontsource/archivo/files/archivo-latin-800-normal.woff2',
      weight: '800',
      style: 'normal',
    },
  ],
  display: 'swap',
  preload: true,
  adjustFontFallback: 'Arial',
  variable: '--font-archivo-latin',
  declarations: [
    { prop: 'font-family', value: 'Archivo' },
    {
      prop: 'unicode-range',
      value:
        'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
    },
  ],
})

export const archivoLatinExt = localFont({
  src: [
    {
      path: '../../../node_modules/@fontsource/archivo/files/archivo-latin-ext-800-normal.woff2',
      weight: '800',
      style: 'normal',
    },
  ],
  display: 'swap',
  preload: true,
  adjustFontFallback: false,
  variable: '--font-archivo-latin-ext',
  declarations: [
    { prop: 'font-family', value: 'Archivo' },
    {
      prop: 'unicode-range',
      value:
        'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
    },
  ],
})

/* -------------------------------------------------------------------------- */
/* Geist 400 / 500 / 600 / 700, text                                          */
/* -------------------------------------------------------------------------- */

export const geistLatin = localFont({
  src: [
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-400-normal.woff2',
      weight: '400',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-500-normal.woff2',
      weight: '500',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-600-normal.woff2',
      weight: '600',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-700-normal.woff2',
      weight: '700',
      style: 'normal',
    },
  ],
  display: 'swap',
  // Not preloaded: with Archivo it would be six files competing with the
  // stylesheets the first paint waits for (SC-006, LCP 2.65 s to 2.02 s).
  preload: false,
  adjustFontFallback: 'Arial',
  variable: '--font-geist-latin',
  declarations: [
    { prop: 'font-family', value: 'Geist' },
    {
      prop: 'unicode-range',
      value:
        'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
    },
  ],
})

export const geistLatinExt = localFont({
  src: [
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-ext-400-normal.woff2',
      weight: '400',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-ext-500-normal.woff2',
      weight: '500',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-ext-600-normal.woff2',
      weight: '600',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist/files/geist-latin-ext-700-normal.woff2',
      weight: '700',
      style: 'normal',
    },
  ],
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  variable: '--font-geist-latin-ext',
  declarations: [
    { prop: 'font-family', value: 'Geist' },
    {
      prop: 'unicode-range',
      value:
        'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
    },
  ],
})

/* -------------------------------------------------------------------------- */
/* Geist Mono 400 / 500 / 600 / 700, labels and figures                       */
/* -------------------------------------------------------------------------- */

export const geistMonoLatin = localFont({
  src: [
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-400-normal.woff2',
      weight: '400',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-500-normal.woff2',
      weight: '500',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-600-normal.woff2',
      weight: '600',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-700-normal.woff2',
      weight: '700',
      style: 'normal',
    },
  ],
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  variable: '--font-geist-mono-latin',
  declarations: [
    { prop: 'font-family', value: 'Geist Mono' },
    {
      prop: 'unicode-range',
      value:
        'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
    },
  ],
})

export const geistMonoLatinExt = localFont({
  src: [
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-ext-400-normal.woff2',
      weight: '400',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-ext-500-normal.woff2',
      weight: '500',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-ext-600-normal.woff2',
      weight: '600',
      style: 'normal',
    },
    {
      path: '../../../node_modules/@fontsource/geist-mono/files/geist-mono-latin-ext-700-normal.woff2',
      weight: '700',
      style: 'normal',
    },
  ],
  display: 'swap',
  preload: false,
  adjustFontFallback: false,
  variable: '--font-geist-mono-latin-ext',
  declarations: [
    { prop: 'font-family', value: 'Geist Mono' },
    {
      prop: 'unicode-range',
      value:
        'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
    },
  ],
})

/**
 * Every font variable, for the `<html>` element of each root layout.
 *
 * Applying them is what makes Next emit the `@font-face` rules and the
 * preload links for the layout; the variables themselves are not used,
 * because the family names are written in `globals.css`.
 */
export const fontVariables = [
  archivoLatin,
  archivoLatinExt,
  geistLatin,
  geistLatinExt,
  geistMonoLatin,
  geistMonoLatinExt,
]
  .map((font) => font.variable)
  .join(' ')
