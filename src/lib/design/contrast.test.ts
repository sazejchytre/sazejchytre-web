/**
 * The V3 palette, fonts and primitives (D-005), checked rather than asserted.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THREE SOURCES THAT MUST AGREE
 *
 *   docs/DESIGN.md   the approved token table
 *   tokens.ts        the same values as data, which this file can measure
 *   globals.css      what the browser actually reads, under both themes
 *
 * A value changed in one place and not the others is a failing test.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * CONTRAST IS MEASURED IN BOTH THEMES, AND FAILURES ARE PINNED
 *
 * Every text token on every surface, every result badge on its tint over
 * the surfaces it sits on, every filled pair, the focus outline, the control
 * outline. A pair below its threshold is listed in `CONTRAST_FINDINGS` with
 * its measurement and reported to the owner; the list is empty now that the
 * two earlier ones were fixed (`APPROVED_TOKEN_ADJUSTMENTS`). This file fails
 * if a finding stops measuring what is written, or if a failing placement is
 * missing from the list.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import {
  AA_NON_TEXT,
  AA_NORMAL_TEXT,
  composite,
  contrastRatio,
  parseColour,
  parseHex,
  ratio,
  relativeLuminance,
} from './contrast.ts'
import {
  ARCHIVO_FILES,
  BADGE_PAIRS,
  BADGE_SURFACES,
  CONSTANTS,
  APPROVED_TOKEN_ADJUSTMENTS,
  CONTRAST_FINDINGS,
  DESIGN_TABLE_TOKENS,
  EFFECTS,
  FILLED_PAIRS,
  FOCUS_SURFACES,
  LAYOUT,
  LEGACY_UTILITIES,
  NAV_DIM_OPACITY,
  OUTLINE_SURFACES,
  PALETTE,
  RADII,
  SURFACES,
  TEXT_TOKENS,
  type ContrastFinding,
  type ThemeMode,
} from './tokens.ts'
import { cs } from '../../i18n/messages/cs.ts'

const THEMES: readonly ThemeMode[] = ['dark', 'light']

const read = (relative: string): string =>
  readFileSync(path.join(process.cwd(), relative), 'utf8')

/** Block and line comments out, so a comment cannot satisfy an assertion. */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** A palette or constant colour by name, for one theme. */
const colour = (theme: ThemeMode, name: string): string => {
  const palette = PALETTE[theme] as Record<string, string>
  const value = palette[name] ?? (CONSTANTS as Record<string, string>)[name]

  assert.ok(value, `no colour called ${name}`)

  return value
}

const effect = (theme: ThemeMode, name: string): string => {
  const value = (EFFECTS[theme] as Record<string, string>)[name]

  assert.ok(value, `no effect called ${name}`)

  return value
}

/** `rgba(r,g,b,a)` from an opaque hex. */
const withAlpha = (hex: string, alpha: number): string => {
  const { r, g, b } = parseHex(hex)

  return `rgba(${String(r)},${String(g)},${String(b)},${String(alpha)})`
}

/* -------------------------------------------------------------------------- */
/* Arithmetic                                                                 */
/* -------------------------------------------------------------------------- */

describe('contrast arithmetic', () => {
  it('anchors on the two values everyone can check', () => {
    assert.equal(ratio('#000000', '#ffffff'), 21)
    assert.equal(ratio('#4FE3A1', '#4FE3A1'), 1)
  })

  it('is symmetric in its arguments', () => {
    assert.equal(
      contrastRatio('#0A0C0B', '#F2F4F1'),
      contrastRatio('#F2F4F1', '#0A0C0B'),
    )
  })

  it('linearises the channels rather than averaging the encoded values', () => {
    const midGrey = relativeLuminance(parseHex('#808080'))

    assert.ok(midGrey > 0.21 && midGrey < 0.22, String(midGrey))
  })

  it('accepts shorthand hex and refuses anything else', () => {
    assert.deepEqual(parseHex('#fff'), { r: 255, g: 255, b: 255 })

    for (const bad of ['', '#gg0000', '#12345', 'rgb(0,0,0)', '#1234567']) {
      assert.throws(() => parseHex(bad), RangeError, `accepted ${bad}`)
    }
  })

  it('parses the artifact rgba() values and refuses out-of-range channels', () => {
    assert.deepEqual(parseColour('rgba(79,227,161,0.12)'), {
      r: 79,
      g: 227,
      b: 161,
      a: 0.12,
    })
    assert.throws(() => parseColour('rgba(300,0,0,0.5)'), RangeError)
    assert.throws(() => parseColour('hsl(0 0% 0%)'), RangeError)
  })

  it('composites a tint over a surface the way a browser does', () => {
    assert.equal(composite('rgba(0,0,0,0)', '#123456'), '#123456')
    assert.equal(composite('rgba(255,255,255,1)', '#000000'), '#ffffff')
    assert.equal(composite('rgba(255,255,255,0.5)', '#000000'), '#808080')
  })
})

/* -------------------------------------------------------------------------- */
/* DESIGN.md, tokens.ts and globals.css agree                                 */
/* -------------------------------------------------------------------------- */

describe('tokens.ts is the DESIGN.md token table', () => {
  const design = read('docs/DESIGN.md')
  const rows = [
    ...design.matchAll(
      /^\|\s*`([a-z]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|$/gm,
    ),
  ].map((match) => ({
    name: match[1] as string,
    dark: match[2] as string,
    light: match[3] as string,
  }))

  it('finds the table, or this block is vacuous', () => {
    assert.equal(rows.length, DESIGN_TABLE_TOKENS.length)
  })

  it('lists the same tokens in the same order', () => {
    assert.deepEqual(
      rows.map((row) => row.name),
      [...DESIGN_TABLE_TOKENS],
    )
  })

  const valueOf = (theme: ThemeMode, token: string): string | undefined =>
    (PALETTE[theme] as Record<string, string>)[token] ??
    (EFFECTS[theme] as Record<string, string>)[token]

  /*
   * Exactly one difference from the table is allowed per approved
   * adjustment, and only while the table still carries the value the
   * adjustment replaced. Once the documentation owner writes the new value
   * into DESIGN.md the row simply matches, so that documentation-only change
   * passes too. Any other difference fails, in either state.
   */
  for (const row of rows) {
    it(`${row.name}: dark and light values are the table's, or an approved adjustment of it`, () => {
      for (const theme of THEMES) {
        const value = valueOf(theme, row.name)

        if (value === row[theme]) continue

        const entry = APPROVED_TOKEN_ADJUSTMENTS.find(
          (candidate) =>
            candidate.theme === theme && candidate.token === row.name,
        )

        assert.ok(
          entry !== undefined &&
            entry.designValue === row[theme] &&
            entry.value === value,
          `${theme} ${row.name}: ${String(value)} vs table ${String(row[theme])}`,
        )
      }
    })
  }

  it('the approved adjustments are exactly the two the owner approved on 2026-11-30', () => {
    // Adding a third entry is a new design decision, not a code change.
    assert.deepEqual(
      APPROVED_TOKEN_ADJUSTMENTS.map((entry) => ({ ...entry })),
      [
        {
          theme: 'light',
          token: 'input',
          designValue: '#8A938D',
          value: '#88918B',
        },
        {
          theme: 'light',
          token: 'pend',
          designValue: '#8A5F00',
          value: '#865C00',
        },
      ],
    )
  })

  for (const entry of APPROVED_TOKEN_ADJUSTMENTS) {
    it(`${entry.theme} ${entry.token}: applied in tokens.ts, and the table holds its old or its new value`, () => {
      assert.equal(valueOf(entry.theme, entry.token), entry.value)

      const row = rows.find((candidate) => candidate.name === entry.token)

      assert.ok(row, `${entry.token} is missing from the DESIGN.md table`)
      assert.ok(
        ([entry.designValue, entry.value] as string[]).includes(
          row[entry.theme],
        ),
        `${entry.theme} ${entry.token}: table ${row[entry.theme]} is neither ${entry.designValue} nor ${entry.value}`,
      )
    })
  }

  it('carries the two demonstration banner constants', () => {
    assert.match(design, /`#F0B93B`/)
    assert.match(design, /`#1A1300`/)
    assert.equal(CONSTANTS['demo-banner-bg'], '#F0B93B')
    assert.equal(CONSTANTS['demo-banner-ink'], '#1A1300')
  })
})

/** The custom properties declared in the first block matching `selector`. */
const declarations = (
  css: string,
  selector: RegExp,
): Record<string, string> => {
  const match = selector.exec(css)

  assert.ok(match, `no block for ${String(selector)}`)

  const body = css.slice(
    match.index + match[0].length,
    css.indexOf('}', match.index),
  )

  return Object.fromEntries(
    [...body.matchAll(/--([a-z-]+):\s*([^;]+);/g)].map((entry) => [
      entry[1] as string,
      (entry[2] as string).trim(),
    ]),
  )
}

describe('globals.css declares exactly these tokens, switched by data-theme', () => {
  const css = stripComments(read('src/app/(frontend)/globals.css'))
  const blocks: Record<ThemeMode, Record<string, string>> = {
    dark: declarations(css, /:root,\s*:root\[data-theme='dark'\]\s*\{/),
    light: declarations(css, /:root\[data-theme='light'\]\s*\{/),
  }

  for (const theme of THEMES) {
    it(`${theme}: every token, verbatim, and nothing else`, () => {
      const expected = { ...PALETTE[theme], ...EFFECTS[theme] }

      assert.deepEqual(
        Object.keys(blocks[theme]).sort(),
        Object.keys(expected).sort(),
      )

      for (const [name, value] of Object.entries(expected)) {
        assert.equal(blocks[theme][name], value, `${theme} --${name}`)
      }
    })
  }

  it('makes dark the default: the dark block also applies to a bare :root', () => {
    assert.match(
      css,
      /:root,\s*:root\[data-theme='dark'\]\s*\{\s*color-scheme: dark;/,
    )
    assert.match(css, /:root\[data-theme='light'\]\s*\{\s*color-scheme: light;/)
  })

  it('declares the constants once, identical in both themes', () => {
    const constants = declarations(css, /:root\s*\{\s*--demo-banner-bg/)

    // The regex consumed the first property name; check the rest by value.
    assert.match(css, /--demo-banner-bg: #F0B93B;/)

    for (const [name, value] of Object.entries(CONSTANTS)) {
      if (name === 'demo-banner-bg') continue

      assert.equal(constants[name], value, name)
    }
  })

  it('never reads the system colour scheme (the toggle is manual)', () => {
    for (const file of [
      'src/app/(frontend)/globals.css',
      'src/app/(preview)/nahled/homepage/homepage.css',
    ]) {
      assert.equal(
        /prefers-color-scheme/.test(stripComments(read(file))),
        false,
        file,
      )
    }
  })

  it('wires every V3 colour utility to its own token', () => {
    for (const name of [
      ...Object.keys(PALETTE.dark),
      'winbg',
      'lossbg',
      'pendbg',
      'voidbg',
    ]) {
      if (name.startsWith('cta')) continue

      assert.match(
        css,
        new RegExp(`--color-${name}: var\\(--${name}\\);`),
        name,
      )
    }
  })

  it('resolves every older utility name to its V3 token', () => {
    for (const [legacy, token] of Object.entries(LEGACY_UTILITIES)) {
      assert.match(
        css,
        new RegExp(`--color-${legacy}: var\\(--${token}\\);`),
        `--color-${legacy}`,
      )
    }
  })

  it('declares no colour utility that does not point at a token', () => {
    const utilities = [...css.matchAll(/--color-([a-z-]+):\s*([^;]+);/g)]

    assert.ok(utilities.length > 0)

    for (const [, name, value] of utilities) {
      assert.match(
        value as string,
        /^var\(--[a-z-]+\)$/,
        `--color-${String(name)}`,
      )
    }
  })

  it('has no colour literal outside the token blocks', () => {
    const outside = css
      .replace(/:root,\s*:root\[data-theme='dark'\]\s*\{[^}]*\}/, '')
      .replace(/:root\[data-theme='light'\]\s*\{[^}]*\}/, '')
      .replace(/:root\s*\{\s*--demo-banner-bg[^}]*\}/, '')

    assert.deepEqual(outside.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g) ?? [], [])
  })

  it('declares every radius in RADII, and no other', () => {
    for (const [name, px] of Object.entries(RADII)) {
      assert.match(
        css,
        new RegExp(`--radius-${name}: ${String(px / 16)}rem;`),
        `--radius-${name}`,
      )
    }

    const allowed = new Set(
      Object.values(RADII).map((px) => `${String(px / 16)}rem`),
    )

    for (const [, value] of css.matchAll(/--radius-[a-z]+: ([^;]+);/g)) {
      assert.ok(allowed.has(value as string), `radius ${String(value)}`)
    }
  })

  it('has the two artifact shadows and nothing else (rule 43)', () => {
    assert.match(
      css,
      /@utility shadow-card \{\s*box-shadow: var\(--shadow\);\s*\}/,
    )
    assert.match(
      css,
      /@utility shadow-glow \{\s*box-shadow: var\(--glow\);\s*\}/,
    )
    assert.equal([...css.matchAll(/box-shadow:/g)].length, 2)
    assert.equal(/gradient\(|backdrop-filter|blur\(/.test(css), false)
  })

  it('puts the focus outline in --accent at a 2px offset, on :focus-visible', () => {
    assert.match(
      css,
      /:focus-visible \{\s*outline: 2px solid var\(--accent\);\s*outline-offset: 2px;\s*\}/,
    )
    assert.equal(/outline:\s*(none|0)\b/.test(css), false)
  })

  it('uses one container rule, min(1240px, 100% - 48px)', () => {
    assert.match(
      css,
      new RegExp(
        `--container: min\\(${String(LAYOUT.containerMax)}px, 100% - ${String(LAYOUT.containerGutterTotal)}px\\);`,
      ),
    )
  })

  it('names the artifact font stacks, with the generated fallbacks', () => {
    assert.match(css, /--font-display:\s*'Archivo', 'archivoLatin Fallback'/)
    assert.match(css, /--font-sans:\s*'Geist', 'geistLatin Fallback'/)
    assert.match(css, /--font-mono: 'Geist Mono'/)
  })
})

/* -------------------------------------------------------------------------- */
/* Contrast, both themes                                                      */
/* -------------------------------------------------------------------------- */

/** The background a finding is measured on. */
const findingBackground = (finding: ContrastFinding): string =>
  finding.tint
    ? composite(
        effect(finding.theme, finding.tint),
        colour(finding.theme, finding.bg),
      )
    : colour(finding.theme, finding.bg)

const isFinding = (
  theme: ThemeMode,
  fg: string,
  bg: string,
  tint?: string,
): boolean =>
  CONTRAST_FINDINGS.some(
    (finding) =>
      finding.theme === theme &&
      finding.fg === fg &&
      finding.bg === bg &&
      finding.tint === tint,
  )

describe('every text token reaches AA on every surface, in both themes', () => {
  for (const theme of THEMES) {
    for (const surface of SURFACES) {
      for (const fg of TEXT_TOKENS) {
        it(`${theme}: ${fg} on ${surface}`, () => {
          const value = ratio(colour(theme, fg), colour(theme, surface))

          assert.ok(value >= AA_NORMAL_TEXT, `${String(value)}:1`)
        })
      }
    }
  }

  it('dims the navigation to a colour that still reaches AA', () => {
    for (const theme of THEMES) {
      const dimmed = composite(
        withAlpha(colour(theme, 'ink'), NAV_DIM_OPACITY),
        colour(theme, 'bg'),
      )

      assert.ok(ratio(dimmed, colour(theme, 'bg')) >= AA_NORMAL_TEXT, theme)
    }
  })
})

describe('result badges: state colour on its tint, over each surface', () => {
  for (const theme of THEMES) {
    for (const surface of BADGE_SURFACES) {
      for (const pair of BADGE_PAIRS) {
        it(`${theme}: ${pair.fg} on ${pair.tint} over ${surface}`, () => {
          const background = composite(
            effect(theme, pair.tint),
            colour(theme, surface),
          )
          const value = ratio(colour(theme, pair.fg), background)

          assert.ok(value >= AA_NORMAL_TEXT, `${String(value)}:1`)
        })
      }
    }
  }

  it('lists every badge that fails on a hovered row (--raised) as a finding', () => {
    for (const theme of THEMES) {
      for (const pair of BADGE_PAIRS) {
        const background = composite(
          effect(theme, pair.tint),
          colour(theme, 'raised'),
        )
        const fails = ratio(colour(theme, pair.fg), background) < AA_NORMAL_TEXT

        assert.equal(
          isFinding(theme, pair.fg, 'raised', pair.tint),
          fails,
          `${theme} ${pair.fg}`,
        )
      }
    }
  })
})

describe('filled pairs', () => {
  for (const theme of THEMES) {
    for (const pair of FILLED_PAIRS) {
      it(`${theme}: ${pair.fg} on ${pair.bg} (${pair.note})`, () => {
        const value = ratio(colour(theme, pair.fg), colour(theme, pair.bg))

        assert.ok(value >= AA_NORMAL_TEXT, `${String(value)}:1`)
      })
    }
  }
})

describe('non-text: focus outline and control outline', () => {
  for (const theme of THEMES) {
    for (const surface of FOCUS_SURFACES) {
      it(`${theme}: the --accent focus outline on ${surface} reaches 3:1`, () => {
        const value = ratio(colour(theme, 'accent'), colour(theme, surface))

        assert.ok(value >= AA_NON_TEXT, `${String(value)}:1`)
      })
    }
  }

  it('lists every failing control-outline placement as a finding, and only those', () => {
    for (const theme of THEMES) {
      for (const surface of OUTLINE_SURFACES) {
        const fails =
          ratio(colour(theme, 'input'), colour(theme, surface)) < AA_NON_TEXT

        assert.equal(
          isFinding(theme, 'input', surface),
          fails,
          `${theme} input on ${surface}`,
        )
      }
    }
  })
})

describe('the pinned findings still measure what is written', () => {
  for (const finding of CONTRAST_FINDINGS) {
    const where = finding.tint
      ? `${finding.tint} over ${finding.bg}`
      : finding.bg

    it(`${finding.theme}: ${finding.fg} on ${where} = ${String(finding.measured)}:1`, () => {
      const value = ratio(
        colour(finding.theme, finding.fg),
        findingBackground(finding),
      )
      const threshold =
        finding.level === 'normal' ? AA_NORMAL_TEXT : AA_NON_TEXT

      assert.equal(value, finding.measured)
      assert.ok(value < threshold, 'no longer failing: remove the finding')
    })
  }
})

/* -------------------------------------------------------------------------- */
/* Fonts: Archivo is the static 800 face and nothing else                     */
/* -------------------------------------------------------------------------- */

type FontCall = {
  family: string | undefined
  faces: { path: string; weight: string; style: string }[]
  unicodeRange: string | undefined
  display: string | undefined
}

/** Every `localFont({ ... })` call in a source file, parsed. */
const localFontCalls = (source: string): FontCall[] =>
  source
    .split(/localFont\(\{/)
    .slice(1)
    .map((call) => {
      const body = call.slice(0, call.indexOf('\n})'))

      return {
        family: /prop: 'font-family', value: '([^']+)'/.exec(body)?.[1],
        faces: [
          ...body.matchAll(
            /path: '([^']+)',\s*weight: '([^']+)',\s*style: '([^']+)'/g,
          ),
        ].map((match) => ({
          path: match[1] as string,
          weight: match[2] as string,
          style: match[3] as string,
        })),
        unicodeRange: /prop: 'unicode-range',\s*value:\s*'([^']+)'/.exec(
          body,
        )?.[1],
        display: /display: '([^']+)'/.exec(body)?.[1],
      }
    })

/**
 * The policy, as a function so it can be tested against counter-examples:
 * every Archivo face is one of the approved static 800 subset files, each
 * subset is its own `@font-face` with its own `unicode-range`, and both
 * subsets are present. Returns the problems found.
 */
const archivoProblems = (calls: readonly FontCall[]): string[] => {
  const problems: string[] = []
  const archivo = calls.filter(
    (call) =>
      call.family === 'Archivo' ||
      call.faces.some((face) => /archivo/i.test(face.path)),
  )
  const paths = archivo.flatMap((call) => call.faces.map((face) => face.path))

  for (const call of archivo) {
    if (call.family !== 'Archivo')
      problems.push(`family ${String(call.family)}`)
    if (!call.unicodeRange) problems.push('a face without unicode-range')

    for (const face of call.faces) {
      if (face.weight !== '800') problems.push(`weight ${face.weight}`)
      if (face.style !== 'normal') problems.push(`style ${face.style}`)
      if (!ARCHIVO_FILES.some((file) => face.path.endsWith(file))) {
        problems.push(`file ${face.path}`)
      }
    }
  }

  for (const file of ARCHIVO_FILES) {
    if (!paths.some((p) => p.endsWith(file))) problems.push(`missing ${file}`)
  }

  const ranges = archivo.map((call) => call.unicodeRange)

  if (new Set(ranges).size !== ranges.length)
    problems.push('duplicate unicode-range')

  return problems
}

describe('fonts: self-hosted, swap, Archivo 800 static only', () => {
  const source = read('src/lib/design/fonts.ts')
  const calls = localFontCalls(source)

  it('finds the six subset declarations, or this block is vacuous', () => {
    assert.equal(calls.length, 6)
  })

  it('declares Archivo as the two static 800 subsets and nothing else', () => {
    assert.deepEqual(archivoProblems(calls), [])
  })

  it('accepts several unicode-range faces of the approved weight', () => {
    const subset = (file: string, range: string): FontCall => ({
      family: 'Archivo',
      faces: [{ path: `x/${file}`, weight: '800', style: 'normal' }],
      unicodeRange: range,
      display: 'swap',
    })

    assert.deepEqual(
      archivoProblems([
        subset(ARCHIVO_FILES[0], 'U+0000-00FF'),
        subset(ARCHIVO_FILES[1], 'U+0100-02BA'),
      ]),
      [],
    )
  })

  it('rejects another Archivo weight, the variable file, or a missing subset', () => {
    const base = (
      overrides: Partial<FontCall['faces'][number]>,
    ): FontCall[] => [
      {
        family: 'Archivo',
        faces: [
          { path: `x/${ARCHIVO_FILES[0]}`, weight: '800', style: 'normal' },
        ],
        unicodeRange: 'U+0000-00FF',
        display: 'swap',
      },
      {
        family: 'Archivo',
        faces: [
          {
            path: `x/${ARCHIVO_FILES[1]}`,
            weight: '800',
            style: 'normal',
            ...overrides,
          },
        ],
        unicodeRange: 'U+0100-02BA',
        display: 'swap',
      },
    ]

    assert.notDeepEqual(archivoProblems(base({ weight: '700' })), [])
    assert.notDeepEqual(
      archivoProblems(
        base({
          path: 'x/@fontsource-variable/archivo/files/archivo-latin-wght-normal.woff2',
        }),
      ),
      [],
    )
    assert.notDeepEqual(archivoProblems(base({ weight: '100 900' })), [])
    assert.notDeepEqual(archivoProblems(base({}).slice(0, 1)), [])
  })

  it('swaps every face and preloads only the latin subsets of Archivo and Geist', () => {
    for (const call of calls) assert.equal(call.display, 'swap')

    const preloads = [
      ...source.matchAll(
        /export const (\w+) = localFont\(\{[\s\S]*?preload: (true|false)/g,
      ),
    ]
      .filter((match) => match[2] === 'true')
      .map((match) => match[1])

    assert.deepEqual(preloads.sort(), [
      'archivoLatin',
      'archivoLatinExt',
      'geistLatin',
    ])
  })

  it('loads Geist and Geist Mono at 400, 500, 600 and 700 only', () => {
    for (const call of calls.filter((c) => c.family !== 'Archivo')) {
      assert.deepEqual(
        call.faces.map((face) => face.weight),
        ['400', '500', '600', '700'],
      )
    }
  })

  it('reads every file out of node_modules, and every file exists', () => {
    for (const call of calls) {
      for (const face of call.faces) {
        assert.match(
          face.path,
          /^\.\.\/\.\.\/\.\.\/node_modules\/@fontsource\//,
        )
        assert.ok(
          existsSync(path.join(process.cwd(), 'src/lib/design', face.path)),
          face.path,
        )
      }
    }
  })

  it('pins the font packages to exact versions, and drops next/font/google', () => {
    const manifest = JSON.parse(read('package.json')) as {
      dependencies: Record<string, string>
    }

    for (const name of [
      '@fontsource/archivo',
      '@fontsource/geist',
      '@fontsource/geist-mono',
    ]) {
      assert.match(manifest.dependencies[name] ?? '', /^\d+\.\d+\.\d+$/, name)
    }

    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)

        if (entry.isDirectory()) walk(full)
        else if (
          /\.(tsx?|css)$/.test(entry.name) &&
          readFileSync(full, 'utf8').includes('next/font/google')
        ) {
          offenders.push(full)
        }
      }
    }

    walk(path.join(process.cwd(), 'src'))
    assert.deepEqual(
      offenders.filter((file) => !file.endsWith('.test.ts')),
      [],
    )
  })
})

/* -------------------------------------------------------------------------- */
/* Primitives                                                                 */
/* -------------------------------------------------------------------------- */

describe('the primitives carry the artifact values and nothing generic', () => {
  const dir = path.join(process.cwd(), 'src/components/ui')
  const primitives = [
    'Button.tsx',
    'Card.tsx',
    'Input.tsx',
    'States.tsx',
    'ResultIndicator.tsx',
  ].map((name) => ({
    name,
    source: stripComments(readFileSync(path.join(dir, name), 'utf8')),
  }))

  for (const { name, source } of primitives) {
    it(`${name}: no motion, no gradient, no ad-hoc shadow or radius`, () => {
      assert.equal(/\btransition|animate-|duration-/.test(source), false)
      assert.equal(/gradient|backdrop-|blur/.test(source), false)
      assert.equal(/\bshadow-(?!card\b|glow\b)[a-z0-9[]/.test(source), false)
      assert.equal(
        /\brounded-(?!badge\b|button\b|input\b|tile\b|card\b|panel\b)[a-z0-9[]/.test(
          source,
        ),
        false,
      )
    })
  }

  it('Button: 44, 56 and 60px high, radius 10', () => {
    const source = primitives.find((p) => p.name === 'Button.tsx')?.source ?? ''

    assert.match(source, /md: 'h-11 /)
    assert.match(source, /lg: 'h-14 /)
    assert.match(source, /xl: 'h-15 /)
    assert.match(source, /rounded-button/)
    assert.equal(RADII.button, 10)
  })

  it('ResultIndicator: four badges, each on its own tint, with the artifact labels', () => {
    const source =
      primitives.find((p) => p.name === 'ResultIndicator.tsx')?.source ?? ''

    for (const [outcome, label, pair] of [
      ['WON', 'Výhra', BADGE_PAIRS[0]],
      ['LOST', 'Prohra', BADGE_PAIRS[1]],
      ['VOID', 'Vráceno', BADGE_PAIRS[3]],
      ['PENDING', 'Čeká', BADGE_PAIRS[2]],
    ] as const) {
      assert.match(
        source,
        new RegExp(
          `${outcome}: \\{ label: '${label}', classes: 'bg-${pair.tint} text-${pair.fg}' \\}`,
        ),
      )
    }

    assert.match(source, /h-7 /)
    assert.match(source, /rounded-badge/)
    assert.equal(
      [...source.matchAll(/<circle cx="12" cy="12" r="9" \/>/g)].length,
      4,
    )
  })

  it('Card: the three artifact radii and the two artifact shadows', () => {
    const source = primitives.find((p) => p.name === 'Card.tsx')?.source ?? ''

    for (const token of [
      'rounded-card',
      'rounded-panel',
      'rounded-tile',
      'shadow-card',
      'shadow-glow',
    ]) {
      assert.match(source, new RegExp(token))
    }
  })
})

/* -------------------------------------------------------------------------- */
/* global-error.tsx                                                           */
/* -------------------------------------------------------------------------- */

describe('global-error.tsx uses the dark palette, inline', () => {
  /**
   * It replaces the whole document when the root layout fails, so it cannot
   * rely on the stylesheet and styles itself with literal values. It shows
   * the default (dark) theme: no stored preference can be read without a
   * script. Every literal must be a dark palette value, and every pair it
   * draws must reach its threshold.
   */
  const source = read('src/app/global-error.tsx')
  const dark = PALETTE.dark
  const hexes = [...source.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) =>
    m[0].toUpperCase(),
  )
  const styleValue = (key: string): string[] =>
    [...source.matchAll(new RegExp(`\\b${key}: '(#[0-9a-fA-F]{6})'`, 'g'))].map(
      (m) => (m[1] as string).toUpperCase(),
    )

  it('contains hex literals, or this block is vacuous', () => {
    assert.ok(hexes.length >= 6)
  })

  it('uses only dark-palette values', () => {
    const allowed = new Set(Object.values(dark))

    for (const hex of hexes) assert.ok(allowed.has(hex as never), hex)
  })

  it('draws the page in --bg and --ink', () => {
    assert.ok(styleValue('backgroundColor').includes(dark.bg))
    assert.ok(styleValue('color').includes(dark.ink))
  })

  it('fills the retry button with --accent and writes on it in --onaccent', () => {
    assert.match(
      source,
      new RegExp(
        `backgroundColor: '${dark.accent}',\\s*color: '${dark.onaccent}'`,
      ),
    )
  })

  it('draws only text pairs that reach AA', () => {
    for (const fg of styleValue('color')) {
      const bg = fg === dark.onaccent ? dark.accent : dark.bg

      assert.ok(ratio(fg, bg) >= AA_NORMAL_TEXT, `${fg} on ${bg}`)
    }
  })

  it('outlines the home link in --input, which reaches 3:1 on --bg', () => {
    assert.match(source, new RegExp(`border: '1px solid ${dark.input}'`))
    assert.ok(ratio(dark.input, dark.bg) >= AA_NON_TEXT)
  })

  it('uses the button radius and sentence-case labels', () => {
    const radii = [...source.matchAll(/borderRadius: '([^']+)'/g)].map(
      (m) => m[1],
    )

    assert.ok(radii.length > 0)
    assert.deepEqual([...new Set(radii)], [`${String(RADII.button)}px`])
    assert.match(source, />\s*Zkusit znovu\s*</)
    assert.match(source, />\s*Na úvod\s*</)
  })

  it('has a document title and a language (WCAG 2.4.2, 3.1.1)', () => {
    const expected = `${cs.errors.serverError.metaTitle} · ${cs.common.brand}`

    assert.equal(expected, 'Chyba serveru · Sázej chytře')
    assert.ok(source.includes(`<title>${expected}</title>`))
    assert.match(source, /<html lang="cs-CZ">/)
  })

  it('still carries the help line, because every page must', () => {
    assert.match(source, /800\s?350\s?000/)
    assert.match(source, /18\+/)
    assert.match(source, /Nepřijímáme sázky/)
  })
})

/* -------------------------------------------------------------------------- */
/* The brand marks must not depend on a font                                  */
/* -------------------------------------------------------------------------- */

describe('the brand marks are outlines, not text', () => {
  const marks = read('src/components/brand/Marks.tsx')

  it('contains no text element and no font-family', () => {
    assert.equal(/<text[\s>]/.test(marks), false)
    assert.equal(/font-family/i.test(marks), false)
    assert.equal(/font-display|font-barlow|font-geist/.test(marks), false)
  })

  it('draws both marks as path data', () => {
    assert.equal((marks.match(/<path d="/g) ?? []).length, 2)
  })

  it('inherits colour instead of hard-coding one', () => {
    assert.match(marks, /fill="currentColor"/)
    assert.equal(/fill="#/.test(marks), false)
  })

  it('carries an accessible name from the caller, not a hard-coded string', () => {
    assert.match(marks, /aria-label=\{label\}/)
    assert.match(marks, /role="img"/)
    assert.equal(marks.includes('aria-label="Sázej'), false)
  })
})
