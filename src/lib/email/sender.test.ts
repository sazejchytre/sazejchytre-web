/**
 * The sending logic, over a sender of the test's own.
 *
 * Every sender here is built from `createEmailSender` with an in-memory
 * transport and a switch the test sets. None of them is the production sender,
 * and none of them can open it (`availability.test.ts` holds that). This is
 * where what WOULD be sent is checked while external e-mail stays off.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { emailChangeConfirmationTemplate } from '../auth/email-change-template.ts'
import {
  passwordChangedTemplate,
  type RenderedEmail,
} from '../auth/email-templates.ts'
import { setAuthLogSink } from '../auth/logging.ts'
import {
  EmailDeliveryError,
  EmailSendingDisabledError,
  createEmailSender,
  type SendArgs,
} from './sender.ts'

const message: RenderedEmail = {
  subject: 'Předmět',
  html: '<p>x</p>',
  text: 'x',
}

const memory = (fail?: Error) => {
  const sent: SendArgs[] = []

  return {
    sent,
    transport: async (args: SendArgs): Promise<void> => {
      sent.push(args)

      if (fail) throw fail
    },
  }
}

let lines: string[] = []
let restoreLog: (() => void) | undefined

beforeEach(() => {
  lines = []
  restoreLog = setAuthLogSink((level, event, fields) => {
    lines.push(JSON.stringify({ level, event, ...fields }))
  })
})

afterEach(() => restoreLog?.())

describe('a switched-off sender', () => {
  it('builds nothing and calls no transport', async () => {
    const wire = memory()
    const sender = createEmailSender({
      transport: wire.transport,
      isOpen: () => false,
    })
    let built = 0
    const render = (): RenderedEmail => {
      built += 1

      return message
    }

    await assert.rejects(
      sender.sendEmail({ to: 'a@example.test', kind: 'probe', email: message }),
      EmailSendingDisabledError,
    )
    await sender.sendAccountEmail({
      to: 'a@example.test',
      kind: 'probe',
      render,
    })
    assert.deepEqual(
      await sender.sendSecurityNotice({
        to: 'a@example.test',
        kind: 'probe',
        render,
      }),
      { delivered: false },
    )
    assert.equal(sender.isAvailable(), false)
    assert.equal(built, 0)
    assert.deepEqual(wire.sent, [])
  })
})

describe('a switched-on test sender', () => {
  it('sends an account e-mail it built after the switch said yes', async () => {
    const wire = memory()
    const order: string[] = []
    const sender = createEmailSender({
      transport: wire.transport,
      isOpen: () => {
        order.push('switch')

        return true
      },
    })

    await sender.sendAccountEmail({
      to: 'a@example.test',
      kind: 'verify_email',
      render: () => {
        order.push('render')

        return message
      },
    })

    assert.deepEqual(order.slice(0, 2), ['switch', 'render'])
    assert.deepEqual(wire.sent, [
      { to: 'a@example.test', kind: 'verify_email', email: message },
    ])
  })

  it('lets an account e-mail failure reach the caller', async () => {
    const refused = new EmailDeliveryError('refused', false)
    const sender = createEmailSender({
      transport: memory(refused).transport,
      isOpen: () => true,
    })

    await assert.rejects(
      sender.sendAccountEmail({
        to: 'a@example.test',
        kind: 'password_reset',
        render: () => message,
      }),
      refused,
    )
    await assert.rejects(
      sender.sendAccountEmail({
        to: 'a@example.test',
        kind: 'password_reset',
        render: () => {
          throw new Error('no operator details')
        },
      }),
      /no operator details/,
    )
  })

  it('reports a delivered notice', async () => {
    const wire = memory()
    const sender = createEmailSender({
      transport: wire.transport,
      isOpen: () => true,
    })

    assert.deepEqual(
      await sender.sendSecurityNotice({
        to: 'a@example.test',
        kind: 'password_changed',
        render: async () => message,
      }),
      { delivered: true },
    )
    assert.equal(wire.sent.length, 1)
  })

  it('reports a notice the transport refused, and never throws', async () => {
    const sender = createEmailSender({
      transport: memory(new EmailDeliveryError('refused', true)).transport,
      isOpen: () => true,
    })

    assert.deepEqual(
      await sender.sendSecurityNotice({
        to: 'a@example.test',
        kind: 'password_changed',
        render: () => message,
      }),
      { delivered: false },
    )
    assert.match(lines.join('\n'), /email\.notice_not_delivered/)
  })

  it('reports a notice that could not be built, at error, without sending', async () => {
    const wire = memory()
    const sender = createEmailSender({
      transport: wire.transport,
      isOpen: () => true,
    })

    assert.deepEqual(
      await sender.sendSecurityNotice({
        to: 'a@example.test',
        kind: 'password_changed',
        render: () => {
          throw new Error('no operator details')
        },
      }),
      { delivered: false },
    )
    assert.deepEqual(wire.sent, [])
    assert.ok(
      lines.some(
        (line) =>
          line.includes('"level":"error"') &&
          line.includes('email.render_failed'),
      ),
    )
  })

  it('says in a password notice, as plain text, that other devices were signed out', async () => {
    const wire = memory()
    const sender = createEmailSender({
      transport: wire.transport,
      isOpen: () => true,
    })

    await sender.sendSecurityNotice({
      to: 'owner@example.test',
      kind: 'password_changed',
      render: () =>
        passwordChangedTemplate({ changedAt: new Date(), isProduction: false }),
    })

    assert.equal(wire.sent[0]?.to, 'owner@example.test')
    assert.ok((wire.sent[0]?.email.text.length ?? 0) > 0)
    assert.match(String(wire.sent[0]?.email.text), /odhlásili/)
  })
})

describe('the address-change confirmation', () => {
  const url = 'https://example.test/auth/verify-email?token=abc.def.ghi'

  it('carries the link and the new address, and says nothing changed yet', () => {
    const email = emailChangeConfirmationTemplate({
      newEmail: 'nova@example.test',
      url,
      isProduction: false,
    })

    assert.ok(email.text.includes(url))
    assert.ok(email.text.includes('nova@example.test'))
    assert.match(email.text, /změní až po/)
    assert.equal(email.subject.includes('token'), false)
  })

  it('escapes the requested address in HTML', () => {
    const email = emailChangeConfirmationTemplate({
      newEmail: '<b>x</b>@example.test',
      url,
      isProduction: false,
    })

    assert.equal(email.html.includes('<b>x</b>'), false)
    assert.ok(email.html.includes('&lt;b&gt;x&lt;/b&gt;'))
  })
})
