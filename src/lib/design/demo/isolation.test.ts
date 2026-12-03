/**
 * Demonstration-data isolation, test 2 of 4: no production entry point
 * reaches the demo module, proven on the import graph.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * HOW
 *
 * The graph is built the way the compiler sees it: every static `import`,
 * `export ... from`, `require()` and dynamic `import()` in every file is
 * resolved with TypeScript's own module resolution and this repository's
 * `tsconfig.json` (so `@/` and `@payload-config` resolve as in the build).
 * Type-only imports are followed too, which can only make the check
 * stricter.
 *
 * Then, from every entry point Next or a script can start from (every route
 * file under `src/app` outside the `(preview)` group, `src/proxy.ts`, the
 * Payload config, `next.config.ts`, the CLI scripts and seeds), the walk must
 * never reach `fixture.ts` or the loader in front of it. A positive control
 * proves the walk does follow dynamic imports: from the preview page it
 * reaches the fixture.
 *
 * The other three tests: the preview route answers 404 outside development
 * (`preview-route.test.ts`, `preview-gate.test.ts`), the BUILT output
 * contains none of the fixture's strings (`artifact.build-test.ts`, after
 * `next build`), and the banner is rendered with the data (`banner.test.ts`).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import ts from 'typescript'

const ROOT = process.cwd()
const SRC = path.join(ROOT, 'src')
const FIXTURE = path.join(SRC, 'lib/design/demo/fixture.ts')
const LOADER = path.join(SRC, 'lib/design/demo/load.ts')
const PREVIEW_GROUP = path.join(SRC, 'app', '(preview)')

const normalise = (file: string): string => path.resolve(file).toLowerCase()

const parsed = (() => {
  const config = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), (file) =>
    ts.sys.readFile(file),
  )

  return ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT)
})()

const walkDir = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)

    if (entry.isDirectory())
      return entry.name === 'node_modules' ? [] : walkDir(full)

    return [full]
  })

const SOURCE = /\.(tsx?|mts|cts|jsx?|mjs|cjs)$/

/** Project files a file imports, resolved; packages are not followed. */
const importsOf = (() => {
  const cache = new Map<string, string[]>()

  return (file: string): string[] => {
    const cached = cache.get(file)

    if (cached) return cached

    const info = ts.preProcessFile(readFileSync(file, 'utf8'), true, true)
    const resolved = info.importedFiles.flatMap(({ fileName }) => {
      const result = ts.resolveModuleName(
        fileName,
        file,
        parsed.options,
        ts.sys,
      ).resolvedModule

      if (!result || result.isExternalLibraryImport) return []

      const target = path.resolve(result.resolvedFileName)

      return target.startsWith(SRC) || target.startsWith(ROOT + path.sep)
        ? [target]
        : []
    })

    cache.set(file, resolved)

    return resolved
  }
})()

/** Every project file reachable from `entry`. */
const reachable = (entry: string): Set<string> => {
  const seen = new Set<string>()
  const queue = [path.resolve(entry)]

  while (queue.length > 0) {
    const file = queue.pop() as string
    const key = normalise(file)

    if (seen.has(key)) continue

    seen.add(key)

    if (SOURCE.test(file) && existsSync(file)) queue.push(...importsOf(file))
  }

  return seen
}

/** Next's special files: anything the framework can load as an entry. */
const NEXT_ENTRY =
  /[\\/](page|layout|route|template|default|loading|error|not-found|global-error|global-not-found|forbidden|unauthorized|opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest)\.(tsx?|jsx?)$/

const isTest = (file: string) =>
  /\.(test|db-test|stripe-test|fakturoid-test|build-test)\.ts$/.test(file)

const productionEntries = (): string[] => {
  const app = walkDir(path.join(SRC, 'app')).filter(
    (file) =>
      NEXT_ENTRY.test(file) &&
      !normalise(file).startsWith(normalise(PREVIEW_GROUP)),
  )
  const roots = [
    'src/proxy.ts',
    'src/payload.config.ts',
    'next.config.ts',
    'src/instrumentation.ts',
  ]
    .map((file) => path.join(ROOT, file))
    .filter((file) => existsSync(file))
  const scripts = ['src/scripts', 'src/seed']
    .map((dir) => path.join(ROOT, dir))
    .filter((dir) => existsSync(dir))
    .flatMap(walkDir)
    .filter((file) => SOURCE.test(file) && !isTest(file))

  return [...app, ...roots, ...scripts]
}

describe('demonstration data: no production entry point reaches it', () => {
  const entries = productionEntries()

  it('finds the production entry points, or this check is vacuous', () => {
    assert.ok(entries.length >= 20, `found ${String(entries.length)}`)
    assert.ok(entries.some((file) => file.endsWith(`${path.sep}page.tsx`)))
    assert.ok(entries.some((file) => file.endsWith('proxy.ts')))
  })

  it('follows dynamic imports: the preview page DOES reach the fixture', () => {
    const page = path.join(PREVIEW_GROUP, 'nahled/homepage/page.tsx')
    const seen = reachable(page)

    assert.ok(seen.has(normalise(LOADER)), 'the walk lost the loader')
    assert.ok(seen.has(normalise(FIXTURE)), 'the walk does not follow import()')
  })

  for (const entry of entries) {
    const name = path.relative(ROOT, entry).split(path.sep).join('/')

    it(`${name} cannot reach the demo module`, () => {
      const seen = reachable(entry)

      assert.equal(seen.has(normalise(FIXTURE)), false, 'reaches fixture.ts')
      assert.equal(seen.has(normalise(LOADER)), false, 'reaches load.ts')
    })
  }

  it('is imported directly only by its loader, and the loader only by the preview route', () => {
    const files = walkDir(SRC).filter(
      (file) => SOURCE.test(file) && !isTest(file),
    )
    const importersOf = (target: string) =>
      files
        .filter((file) =>
          importsOf(file).some((dep) => normalise(dep) === normalise(target)),
        )
        .map((file) => path.relative(ROOT, file).split(path.sep).join('/'))

    assert.deepEqual(importersOf(FIXTURE), ['src/lib/design/demo/load.ts'])
    assert.deepEqual(importersOf(LOADER), [
      'src/app/(preview)/nahled/homepage/page.tsx',
    ])
  })
})
