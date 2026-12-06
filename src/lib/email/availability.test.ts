import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as productionEmail from '../auth/email.ts'
import {
  EmailSendingDisabledError,
  isEmailSendingAvailable,
  notifyPasswordChanged,
  sendAccountEmail,
  sendEmail,
  sendSecurityNotice,
  type SendArgs,
} from '../auth/email.ts'
import { sweepWhere } from '../invoicing/sweep.ts'
import {
  createEcomailSubscriber,
  subscribeToEcomail,
  type SubscribeArgs,
} from '../forms/ecomail.ts'
import { isExternalEmailEnabled } from './availability.ts'
import { createEmailSender } from './sender.ts'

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

/**
 * The production entry points, handed what an earlier version of this branch
 * accepted as a test exemption: an injected transport and an injected fetch.
 * Both switches are off, so both counters must stay at 0. CI runs this suite
 * with NODE_ENV=production; nothing here depends on NODE_ENV.
 */
describe('the production senders, handed counters', () => {
  it('reach neither counter: transactional 0, newsletter 0', async () => {
    const original = globalThis.fetch
    const count = { transactional: 0, newsletter: 0, built: 0, fetched: 0 }

    globalThis.fetch = (() => {
      count.fetched += 1

      return Promise.reject(new Error('no request expected'))
    }) as typeof fetch

    const transport = async (): Promise<void> => {
      count.transactional += 1
    }
    const fetchImpl = (() => {
      count.newsletter += 1

      return Promise.resolve(new Response('{}'))
    }) as typeof fetch
    const render = () => {
      count.built += 1

      return { subject: 's', html: 'h', text: 't' }
    }

    try {
      await assert.rejects(
        sendEmail({
          to: 'a@example.test',
          kind: 'probe',
          email: { subject: 's', html: 'h', text: 't' },
          transport,
        } as SendArgs),
        EmailSendingDisabledError,
      )

      await sendAccountEmail({
        to: 'a@example.test',
        kind: 'probe',
        render,
        transport,
      } as Parameters<typeof sendAccountEmail>[0])

      assert.deepEqual(
        await sendSecurityNotice({
          to: 'a@example.test',
          kind: 'probe',
          render,
          transport,
        } as Parameters<typeof sendSecurityNotice>[0]),
        { delivered: false },
      )

      assert.deepEqual(
        await subscribeToEcomail({
          email: 'jan@example.cz',
          listId: '7',
          apiKey: 'not-a-key',
          fetchImpl,
        } as SubscribeArgs),
        { ok: false, reason: 'disabled', detail: 'SWITCHED_OFF' },
      )
    } finally {
      globalThis.fetch = original
    }

    assert.deepEqual(count, {
      transactional: 0,
      newsletter: 0,
      built: 0,
      fetched: 0,
    })
  })

  it('offer nothing that replaces the transport', () => {
    assert.equal('setEmailTransport' in productionEmail, false)
    assert.equal(
      Object.keys(productionEmail).some((name) => /transport/iu.test(name)),
      false,
    )
  })

  it('stay off while a switched-on test sender is in use', async () => {
    let tested = 0
    const testSender = createEmailSender({
      transport: async () => {
        tested += 1
      },
      isOpen: () => true,
    })
    const testSubscriber = createEcomailSubscriber({
      isOpen: () => true,
      send: () => {
        tested += 1

        return Promise.resolve(new Response('{}'))
      },
    })

    await testSender.sendEmail({
      to: 'a@example.test',
      kind: 'probe',
      email: { subject: 's', html: 'h', text: 't' },
    })
    await testSubscriber({ email: 'a@example.test', listId: '7', apiKey: 'k' })

    assert.equal(tested, 2)
    assert.equal(isEmailSendingAvailable(), false)
    await assert.rejects(
      sendEmail({
        to: 'a@example.test',
        kind: 'probe',
        email: { subject: 's', html: 'h', text: 't' },
      }),
      EmailSendingDisabledError,
    )
    assert.equal(
      (
        await subscribeToEcomail({
          email: 'a@example.test',
          listId: '7',
          apiKey: 'k',
        })
      ).ok,
      false,
    )
    assert.equal(tested, 2)
  })
})

/**
 * A notice that follows a completed credential change. Building it needs the
 * operator's details in production, and on this branch they are not filled
 * in; while e-mail is off it must not be built at all, and the change must
 * still answer as done.
 */
describe('the notice after a password change', () => {
  it('is refused unbuilt by the named helper', async () => {
    assert.deepEqual(await notifyPasswordChanged('someone@example.test'), {
      delivered: false,
    })
  })

  it('is refused unbuilt by the real reset callback, which then returns', async () => {
    const { auth } = await import('../auth/config.ts')
    const onPasswordReset = auth.options.emailAndPassword?.onPasswordReset

    assert.equal(typeof onPasswordReset, 'function')
    await assert.doesNotReject(
      Promise.resolve(
        onPasswordReset?.({
          user: {
            id: 'synthetic',
            email: 'someone@example.test',
            emailVerified: true,
            name: 'Synthetic',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        }),
      ),
    )
  })
})
