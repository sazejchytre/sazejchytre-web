/**
 * The no-flash theme script (handoff 6.15), executed rather than read.
 *
 * `THEME_SCRIPT` runs in `<head>` before first paint. It is run here in a
 * sandbox against fake `localStorage` and `document` objects, so its
 * behaviour is tested, and its shape is pinned against the security rules
 * it has to live under: no `eval`, no `new Function`, no `style` writes, no
 * system preference, one job.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

import {
  DEFAULT_THEME,
  THEME_ATTRIBUTE,
  THEME_SCRIPT,
  THEME_STORAGE_KEY,
  isTheme,
  otherTheme,
} from './theme.ts'

/** Runs the script once, returning the attribute writes it made. */
const run = (stored: string | null | Error): Record<string, string> => {
  const writes: Record<string, string> = {}
  const sandbox = {
    localStorage: {
      getItem: (key: string) => {
        assert.equal(key, THEME_STORAGE_KEY)
        if (stored instanceof Error) throw stored

        return stored
      },
    },
    document: {
      documentElement: {
        setAttribute: (name: string, value: string) => {
          writes[name] = value
        },
      },
    },
  }

  vm.runInNewContext(THEME_SCRIPT, sandbox)

  return writes
}

describe('the theme script', () => {
  it('applies a stored light preference', () => {
    assert.deepEqual(run('light'), { [THEME_ATTRIBUTE]: 'light' })
  })

  it('applies a stored dark preference', () => {
    assert.deepEqual(run('dark'), { [THEME_ATTRIBUTE]: 'dark' })
  })

  it('leaves the server default alone when nothing is stored', () => {
    assert.deepEqual(run(null), {})
  })

  it('ignores a stored value that is not a theme', () => {
    for (const junk of ['', 'Light', 'auto', 'system', '<script>', 'dark ']) {
      assert.deepEqual(run(junk), {}, junk)
    }
  })

  it('survives storage that throws (disabled cookies, private mode)', () => {
    assert.deepEqual(run(new Error('SecurityError')), {})
  })

  it('sets one attribute and does nothing else', () => {
    assert.equal(
      /\beval\b|new Function|setTimeout|innerHTML/.test(THEME_SCRIPT),
      false,
    )
    assert.equal(
      /\.style\b|setProperty|className|classList/.test(THEME_SCRIPT),
      false,
    )
    assert.equal(/matchMedia|prefers-color-scheme/.test(THEME_SCRIPT), false)
    assert.equal(/\bon[a-z]+=/.test(THEME_SCRIPT), false)
    assert.ok(THEME_SCRIPT.length < 200, `${String(THEME_SCRIPT.length)} chars`)
  })
})

describe('theme helpers', () => {
  it('defaults to dark', () => {
    assert.equal(DEFAULT_THEME, 'dark')
  })

  it('recognises exactly the two themes', () => {
    assert.ok(isTheme('dark') && isTheme('light'))
    assert.equal(isTheme('auto'), false)
    assert.equal(isTheme(null), false)
  })

  it('toggles between them', () => {
    assert.equal(otherTheme('dark'), 'light')
    assert.equal(otherTheme('light'), 'dark')
  })
})

describe('the preview layout renders the script once, in <head>, with the dark default', () => {
  const layout = readFileSync(
    path.join(process.cwd(), 'src/app/(preview)/layout.tsx'),
    'utf8',
  )

  it('puts data-theme on <html> from the default', () => {
    assert.match(layout, /<html[\s\S]*?data-theme=\{DEFAULT_THEME\}/)
  })

  it('renders exactly one script, inside <head>, from the constant', () => {
    assert.equal((layout.match(/<script\b/g) ?? []).length, 1)

    const head = /<head>([\s\S]*?)<\/head>/.exec(layout)?.[1] ?? ''

    assert.match(
      head,
      /<script dangerouslySetInnerHTML=\{\{ __html: THEME_SCRIPT \}\} \/>/,
    )
  })

  it('adds no script anywhere else in the preview route', () => {
    const group = path.join(process.cwd(), 'src/app/(preview)')
    const files = (readdirSync(group, { recursive: true }) as string[])
      .map((name) => path.join(group, name))
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.ts$/.test(file))
      .filter((file) => !file.endsWith(`${path.sep}layout.tsx`))

    assert.ok(files.length >= 5, 'found the preview sources')

    for (const file of files) {
      const source = readFileSync(file, 'utf8')

      assert.equal(
        /<script\b|next\/script|dangerouslySetInnerHTML|\bon[A-Z][a-z]+=["']/.test(
          source,
        ),
        false,
        file,
      )
    }
  })
})
