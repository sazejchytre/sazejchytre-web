/**
 * The admin shows Payload's own avatar graphic (R27).
 *
 * Payload's default is Gravatar: every admin page would ask www.gravatar.com
 * for an image named by a hash of the administrator's e-mail address. That
 * origin is not in the admin Content-Security-Policy (SC-012) and is not to
 * be added, so the config must say 'default'. Read from the source, because
 * the config cannot be loaded without the server environment; the rendered
 * admin is checked in the browser (R27 evidence).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'

const config = fs.readFileSync(
  new URL('../../payload.config.ts', import.meta.url),
  'utf8',
)

/** The `admin: { … }` block of buildConfig, up to its closing brace. */
const adminBlock = (): string => {
  const start = config.indexOf('\n  admin: {\n')
  const end = config.indexOf('\n  },\n', start)

  assert.ok(start >= 0 && end > start, 'no admin block in payload.config.ts')

  return config.slice(start, end)
}

describe('the admin avatar', () => {
  it("is Payload's default graphic", () => {
    assert.match(adminBlock(), /^ {4}avatar: 'default',$/mu)
  })

  it('is set once, and nothing asks for a Gravatar', () => {
    assert.equal(config.match(/^\s*avatar:/gmu)?.length, 1)
    assert.doesNotMatch(config, /avatar:\s*'gravatar'/u)
  })
})
