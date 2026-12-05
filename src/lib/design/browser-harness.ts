/**
 * TEST SUPPORT: renders the V3 preview page as a static document and runs a
 * measurement against it in a real, headless Chromium. Used by the layout
 * tests of the preview route; nothing in the application imports it.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHAT IS RENDERED
 *
 * The page body (`HomepageV3` with the synthetic fixture), server-rendered
 * as the route renders it, with the stylesheets the route uses: `globals.css`
 * compiled by the installed Tailwind for exactly the classes in the markup,
 * `homepage.css`, and (unless asked for fallback fonts) the self-hosted font
 * files declared in `fonts.ts`. The page sits in an iframe whose width is set
 * to each viewport in turn, so media and container queries answer to that
 * width. Scrollbars are switched off in the frame; a classic scrollbar is
 * reproduced by taking `SCROLLBAR` px from the layout width, the same on
 * every platform.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE BROWSER
 *
 * Driven over its DevTools pipe (two extra file descriptors): no dependency,
 * no network port, and the measurement is awaited rather than guessed at
 * with a time budget. Needs Chrome, Chromium or Edge: `CHROME_BIN` or
 * `CHROME_PATH` if set, otherwise the usual install locations (see
 * docs/TESTING.md). A missing browser throws: a check that skips itself is a
 * check that silently stops running.
 */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'

import { compile } from 'tailwindcss'

const ROOT = process.cwd()
const require = createRequire(import.meta.url)
const read = (relative: string): string =>
  readFileSync(path.join(ROOT, relative), 'utf8')

/** Width a simulated classic scrollbar takes from the layout. */
export const SCROLLBAR = 17

/* -------------------------------------------------------------------------- */
/* The page under test                                                        */
/* -------------------------------------------------------------------------- */

/** `HomepageV3` with the synthetic fixture. */
const PREVIEW_SCRIPT = `
    import { renderToStaticMarkup } from 'react-dom/server'
    import { createElement } from 'react'
    import { HomepageV3 } from './src/app/(preview)/nahled/homepage/HomepageV3.tsx'
    import { DEMO_DATASET } from './src/lib/design/demo/fixture.ts'
    process.stdout.write(
      renderToStaticMarkup(createElement(HomepageV3, { data: DEMO_DATASET })),
    )
  `

/** What a child process needs from this machine to start at all. */
const SYSTEM_VARIABLES =
  /^(?:path|systemroot|temp|tmp|tmpdir|home|userprofile)$/i

/**
 * Runs a script that writes static HTML, and returns that HTML.
 *
 * A component that reads the server environment needs one. Pass it as `env`:
 * the script then sees exactly those variables and nothing else from the shell
 * the tests run in, so the result is the same on every machine.
 */
export const renderMarkup = (
  script: string,
  env?: Readonly<Record<string, string>>,
): string => {
  const system = Object.entries(process.env).filter(([name]) =>
    SYSTEM_VARIABLES.test(name),
  )

  return execFileSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      ...(env && {
        env: { ...Object.fromEntries(system), ...env } as NodeJS.ProcessEnv,
      }),
    },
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

      if (!family || !range) {
        throw new Error('a font call without family or unicode-range')
      }

      return [...body.matchAll(/path: '([^']+)',\s*weight: '(\d+)'/g)].map(
        (match) => {
          const file = path.join(ROOT, 'src/lib/design', match[1] as string)
          const data = readFileSync(file).toString('base64')

          return `@font-face{font-family:'${family}';font-style:normal;font-weight:${match[2] as string};font-display:block;src:url(data:font/woff2;base64,${data}) format('woff2');unicode-range:${range}}`
        },
      )
    })

  if (faces.length !== 18) {
    throw new Error(
      `expected 2 Archivo and 16 Geist faces, got ${faces.length}`,
    )
  }

  return faces.join('\n')
}

/**
 * The whole preview page as one document. Without `webFonts` the browser
 * draws the fallback stacks, as when the font files fail to load.
 */
export const previewDocument = async ({
  webFonts = true,
}: { webFonts?: boolean } = {}): Promise<string> =>
  pageDocument(renderMarkup(PREVIEW_SCRIPT), {
    webFonts,
    css: read('src/app/(preview)/nahled/homepage/homepage.css'),
  })

/** Any markup as one document, with `globals.css` and then `css`. */
export const pageDocument = async (
  markup: string,
  { webFonts = true, css = '' }: { webFonts?: boolean; css?: string } = {},
): Promise<string> => {
  const styles = [webFonts ? fontFaces() : '', await compileStyles(markup), css]

  return [
    '<!doctype html><html lang="cs" data-theme="dark"><head><meta charset="utf-8">',
    ...styles.map((css) => `<style>${css}</style>`),
    `</head><body>${markup}</body></html>`,
  ].join('')
}

/* -------------------------------------------------------------------------- */
/* In-page helpers                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Runs before a measurement body. Defines `frame`, `doc`, `win`, `fonts`
 * (which self-hosted families loaded) and the helpers `boxes`, `textNodes`,
 * `screenReaderOnly` and `setViewport(width, theme, scrollbar)`, which
 * returns the right edge of the usable viewport.
 */
const PRELUDE = String.raw`
const frame = document.createElement('iframe')
frame.style.cssText = 'display:block;border:0;width:390px;height:800px'
document.body.style.margin = '0'
await new Promise((resolve) => {
  frame.onload = resolve
  frame.srcdoc = PAGE
  document.body.append(frame)
})
const doc = frame.contentDocument
const win = frame.contentWindow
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
    if (win.getComputedStyle(el).clipPath.startsWith('inset(50%')) return true
  }
  return false
}
const setViewport = (width, theme, scrollbar) => {
  frame.style.width = width + 'px'
  frame.getBoundingClientRect()
  const root = doc.documentElement
  root.dataset.theme = theme
  root.style.overflow = 'hidden'
  root.style.paddingRight = scrollbar ? SCROLLBAR + 'px' : ''
  root.getBoundingClientRect()
  return root.clientWidth - (scrollbar ? SCROLLBAR : 0)
}
`

/* -------------------------------------------------------------------------- */
/* The browser                                                                */
/* -------------------------------------------------------------------------- */

export const findBrowser = (): string => {
  // An explicit choice is used or refused, never silently replaced.
  for (const name of ['CHROME_BIN', 'CHROME_PATH'] as const) {
    const chosen = process.env[name]

    if (!chosen) continue
    if (!existsSync(chosen)) {
      throw new Error(`${name} points to a file that does not exist: ${chosen}`)
    }

    return chosen
  }

  const programs = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter((value): value is string => Boolean(value))
  const candidates = [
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
  const found = candidates.find((file) => existsSync(file))

  if (!found) {
    throw new Error(
      'No Chrome, Chromium or Edge found. Set CHROME_BIN to a Chromium-based browser.',
    )
  }

  return found
}

/** Runs one expression in a fresh headless browser and returns its value. */
const evaluateInBrowser = async (expression: string): Promise<unknown> => {
  const executable = findBrowser()
  const profile = mkdtempSync(path.join(os.tmpdir(), 'sc-browser-'))
  const browser = spawn(
    executable,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      // CI containers restrict the namespaces the sandbox needs. Nothing but
      // the document written by this module is ever loaded.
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

  // A hang guard, generous for slow CI runners.
  const timer = setTimeout(() => {
    failAll(new Error('the browser did not answer within 180 seconds'))
  }, 180_000)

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

    if (exceptionDetails) {
      throw new Error(
        exceptionDetails.exception?.description ?? 'the measurement threw',
      )
    }

    return result.value
  } finally {
    clearTimeout(timer)
    browser.kill()
    await exited
    // The profile can stay locked for a moment after the process is gone.
    rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
  }
}

/**
 * Loads `page` in the frame and runs `body`, the statements of an async
 * function that may use the helpers above and each of `constants`, and
 * returns what it returns.
 */
export const measureInBrowser = async <T>(
  page: string,
  constants: Record<string, unknown>,
  body: string,
): Promise<T> => {
  const declarations = Object.entries({ PAGE: page, SCROLLBAR, ...constants })
    .map(([name, value]) => `const ${name} = ${JSON.stringify(value)}`)
    .join('\n')

  return (await evaluateInBrowser(`(async () => {
${declarations}
${PRELUDE}
${body}
})()`)) as T
}
