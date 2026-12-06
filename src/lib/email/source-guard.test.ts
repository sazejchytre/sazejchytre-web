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
    const logic = readFileSync(path.join(root, 'lib/email/sender.ts'), 'utf8')
    const list = readFileSync(path.join(root, 'lib/forms/ecomail.ts'), 'utf8')

    // The transport asks again itself.
    assert.match(
      sender,
      /const resendTransport: EmailTransport = async \(\{[^}]*\}\) => \{\s*(?:\/\/[^\n]*\n\s*)*if \(!isExternalEmailEnabled\('transactional'\)\) \{\s*throw/u,
    )
    // One production sender, from the Resend transport and the switch; and
    // whether e-mail can be sent is the switch and nothing else.
    assert.match(
      sender,
      /export const isEmailSendingAvailable = \(\): boolean =>\s*isExternalEmailEnabled\('transactional'\)\n/u,
    )
    assert.match(
      sender,
      /const sender = createEmailSender\(\{\s*transport: resendTransport,\s*isOpen: isEmailSendingAvailable,\s*\}\)/u,
    )
    // Each way in asks the switch before it builds or sends anything.
    assert.match(
      logic,
      /const sendEmail = async \(args: SendArgs\): Promise<void> => \{\s*if \(!isOpen\(\)\) \{/u,
    )
    assert.match(
      logic,
      /const sendAccountEmail = async \(\{\s*render,\s*\.\.\.args\s*\}: DeferredSend\): Promise<void> => \{\s*if \(!isOpen\(\)\) \{/u,
    )
    assert.match(
      logic,
      /const sendSecurityNotice = async \(\{\s*render,\s*\.\.\.args\s*\}: DeferredSend\): Promise<\{ delivered: boolean \}> => \{\s*if \(!isOpen\(\)\) \{/u,
    )
    assert.match(
      list,
      /=>\s*async \(args\) => \{\s*(?:\/\/[^\n]*\n\s*)*if \(!isOpen\(\)\) \{\s*return/u,
    )
    assert.match(
      list,
      /export const subscribeToEcomail = createEcomailSubscriber\(\{\s*isOpen: \(\) => isExternalEmailEnabled\('newsletter'\),\s*send: \(url, init\) => fetch\(url, init\),\s*\}\)/u,
    )
    assert.equal(sender.split('fetch(').length, 2, 'one request in the sender')
    assert.equal(logic.includes('fetch('), false)
  })

  it('are never replaced outside a test', () => {
    assert.deepEqual(filesWith(/\bsetEmailTransport\b/u), [])
    assert.equal(
      filesWith(/\bfetchImpl\b/u).includes('lib/forms/ecomail.ts'),
      false,
    )
    // Only the production modules build a sender or a subscriber. Tests build
    // their own, which cannot open the production ones.
    assert.deepEqual(filesWith(/\bcreateEmailSender\(/u), ['lib/auth/email.ts'])
    assert.deepEqual(filesWith(/\bcreateEcomailSubscriber\(/u), [
      'lib/forms/ecomail.ts',
    ])
    // No environment setting opens them either.
    for (const file of ['lib/email/sender.ts', 'lib/forms/ecomail.ts']) {
      assert.doesNotMatch(
        readFileSync(path.join(root, file), 'utf8'),
        /NODE_ENV|isProduction|isDevelopment|process\.env/u,
        file,
      )
    }
  })

  it('build every security notice only after the switch', () => {
    assert.deepEqual(
      filesWith(/sendSecurityNotice\(\{[^}]*\bemail:/u),
      [],
      'a notice is passed as `render: () => …`, never as a built email',
    )
  })

  it('answer an account e-mail the same way while it is off', () => {
    const config = readFileSync(path.join(root, 'lib/auth/config.ts'), 'utf8')

    assert.doesNotMatch(config, /\bsendEmail\(/u)
    assert.equal(config.split('await sendAccountEmail({').length, 4)
    // The name better-auth 1.7.10 calls for a verified account; the other
    // one is not part of its contract and would be ignored.
    assert.match(config, /\bsendChangeEmailConfirmation: async/u)
    assert.doesNotMatch(config, /sendChangeEmailVerification/u)
    assert.doesNotMatch(config, /updateEmailWithoutVerification/u)
  })
})
