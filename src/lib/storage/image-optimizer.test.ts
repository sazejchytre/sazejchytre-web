/**
 * The image optimiser stays off (owner decision R19, SC-030).
 *
 * Reads the configuration the server is built with. What the running server
 * answers is checked against a production build; see the PR.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import config from '../../../next.config.ts'

describe('the image optimiser', () => {
  it('is switched off', () => {
    assert.equal(config.images?.unoptimized, true)
  })

  it('would accept no remote host and no local path if switched on', () => {
    assert.deepEqual(config.images?.remotePatterns, [])
    assert.deepEqual(config.images?.localPatterns, [])
    assert.equal(config.images?.loader ?? 'default', 'default')
    assert.equal(config.images?.loaderFile, undefined)
    assert.equal(config.images?.dangerouslyAllowSVG, undefined)
    assert.equal(config.images?.dangerouslyAllowLocalIP, undefined)
  })

  it('is not needed: no page uses next/image', () => {
    const root = path.join(process.cwd(), 'src')
    const found = readdirSync(root, { recursive: true })
      .map(String)
      .filter((file) => /\.(?:tsx?|jsx?|mdx?)$/.test(file))
      .filter((file) =>
        /from\s+['"]next\/(?:legacy\/)?image['"]|require\(\s*['"]next\/(?:legacy\/)?image['"]/.test(
          readFileSync(path.join(root, file), 'utf8'),
        ),
      )
    assert.deepEqual(found, [])
  })
})
