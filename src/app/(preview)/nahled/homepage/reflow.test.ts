/**
 * Reflow from 320px (DESIGN.md rule 18, WCAG 1.4.10), measured on rendered
 * text in a real browser.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY `scrollWidth` IS NOT ENOUGH
 *
 * `.v3` sets `overflow-x: clip`. A word that is wider than its column is then
 * cut off without producing a scrollbar, so `scrollWidth` still equals the
 * viewport and a "no horizontal scroll" check passes while letters are
 * missing. This file measures where the glyph boxes actually are: it takes a
 * `Range` over every text node and compares its rectangles with the column
 * and with the viewport.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT IS RENDERED
 *
 * The page body (`HomepageV3` with the synthetic fixture), server-rendered
 * as the route renders it, with the stylesheets the route uses: `globals.css`
 * compiled by the installed Tailwind for exactly the classes in the markup,
 * `homepage.css`, and the self-hosted font files declared in `fonts.ts`. It
 * runs in one headless Chromium inside an iframe whose width is set to each
 * viewport in turn, so media and container queries answer to that width.
 * Both themes. Scrollbars are switched off in the frame, so one pass has the
 * whole viewport and a second takes 17px from the layout width, the way a
 * classic scrollbar does, the same on every platform.
 *
 * The browser is driven over its DevTools pipe (two extra file descriptors):
 * no dependency, no network port, and the measurement is awaited rather than
 * guessed at with a time budget.
 *
 * The last check restores the 36px headline at 320px and expects the same
 * measurement to report it, so a measurement that cannot fail is caught.
 *
 * Needs Chrome, Chromium or Edge. The CI runner has Chrome; elsewhere set
 * `CHROME_BIN` if it is not in a usual place. A missing browser FAILS the
 * file: a check that skips itself is a check that silently stops running.
 */
import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'

import { compile } from 'tailwindcss'

import { COPY } from './copy.ts'

const ROOT = process.cwd()
const require = createRequire(import.meta.url)
const read = (relative: string): string =>
  readFileSync(path.join(ROOT, relative), 'utf8')

/** Every integer width of the narrow mobile band. */
const NARROW = Array.from({ length: 71 }, (_, i) => 320 + i)
/** Wider widths, to show that the rest of the layout is untouched. */
const WIDE = [480, 767, 768, 1024, 1280, 1440]
/** Below this column width the headline scales with it (homepage.css). */
const SCALES_BELOW_COLUMN = 320
const SCROLLBAR = 17

/* -------------------------------------------------------------------------- */
/* The page under test                                                        */
/* -------------------------------------------------------------------------- */

/** `HomepageV3` with the synthetic fixture, as static HTML. */
const renderMarkup = (): string => {
  const script = `
    import { renderToStaticMarkup } from 'react-dom/server'
    import { createElement } from 'react'
    import { HomepageV3 } from './src/app/(preview)/nahled/homepage/HomepageV3.tsx'
    import { DEMO_DATASET } from './src/lib/design/demo/fixture.ts'
    process.stdout.write(
      renderToStaticMarkup(createElement(HomepageV3, { data: DEMO_DATASET })),
    )
  `

  return execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
}

/** `globals.css`, compiled for the class names the markup uses. */
const compileStyles = async (markup: string): Promise<string> => {
  const candidates = [...markup.matchAll(/class="([^"]*)"/g)].flatMap((match) =>
    (match[1] as string).replaceAll('&amp;', '&').split(/\s+/),
  )
  const compiler = await compile(read('src/app/(frontend)/globals.css'), {
    base: ROOT,
    loadStylesheet: async (id: string, base: string) => {
      const file = require.resolve(
        id === 'tailwindcss' ? `${id}/index.css` : id,
      )

      return { path: file, base, content: readFileSync(file, 'utf8') }
    },
  })

  return compiler.build([...new Set(candidates)])
}

/** The faces `fonts.ts` declares, with the files inlined. */
const fontFaces = (): string => {
  const source = read('src/lib/design/fonts.ts')
  const faces = source
    .split(/localFont\(\{/)
    .slice(1)
    .flatMap((call) => {
      const body = call.slice(0, call.indexOf('\n})'))
      const family = /prop: 'font-family', value: '([^']+)'/.exec(body)?.[1]
      const range = /prop: 'unicode-range',\s*value:\s*'([^']+)'/.exec(
        body,
      )?.[1]

      assert.ok(family && range, 'a font call without family or unicode-range')

      return [...body.matchAll(/path: '([^']+)',\s*weight: '(\d+)'/g)].map(
        (match) => {
          const file = path.join(ROOT, 'src/lib/design', match[1] as string)
          const data = readFileSync(file).toString('base64')

          return `@font-face{font-family:'${family}';font-style:normal;font-weight:${match[2] as string};font-display:block;src:url(data:font/woff2;base64,${data}) format('woff2');unicode-range:${range}}`
        },
      )
    })

  assert.equal(faces.length, 18, 'expected 2 Archivo and 16 Geist faces')

  return faces.join('\n')
}

const pageDocument = async (): Promise<string> => {
  const markup = renderMarkup()
  const styles = [
    fontFaces(),
    await compileStyles(markup),
    read('src/app/(preview)/nahled/homepage/homepage.css'),
  ]

  return [
    '<!doctype html><html lang="cs" data-theme="dark"><head><meta charset="utf-8">',
    ...styles.map((css) => `<style>${css}</style>`),
    `</head><body>${markup}</body></html>`,
  ].join('')
}

/* -------------------------------------------------------------------------- */
/* The measurement, which runs in the browser                                 */
/* -------------------------------------------------------------------------- */

type Line = { text: string; boxes: number; left: number; right: number }
type Measurement = {
  width: number
  theme: string
  scrollbar: boolean
  innerWidth: number
  clientWidth: number
  /** Right edge of the usable viewport. */
  edge: number
  fontSize: number
  lineHeight: number
  column: { left: number; right: number }
  headline: string
  lines: Line[]
  /** Visible text that leaves the viewport, anywhere on the page. */
  outside: { text: string; left: number; right: number }[]
}
type Report = {
  fonts: Record<string, boolean>
  measurements: Measurement[]
  control: Measurement
}

const HARNESS = String.raw`
const frame = document.createElement('iframe')
  frame.style.cssText = 'display:block;border:0;width:390px;height:800px'
  document.body.style.margin = '0'
  await new Promise((resolve) => {
    frame.onload = resolve
    frame.srcdoc = PAGE
    document.body.append(frame)
  })
  const doc = frame.contentDocument
  const wanted = {
    archivo: ['800 36px Archivo', 'VÝSLEDKY NESCHOVÁVÁME ŠPATNÉ'],
    geist: ['400 16px Geist', 'Příliš žluťoučký kůň'],
    mono: ['500 13px "Geist Mono"', 'Příliš žluťoučký kůň'],
  }
  const fonts = {}
  for (const [name, [font, sample]] of Object.entries(wanted)) {
    const faces = await doc.fonts.load(font, sample)
    fonts[name] = faces.length > 0 && faces.every((f) => f.status === 'loaded')
  }
  await Promise.all([...doc.fonts].map((face) => face.load()))
  await doc.fonts.ready

  const boxes = (node) => {
    const range = doc.createRange()
    range.selectNodeContents(node)
    return [...range.getClientRects()].filter((r) => r.width > 0)
  }
  const textNodes = (root) => {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes = []
    while (walker.nextNode()) {
      if (walker.currentNode.textContent.trim()) nodes.push(walker.currentNode)
    }
    return nodes
  }
  // Text hidden from sight on purpose (skip link, table caption and header).
  const screenReaderOnly = (node) => {
    for (let el = node.parentElement; el; el = el.parentElement) {
      if (frame.contentWindow.getComputedStyle(el).clipPath.startsWith('inset(50%')) return true
    }
    return false
  }

  const measure = (width, theme, scrollbar) => {
    frame.style.width = width + 'px'
    frame.getBoundingClientRect()
    const root = doc.documentElement
    root.dataset.theme = theme
    root.style.overflow = 'hidden'
    root.style.paddingRight = scrollbar ? SCROLLBAR + 'px' : ''
    root.getBoundingClientRect()
    const edge = root.clientWidth - (scrollbar ? SCROLLBAR : 0)
    const h1 = doc.querySelector('.v3-h1')
    const style = frame.contentWindow.getComputedStyle(h1)
    const column = h1.closest('.v3-hero__text').getBoundingClientRect()
    const lines = textNodes(h1).map((node) => {
      const rects = boxes(node)
      return {
        text: node.textContent,
        boxes: new Set(rects.map((r) => Math.round(r.top))).size,
        left: Math.min(...rects.map((r) => r.left)),
        right: Math.max(...rects.map((r) => r.right)),
      }
    })
    const outside = textNodes(doc.querySelector('.v3'))
      .filter((node) => !screenReaderOnly(node))
      .flatMap((node) => boxes(node)
        .filter((r) => r.left < -0.5 || r.right > edge + 0.5)
        .map((r) => ({ text: node.textContent.slice(0, 40), left: r.left, right: r.right })))
    return {
      width, theme, scrollbar,
      innerWidth: frame.contentWindow.innerWidth,
      clientWidth: root.clientWidth,
      edge,
      fontSize: parseFloat(style.fontSize),
      lineHeight: parseFloat(style.lineHeight),
      column: { left: column.left, right: column.right },
      headline: h1.textContent,
      lines,
      outside,
    }
  }

  const measurements = []
  for (const theme of ['dark', 'light']) {
    for (const width of WIDTHS) {
      measurements.push(measure(width, theme, false))
      if (width <= 390) measurements.push(measure(width, theme, true))
    }
  }
  const undo = doc.createElement('style')
  undo.textContent = '.v3 .v3-h1{font-size:36px;line-height:38px}'
  doc.head.append(undo)
  return { fonts, measurements, control: measure(320, 'dark', false) }
`

/* -------------------------------------------------------------------------- */
/* The browser                                                                */
/* -------------------------------------------------------------------------- */

const findBrowser = (): string => {
  const programs = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter((value): value is string => Boolean(value))
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    ...programs.flatMap((base) => [
      path.join(base, 'Google/Chrome/Application/chrome.exe'),
      path.join(base, 'Microsoft/Edge/Application/msedge.exe'),
    ]),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  const found = candidates.find((file) => file && existsSync(file))

  assert.ok(
    found,
    'No Chrome, Chromium or Edge found. Set CHROME_BIN to a Chromium-based browser.',
  )

  return found
}

/** Runs one expression in a fresh headless browser and returns its value. */
const evaluateInBrowser = async (expression: string): Promise<unknown> => {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'sc-reflow-'))
  const browser = spawn(
    findBrowser(),
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      // CI containers restrict the namespaces the sandbox needs. Nothing but
      // the document written by this file is ever loaded.
      ...(process.platform === 'linux'
        ? ['--no-sandbox', '--disable-dev-shm-usage']
        : []),
      `--user-data-dir=${profile}`,
      '--remote-debugging-pipe',
      'about:blank',
    ],
    // The DevTools pipe: the browser reads commands on fd 3, answers on fd 4.
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  )
  const input = browser.stdio[3] as Writable
  const output = browser.stdio[4] as Readable
  const exited = once(browser, 'exit')
  const pending = new Map<
    number,
    { resolve: (value: never) => void; reject: (error: Error) => void }
  >()
  const failAll = (error: Error) => {
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  }
  let buffer = ''
  let lastId = 0

  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    const messages = (buffer + chunk).split('\0')

    buffer = messages.pop() as string

    for (const text of messages) {
      const message = JSON.parse(text) as {
        id?: number
        result?: unknown
        error?: { message: string }
      }
      const waiter = pending.get(message.id ?? -1)

      if (!waiter) continue

      pending.delete(message.id as number)
      if (message.error) waiter.reject(new Error(message.error.message))
      else waiter.resolve(message.result as never)
    }
  })
  input.on('error', failAll)
  browser.on('error', failAll)
  browser.on('exit', (code) => {
    failAll(new Error(`the browser exited early (code ${String(code)})`))
  })

  const send = <T>(
    method: string,
    params: object = {},
    sessionId?: string,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = ++lastId

      pending.set(id, { resolve, reject })
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`)
    })

  const timer = setTimeout(() => {
    failAll(new Error('the browser did not answer within 90 seconds'))
  }, 90_000)

  try {
    const { targetId } = await send<{ targetId: string }>(
      'Target.createTarget',
      { url: 'about:blank' },
    )
    const { sessionId } = await send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
    )
    const { result, exceptionDetails } = await send<{
      result: { value?: unknown }
      exceptionDetails?: { exception?: { description?: string } }
    }>(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    )

    assert.equal(
      exceptionDetails,
      undefined,
      exceptionDetails?.exception?.description,
    )

    return result.value
  } finally {
    clearTimeout(timer)
    browser.kill()
    await exited
    // The profile can stay locked for a moment after the process is gone.
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  }
}

const measureInBrowser = async (): Promise<Report> => {
  const literal = (value: unknown) => JSON.stringify(value)

  return (await evaluateInBrowser(`(async () => {
  const PAGE = ${literal(await pageDocument())}
  const WIDTHS = ${literal([...NARROW, ...WIDE])}
  const SCROLLBAR = ${String(SCROLLBAR)}
  ${HARNESS}
})()`)) as Report
}

/* -------------------------------------------------------------------------- */
/* The rules                                                                  */
/* -------------------------------------------------------------------------- */

const HEADLINE = COPY.hero.title.join('')
const TOLERANCE = 0.5

/** What is wrong with one measurement; empty when nothing is. */
const problems = (m: Measurement): string[] => {
  const found: string[] = []
  const where = `${String(m.width)}px ${m.theme}${m.scrollbar ? ' +scrollbar' : ''}`

  if (m.headline !== HEADLINE) found.push(`${where}: headline text changed`)
  if (m.lines.length !== COPY.hero.title.length) {
    found.push(`${where}: ${String(m.lines.length)} headline lines`)
  }

  for (const line of m.lines) {
    if (line.boxes !== 1) found.push(`${where}: "${line.text}" is broken`)
    if (
      line.left < m.column.left - TOLERANCE ||
      line.right > m.column.right + TOLERANCE
    ) {
      found.push(
        `${where}: "${line.text}" ends at ${line.right.toFixed(1)}, column ends at ${m.column.right.toFixed(1)}`,
      )
    }
    if (line.right > m.edge + TOLERANCE) {
      found.push(`${where}: "${line.text}" leaves the viewport`)
    }
  }

  for (const text of m.outside) {
    found.push(
      `${where}: text outside the viewport "${text.text}" (${text.right.toFixed(1)})`,
    )
  }

  return found
}

describe('the page reflows from 320px without losing text', () => {
  let report: Report
  let measurements: Measurement[] = []
  let narrow: Measurement[] = []

  before(async () => {
    report = await measureInBrowser()
    measurements = report.measurements
    narrow = measurements.filter((m) => m.width <= 390)
  })

  it('renders with the self-hosted fonts, at the widths asked for', () => {
    assert.deepEqual(report.fonts, { archivo: true, geist: true, mono: true })
    // 71 widths, two themes, with and without a scrollbar, plus the wide ones.
    assert.equal(narrow.length, NARROW.length * 4)
    assert.equal(measurements.length, narrow.length + WIDE.length * 2)

    for (const m of measurements) {
      assert.equal(m.innerWidth, m.width, 'the viewport was not resized')
      assert.equal(m.clientWidth, m.width, 'a real scrollbar took layout width')
    }
  })

  it('keeps every headline line whole and inside its column, 320 to 390px', () => {
    assert.deepEqual(narrow.flatMap(problems), [])
  })

  it('keeps every headline line whole and inside its column at wider widths', () => {
    // At 1280px and up the artifact's own text column is wider than the
    // container, by design; the headline is still checked against it.
    assert.deepEqual(
      measurements.filter((m) => m.width > 390).flatMap(problems),
      [],
    )
  })

  it('scales the headline only in a column under 320px, keeping 36/38', () => {
    for (const m of measurements) {
      const at = `${String(m.width)}px ${m.theme}${m.scrollbar ? ' +scrollbar' : ''}`
      const column = m.column.right - m.column.left

      if (m.width >= 1280) {
        assert.equal(m.fontSize, 80, at)
        assert.equal(m.lineHeight, 76, at)
      } else if (column >= SCALES_BELOW_COLUMN) {
        assert.equal(m.fontSize, 36, at)
        assert.equal(m.lineHeight, 38, at)
      } else {
        assert.ok(m.fontSize < 36 && m.fontSize >= 27, `${at} ${m.fontSize}`)
        assert.ok(Math.abs(m.lineHeight / m.fontSize - 38 / 36) < 0.01, at)
      }
    }
  })

  it('leaves 36/38 at 368px and up when nothing takes width from the column', () => {
    const untouched = measurements.filter(
      (m) => !m.scrollbar && m.width >= 368 && m.width < 1280,
    )

    assert.ok(untouched.length > 0)
    for (const m of untouched) assert.equal(m.fontSize, 36, String(m.width))
  })

  it('catches the clipped headline when the 36px size is restored at 320px', () => {
    const found = problems(report.control)

    assert.equal(report.control.fontSize, 36)
    assert.ok(
      found.some((problem) => problem.includes(COPY.hero.title[1])),
      `the measurement did not report the clipped word: ${found.join('; ')}`,
    )
  })
})
