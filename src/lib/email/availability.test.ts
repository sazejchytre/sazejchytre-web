import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { sendAccountEmail } from '../auth/email.ts'
import { sweepWhere } from '../invoicing/sweep.ts'
import { subscribeToEcomail } from '../forms/ecomail.ts'
import { isExternalEmailEnabled } from './availability.ts'

describe('the external e-mail switch', () => {
  it('is off for every kind', () => {
    assert.equal(isExternalEmailEnabled('transactional'), false)
    assert.equal(isExternalEmailEnabled('newsletter'), false)
  })

  it('opens only for the exact boolean true of that kind itself', () => {
    for (const value of [false, null, undefined, 'true', 1, {}, []]) {
      assert.equal(
        isExternalEmailEnabled('transactional', { transactional: value }),
        false,
      )
    }

    assert.equal(isExternalEmailEnabled('newsletter', {}), false)
    assert.equal(
      isExternalEmailEnabled('newsletter', { transactional: true }),
      false,
    )
    assert.equal(
      isExternalEmailEnabled(
        'newsletter',
        Object.create({ newsletter: true }) as Record<string, unknown>,
      ),
      false,
    )
    assert.equal(
      isExternalEmailEnabled('newsletter', { newsletter: true }),
      true,
    )
  })

  it('is not read from the environment', () => {
    const before = { ...process.env }

    process.env.EXTERNAL_EMAIL_ENABLED = 'true'
    process.env.LAUNCH_MODE = 'FULL'

    try {
      assert.equal(isExternalEmailEnabled('transactional'), false)
    } finally {
      process.env = before
    }
  })
})

describe('the newsletter while it is off', () => {
  it('asks Ecomail nothing and reads no credential', async () => {
    const original = globalThis.fetch
    let calls = 0

    globalThis.fetch = (() => {
      calls += 1

      return Promise.reject(new Error('no request expected'))
    }) as typeof fetch

    try {
      const args = {
        email: 'jan@example.cz',
        get listId(): string {
          return assert.fail('the list id was read')
        },
        get apiKey(): string {
          return assert.fail('the key was read')
        },
      }

      assert.deepEqual(await subscribeToEcomail(args), {
        ok: false,
        reason: 'disabled',
        detail: 'SWITCHED_OFF',
      })
      assert.equal(calls, 0)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('the delivery sweep', () => {
  it('asks for waiting e-mails only while e-mail can be sent', () => {
    const open = sweepWhere({ maxAttempts: 8, emailAvailable: true })
    const closed = sweepWhere({ maxAttempts: 8, emailAvailable: false })

    assert.equal(open.and.length, 3)
    assert.deepEqual(closed.and.slice(0, 3), open.and)
    assert.deepEqual(closed.and[3], {
      or: [
        { accountingState: { not_equals: 'ISSUED' } },
        { pdfStorageKey: { exists: false } },
        { pdfStorageKey: { equals: '' } },
      ],
    })
  })
})

describe('an account e-mail', () => {
  it('is not even built while e-mail is off', async () => {
    let built = 0

    await sendAccountEmail({
      to: 'someone@example.test',
      kind: 'verify_email',
      render: () => {
        built += 1
        throw new Error('building it needs the operator details')
      },
    })

    assert.equal(built, 0)
  })
})
