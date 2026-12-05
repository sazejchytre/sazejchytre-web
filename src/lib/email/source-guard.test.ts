/**
 * Nobody reaches an e-mail provider around the switch. Reads the source.
 */
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

const root = path.join(process.cwd(), 'src')

const isTest = (file: string): boolean =>
  /(?:\.|-)(?:test|db-test|stripe-test|fakturoid-test|build-test)\.tsx?$/u.test(
    file,
  )

const sources = globSync('**/*.{ts,tsx,js,mjs}', { cwd: root })
  .map((file) => file.replaceAll('\\', '/'))
  .filter((file) => !isTest(file))
  .map((file) => ({ file, text: readFileSync(path.join(root, file), 'utf8') }))

/** The files whose text matches. */
const filesWith = (pattern: RegExp): string[] =>
  sources
    .filter(({ text }) => pattern.test(text))
    .map(({ file }) => file)
    .sort()

describe('e-mail providers', () => {
  it('are named in one file each, the guarded sender', () => {
    assert.ok(sources.length > 100)
    assert.deepEqual(filesWith(/api\.resend\.com/u), ['lib/auth/email.ts'])
    assert.deepEqual(filesWith(/ecomailapp\.(?:cz|com)/u), [
      'lib/forms/ecomail.ts',
    ])
    assert.deepEqual(
      filesWith(
        /api\.(?:sendgrid|mailgun|postmarkapp|brevo|mailjet)\.|smtp\.|email\.[a-z0-9-]+\.amazonaws/iu,
      ),
      [],
    )
  })

  it('have no client library', () => {
    assert.deepEqual(
      filesWith(
        /from '(?:resend|nodemailer|@sendgrid\/|postmark|mailgun|@aws-sdk\/client-ses|@payloadcms\/email)/u,
      ),
      [],
    )

    const manifest = readFileSync(
      path.join(process.cwd(), 'package.json'),
      'utf8',
    )

    assert.doesNotMatch(
      manifest,
      /"(?:resend|nodemailer|@sendgrid\/[^"]+|postmark|mailgun[^"]*|@aws-sdk\/client-ses[^"]*|@payloadcms\/email[^"]*)":/u,
    )
  })

  it('get no second sender through Payload', () => {
    const config = readFileSync(path.join(root, 'payload.config.ts'), 'utf8')

    assert.doesNotMatch(config, /^\s*email\s*[:,]/mu)
  })

  it('are reached only after the switch was asked', () => {
    const sender = readFileSync(path.join(root, 'lib/auth/email.ts'), 'utf8')
    const list = readFileSync(path.join(root, 'lib/forms/ecomail.ts'), 'utf8')

    assert.match(
      sender,
      /const resendTransport: EmailTransport = async \(\{[^}]*\}\) => \{\s*(?:\/\/[^\n]*\n\s*)*if \(!isExternalEmailEnabled\('transactional'\)\) \{\s*throw/u,
    )
    assert.match(
      sender,
      /export const sendEmail = async \(args: SendArgs\): Promise<void> => \{\s*if \(!isEmailSendingAvailable\(\)\) \{/u,
    )
    assert.match(
      list,
      /export const subscribeToEcomail = async \(\s*args: SubscribeArgs,\s*\): Promise<EcomailOutcome> => \{\s*(?:\/\/[^\n]*\n\s*)*if \(args\.fetchImpl === undefined && !isExternalEmailEnabled\('newsletter'\)\) \{\s*return/u,
    )
    assert.equal(sender.split('fetch(').length, 2, 'one request in the sender')
  })

  it('are never replaced outside a test', () => {
    assert.deepEqual(filesWith(/\bsetEmailTransport\(/u), [])
    assert.deepEqual(filesWith(/subscribeToEcomail\(\{[^}]*fetchImpl/u), [])
  })

  it('answer an account e-mail the same way while it is off', () => {
    const config = readFileSync(path.join(root, 'lib/auth/config.ts'), 'utf8')

    assert.doesNotMatch(config, /\bsendEmail\(/u)
    assert.equal(config.split('await sendAccountEmail({').length, 4)
  })
})
