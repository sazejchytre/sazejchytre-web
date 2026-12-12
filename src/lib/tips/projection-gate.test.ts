/**
 * Static check: every public and subscriber read of tips goes through the
 * gated projection in `loader.ts` (D-025: content only on a committed VALID
 * verdict). Nothing under `src/app` or `src/components` reads a tip
 * collection or an evidence table directly.
 *
 * A failure here means a page or component found another way to the data;
 * route it through `@/lib/tips/loader` instead.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const SURFACES = ['src/app', 'src/components']

const DIRECT_READ = [
  /collection:\s*['"](tips|tip-selections|tip-audit-events|tip-corrections)['"]/,
  /\b(FROM|JOIN)\s+"?(tips|tip_selections|tip_audit_events|tip_corrections|record_observations|cancellation_applications|event_history)"?\b/i,
]

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|js|mjs)$/.test(name) ? [path] : []
  })

describe('the public projection is the only way to tip content', () => {
  it('finds no direct read of a tip collection or evidence table in pages or components', () => {
    const offenders: string[] = []

    for (const surface of SURFACES) {
      for (const file of sourceFiles(join(ROOT, surface))) {
        const text = readFileSync(file, 'utf8')
        for (const pattern of DIRECT_READ) {
          if (pattern.test(text)) offenders.push(`${relative(ROOT, file)}: ${pattern}`)
        }
      }
    }

    assert.deepEqual(offenders, [])
  })

  it('is not vacuous: the surfaces exist and use the loader', () => {
    const files = SURFACES.flatMap((surface) => sourceFiles(join(ROOT, surface)))
    assert.ok(files.length > 0)
    assert.ok(
      files.some((file) => readFileSync(file, 'utf8').includes('@/lib/tips/loader')),
    )
  })
})
