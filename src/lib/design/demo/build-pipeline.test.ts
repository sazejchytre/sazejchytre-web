/**
 * Guard for demonstration-data isolation test 3 of 4: the built-output test
 * cannot drop out of the pipeline without this file failing.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * `artifact.build-test.ts` can only run after `next build`, so it is not part
 * of `pnpm test`; the `build` script chains it. `node --test` given a glob
 * that matches nothing reports `tests 0` and exits 0, so a renamed or moved
 * file, or a `build` script reverted to plain `next build`, would let CI stay
 * green while the check silently stopped running. The script therefore names
 * the file by its path (a missing file is then exit 1), and this test, which
 * runs in `pnpm test` before CI builds, pins every link of that chain:
 *
 *   - the `build` script is exactly `next build` followed by `node --test`
 *     on the file, joined by `&&` and nothing that could mask a failure;
 *   - the file exists and still holds the isolation checks;
 *   - every `*.build-test.ts` in `src` is named by the script, so a new one
 *     cannot be orphaned either;
 *   - CI runs `pnpm test` and then `pnpm build`, never `next build` on its own.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const BUILD_TEST = 'src/lib/design/demo/artifact.build-test.ts'

const scripts = (
  JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
).scripts

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)

    if (entry.isDirectory())
      return entry.name === 'node_modules' ? [] : walk(full)

    return [full]
  })

const relative = (file: string): string =>
  path.relative(ROOT, file).split(path.sep).join('/')

describe('the built-output isolation test stays in the build pipeline', () => {
  it('`build` is `next build` and then the built-output test, by explicit path', () => {
    const build = scripts.build ?? ''

    // `&&` only: `;`, `||` or a pipe could hide the test's exit code.
    assert.equal(/;|\|/.test(build), false, `build script: ${build}`)
    assert.deepEqual(
      build.split('&&').map((step) => step.trim()),
      ['next build', `node --test ${BUILD_TEST}`],
    )
  })

  it('`test:build` runs the same file by explicit path', () => {
    assert.equal(scripts['test:build'], `node --test ${BUILD_TEST}`)
  })

  it('the file the script names exists and still holds the isolation checks', () => {
    const file = path.join(ROOT, BUILD_TEST)

    assert.ok(existsSync(file), `${BUILD_TEST} is missing`)

    const source = readFileSync(file, 'utf8')

    for (const marker of [
      "it('positive control: the compiled preview route is searchable'",
      'contains no fixture string',
      'DEMO_DATASET.fixtureId',
      'serves Archivo only as the static 800 face',
    ]) {
      assert.ok(source.includes(marker), `${BUILD_TEST} lost: ${marker}`)
    }

    // A skipped check is a silent check.
    assert.doesNotMatch(
      source,
      /\b(it|test|describe)\.(skip|todo|only)\s*\(|\{\s*(skip|todo)\s*:/,
    )
  })

  it('names every *.build-test.ts in src, so none is orphaned', () => {
    const named = (scripts.build ?? '')
      .split('&&')
      .map((step) => step.trim())
      .filter((step) => step.startsWith('node --test '))
      .flatMap((step) => step.slice('node --test '.length).split(/\s+/))
    const found = walk(path.join(ROOT, 'src'))
      .filter((file) => file.endsWith('.build-test.ts'))
      .map(relative)
      .sort()

    assert.ok(found.length > 0, 'no build test found, or this check is vacuous')
    assert.deepEqual(found, [...named].sort())
  })

  it('CI runs `pnpm test` and then `pnpm build`, not `next build` directly', () => {
    const ci = readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8')
    const runs = [...ci.matchAll(/^\s*run:\s*(.+)$/gm)].map((match) =>
      (match[1] as string).trim(),
    )

    assert.ok(runs.includes('pnpm test'), `CI steps: ${runs.join(' | ')}`)
    assert.ok(runs.includes('pnpm build'), `CI steps: ${runs.join(' | ')}`)
    assert.ok(runs.indexOf('pnpm test') < runs.indexOf('pnpm build'))
    assert.equal(
      runs.some((run) => /\bnext build\b|\|\|\s*true/.test(run)),
      false,
      'a CI step builds without the chained test, or masks a failure',
    )
  })
})
