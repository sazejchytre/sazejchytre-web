/**
 * While e-mail is off, the real flows send nothing, and the answers do not say
 * whether an address has an account.
 *
 * The real sender runs here: nothing is replaced, and the production sender
 * offers no way to replace anything. Every connection that does not go to this
 * computer is refused and written down, below `fetch` and every SDK. The first
 * test proves that this notices an attempt.
 *
 * Where a test needs the token better-auth handed a callback, it watches the
 * callbacks (`lib/testing/auth-callbacks.ts`); they still run unchanged.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { sql as drizzleSql } from '@payloadcms/db-postgres/drizzle'
import { getPayload, type Payload } from 'payload'

import config from '@/payload.config'
import { accountingOk, type AccountingPort } from '@/lib/accounting/port'
import { auth } from '@/lib/auth/config'
import {
  EmailSendingDisabledError,
  isEmailSendingAvailable,
  notifyPasswordChanged,
  sendEmail,
} from '@/lib/auth/email'
import { setAuthLogSink } from '@/lib/auth/logging'
import { env } from '@/lib/env'
import { subscribeToEcomail } from '@/lib/forms/ecomail'
import { issueCreditNote } from '@/lib/invoicing/credit-note'
import {
  deliverDocument,
  type DocumentCollection,
} from '@/lib/invoicing/delivery'
import { issueInvoiceForPayment } from '@/lib/invoicing/issue'
import { sweepWhere } from '@/lib/invoicing/sweep'
import { watchAuthCallbacks } from '@/lib/testing/auth-callbacks'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'

const guard = await openDisposableDatabase(env.DATABASE_URL)
const RUN = `dbtest-mail-${Date.now().toString(36)}`
const PASSWORD = 'tajne-dlouhe-heslo-2026'
const NEW_PASSWORD = 'jine-dlouhe-heslo-2026'
const address = (suffix: string): string => `${RUN}-${suffix}@example.test`

let payload: Payload
let sql: typeof drizzleSql
const outside: string[] = []
const logged: string[] = []
let restoreLog: (() => void) | undefined

const connect = net.Socket.prototype.connect

const db = () =>
  (
    payload.db as unknown as {
      drizzle: { execute: (q: unknown) => Promise<{ rows: unknown[] }> }
    }
  ).drizzle

const request = (
  route: string,
  body: unknown,
  cookie?: string,
): Promise<Response> =>
  auth.handler(
    new Request(`${env.BETTER_AUTH_URL}/auth${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: env.BETTER_AUTH_URL,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  )

/** Follow a verification link the way a browser would, by its token. */
const openLink = (token: string, cookie?: string): Promise<Response> =>
  auth.handler(
    new Request(
      `${env.BETTER_AUTH_URL}/auth/verify-email?token=${encodeURIComponent(token)}`,
      cookie ? { headers: { cookie } } : {},
    ),
  )

const cookieOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((raw) => raw.split(';')[0])
    .join('; ')

/** The auth rows holding either address. */
const accounts = async (
  one: string,
  other: string,
): Promise<{ email: string; emailVerified: boolean }[]> => {
  const { rows } = await db().execute(
    sql`select "email", "emailVerified" from "auth"."user" where "email" = ${one} or "email" = ${other} order by "email"`,
  )

  return rows as { email: string; emailVerified: boolean }[]
}

/** What a caller can see of an answer. */
const seen = async (response: Response) => ({
  status: response.status,
  body: await response.text(),
  cookies: response.headers.getSetCookie().length,
})

before(async () => {
  payload = await getPayload({ config })
  sql = (await import('@payloadcms/db-postgres/drizzle')).sql
  restoreLog = setAuthLogSink((...line: unknown[]) => {
    logged.push(JSON.stringify(line))
  })

  net.Socket.prototype.connect = function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0]
    const options = (
      typeof first === 'object' && first !== null ? first : {}
    ) as { host?: string; path?: string }
    const local = ['localhost', '127.0.0.1', '::1']

    if (!options.path && options.host && !local.includes(options.host)) {
      outside.push(options.host)
      process.nextTick(() => this.destroy(new Error('refused by the test')))

      return this
    }

    return Reflect.apply(connect, this, args) as net.Socket
  } as typeof connect
})

after(async () => {
  net.Socket.prototype.connect = connect
  restoreLog?.()
  await db().execute(
    sql`delete from "credit_notes" where "invoice_id" in (select "id" from "invoices" where "customer_id" in (select "id" from "customers" where "email" like ${`${RUN}%`}))`,
  )
  await db().execute(
    sql`delete from "invoices" where "customer_id" in (select "id" from "customers" where "email" like ${`${RUN}%`})`,
  )
  await db().execute(
    sql`delete from "customers" where "email" like ${`${RUN}%`}`,
  )
  await db().execute(
    sql`delete from "auth"."user" where "email" like ${`${RUN}%`}`,
  )
})

after(() => guard.end())

describe('with external e-mail off', () => {
  it('the check notices an attempt to reach a provider', async () => {
    await assert.rejects(fetch('https://api.resend.com/emails'))
    assert.deepEqual(outside.splice(0), ['api.resend.com'])
  })

  it('the sender refuses before anything else', async () => {
    const args = {
      kind: 'probe',
      get to(): string {
        return assert.fail('the recipient was read')
      },
      get email(): never {
        return assert.fail('the message was read')
      },
    }

    assert.equal(isEmailSendingAvailable(), false)
    await assert.rejects(sendEmail(args), EmailSendingDisabledError)
    assert.match(logged.join('\n'), /email\.disabled/)
    assert.deepEqual(outside, [])
  })

  it('registration works and sends nothing', async () => {
    const answer = await request('/sign-up/email', {
      email: address('known'),
      password: PASSWORD,
      name: 'Known',
    })

    assert.equal(answer.status, 200)
    assert.deepEqual(outside, [])
  })

  it('a password reset answers the same for a known and an unknown address', async () => {
    const [known, unknown] = [
      await seen(
        await request('/request-password-reset', { email: address('known') }),
      ),
      await seen(
        await request('/request-password-reset', { email: address('nobody') }),
      ),
    ]

    assert.equal(known.status, 200)
    assert.deepEqual(known, unknown)
    assert.deepEqual(outside, [])
  })

  it('a new verification e-mail answers the same for a known and an unknown address', async () => {
    const [known, unknown] = [
      await seen(
        await request('/send-verification-email', { email: address('known') }),
      ),
      await seen(
        await request('/send-verification-email', {
          email: address('nobody'),
        }),
      ),
    ]

    assert.equal(known.status, 200)
    assert.deepEqual(known, unknown)
    assert.deepEqual(outside, [])
  })

  it('a security notice reports that it was not delivered', async () => {
    assert.deepEqual(await notifyPasswordChanged(address('known')), {
      delivered: false,
    })
    assert.deepEqual(outside, [])
  })

  it('the newsletter asks nobody', async () => {
    const outcome = await subscribeToEcomail({
      email: address('news'),
      listId: '1',
      apiKey: 'not-a-key',
    })

    assert.equal(outcome.ok, false)
    assert.deepEqual(outside, [])
  })

  it('the sweep leaves a document that only waits for its e-mail', async () => {
    const customer = await payload.create({
      collection: 'customers',
      overrideAccess: true,
      depth: 0,
      data: {
        email: address('invoice'),
        name: 'Invoice',
        billingCountry: 'CZ',
        preferredLocale: 'cs',
        currency: 'CZK',
      },
    })

    const issue = async (suffix: string): Promise<number> => {
      const { id } = await issueInvoiceForPayment({
        payload,
        customerId: Number(customer.id),
        payment: {
          providerPaymentId: `pi_${RUN}_${suffix}`,
          providerChargeId: `ch_${RUN}_${suffix}`,
          currency: 'CZK',
          amountMinor: 34_900,
          paidAt: new Date('2026-06-01T10:00:00.000Z'),
          method: 'CARD',
          cardBrand: 'visa',
          cardLast4: '4242',
          cardCountry: 'CZ',
        },
        period: {
          planName: 'Start',
          periodStart: new Date('2026-06-01T00:00:00.000Z'),
          periodEnd: new Date('2026-07-01T00:00:00.000Z'),
        },
        now: new Date('2095-06-01T10:00:00.000Z'),
      })

      return Number(id)
    }

    const waitsForEmail = await issue('email')
    const waitsForDocument = await issue('document')

    await payload.update({
      collection: 'invoices',
      id: waitsForEmail,
      overrideAccess: true,
      data: {
        accountingState: 'ISSUED',
        fakturoidNumber: `${RUN}-1`,
        fakturoidDocumentId: `${RUN}-1`,
        pdfStorageKey: `${RUN}/1.pdf`,
      },
    })

    const found = async (emailAvailable: boolean): Promise<number[]> => {
      const rows = await payload.find({
        collection: 'invoices',
        depth: 0,
        pagination: false,
        overrideAccess: true,
        where: {
          and: [
            { customer: { equals: customer.id } },
            sweepWhere({ maxAttempts: 8, emailAvailable }),
          ],
        },
      })

      return rows.docs.map((doc) => Number(doc.id)).sort((a, b) => a - b)
    }

    assert.deepEqual(await found(true), [waitsForEmail, waitsForDocument])
    assert.deepEqual(await found(false), [waitsForDocument])
    assert.deepEqual(outside, [])
  })

  it('direct delivery stores the PDF of an invoice and a credit note, sends nothing and keeps their delivery state', async () => {
    const from = logged.length
    const customer = await payload.create({
      collection: 'customers',
      overrideAccess: true,
      depth: 0,
      data: {
        email: address('direct'),
        name: 'Direct',
        billingCountry: 'CZ',
        preferredLocale: 'cs',
        currency: 'CZK',
      },
    })
    const invoice = await issueInvoiceForPayment({
      payload,
      customerId: Number(customer.id),
      payment: {
        providerPaymentId: `pi_${RUN}_direct`,
        providerChargeId: `ch_${RUN}_direct`,
        currency: 'CZK',
        amountMinor: 34_900,
        paidAt: new Date('2026-06-01T10:00:00.000Z'),
        method: 'CARD',
        cardBrand: 'visa',
        cardLast4: '4242',
        cardCountry: 'CZ',
      },
      period: {
        planName: 'Start',
        periodStart: new Date('2026-06-01T00:00:00.000Z'),
        periodEnd: new Date('2026-07-01T00:00:00.000Z'),
      },
      now: new Date('2095-06-01T10:00:00.000Z'),
    })
    const invoiceId = Number(invoice.id)

    // Synthetic issued documents, written onto the rows with this run's own
    // numbers. The provider below holds exactly these two documents and is
    // the only one asked, so no provider state is shared with another process
    // and no number can collide with another suite's.
    await payload.update({
      collection: 'invoices',
      id: invoiceId,
      overrideAccess: true,
      data: {
        accountingState: 'ISSUED',
        fakturoidNumber: `${RUN}-D1`,
        fakturoidDocumentId: `${RUN}-doc-D1`,
      },
    })

    const credit = await issueCreditNote({
      payload,
      invoiceId,
      amountMinor: 10_000,
      currency: 'CZK',
      reason: 'Syntetický dobropis pro ověření',
    })

    await payload.update({
      collection: 'credit-notes',
      id: credit.id,
      overrideAccess: true,
      data: {
        accountingState: 'ISSUED',
        fakturoidNumber: `${RUN}-C1`,
        fakturoidDocumentId: `${RUN}-doc-C1`,
      },
    })

    const asked: string[] = []
    const port = {
      fetchDocumentPdf: async (documentId: string) => {
        asked.push(documentId)

        return accountingOk({
          ready: true as const,
          pdf: Buffer.from(`%PDF-1.4\n% ${documentId}\n%%EOF\n`, 'latin1'),
        })
      },
    } as unknown as AccountingPort
    const stored = new Map<string, Buffer>()
    const write = async (key: string, body: Buffer): Promise<string> => {
      stored.set(key, body)

      return key
    }

    const state = async (collection: DocumentCollection, id: number) => {
      const row = (await payload.findByID({
        collection,
        id,
        depth: 0,
        overrideAccess: true,
      })) as unknown as Record<string, unknown>

      return {
        deliveryState: row.deliveryState,
        deliveryAttempts: row.deliveryAttempts,
        deliveryError: row.deliveryError ?? null,
        deliveredAt: row.deliveredAt ?? null,
        pdfStorageKey: row.pdfStorageKey ?? null,
      }
    }

    const documents: [DocumentCollection, number, string][] = [
      ['invoices', invoiceId, `${RUN}-doc-D1`],
      ['credit-notes', credit.id, `${RUN}-doc-C1`],
    ]

    for (const [collection, id, documentId] of documents) {
      const before = await state(collection, id)

      assert.deepEqual(before, {
        deliveryState: 'PENDING',
        deliveryAttempts: 0,
        deliveryError: null,
        deliveredAt: null,
        pdfStorageKey: null,
      })

      // The bucket refuses: nothing at all changes on the row.
      await assert.rejects(
        deliverDocument({
          payload,
          collection,
          id,
          port,
          write: async () => {
            throw new Error('synthetic storage failure')
          },
        }),
        /synthetic storage failure/u,
      )
      assert.deepEqual(await state(collection, id), before)

      // The PDF is missing: it is stored, and nothing else is written.
      const first = await deliverDocument({
        payload,
        collection,
        id,
        port,
        write,
      })

      assert.equal(first.delivered, false)
      assert.equal(first.reason, 'EMAIL_DISABLED')
      assert.equal(first.pdfStored, true)
      assert.ok(first.storageKey)
      assert.deepEqual(await state(collection, id), {
        ...before,
        pdfStorageKey: first.storageKey,
      })

      // The PDF is there: the provider is not asked again and the answer is
      // the same, however often the call comes.
      const askedBefore = asked.length

      for (let call = 0; call < 3; call += 1) {
        assert.deepEqual(
          await deliverDocument({ payload, collection, id, port, write }),
          {
            delivered: false,
            pdfStored: false,
            storageKey: first.storageKey,
            reason: 'EMAIL_DISABLED',
          },
        )
      }

      assert.equal(asked.length, askedBefore)
      assert.deepEqual(asked.slice(-2), [documentId, documentId])
      assert.deepEqual(await state(collection, id), {
        ...before,
        pdfStorageKey: first.storageKey,
      })
    }

    assert.equal(stored.size, 2)

    // Nothing reached the sender, and nothing left this computer.
    assert.deepEqual(
      logged.slice(from).filter((line) => line.includes('email.disabled')),
      [],
    )
    assert.deepEqual(outside, [])

    // While e-mail is off the sweep now leaves both documents alone: each has
    // its PDF and only waits for its e-mail.
    for (const [collection, id] of documents) {
      const swept = await payload.find({
        collection,
        depth: 0,
        overrideAccess: true,
        where: {
          and: [
            { id: { equals: id } },
            sweepWhere({ maxAttempts: 8, emailAvailable: false }),
          ],
        },
      })

      assert.equal(swept.totalDocs, 0)
    }
  })

  it('an address change of a verified account asks the current address and changes nothing', async () => {
    const watched = await watchAuthCallbacks(auth)
    const from = logged.length
    const current = address('change')
    const next = address('change-new')

    try {
      const signedUp = await request('/sign-up/email', {
        email: current,
        password: PASSWORD,
        name: 'Change',
      })

      assert.equal(signedUp.status, 200)

      const verification = watched.calls.find(
        (call) =>
          call.callback === 'sendVerificationEmail' && call.to === current,
      )

      assert.ok(verification?.token)
      assert.equal((await openLink(verification.token)).status, 200)

      const signedIn = await request('/sign-in/email', {
        email: current,
        password: PASSWORD,
      })

      assert.equal(signedIn.status, 200)

      const cookie = cookieOf(signedIn)
      const before = watched.calls.length
      const asked = await request(
        '/change-email',
        { newEmail: next, callbackURL: '/ucet?email-zmenen=1' },
        cookie,
      )
      const answer = {
        status: asked.status,
        body: await asked.text(),
        cookies: asked.headers.getSetCookie().length,
      }

      // The library called the confirmation, to the CURRENT address, once.
      const made = watched.calls.slice(before)

      assert.deepEqual(answer, {
        status: 200,
        body: '{"status":true}',
        cookies: 0,
      })
      assert.deepEqual(
        made.map((call) => [call.callback, call.to, call.newEmail]),
        [['sendChangeEmailConfirmation', current, next]],
      )

      const token = made[0]?.token

      assert.ok(token && made[0]?.url?.includes(token))

      // Nothing changed: the account still has its verified address.
      assert.deepEqual(await accounts(current, next), [
        { email: current, emailVerified: true },
      ])

      // A taken address gets the same answer, and nobody is asked anything.
      const taken = await request(
        '/change-email',
        { newEmail: address('known'), callbackURL: '/ucet?email-zmenen=1' },
        cookie,
      )

      assert.deepEqual(
        {
          status: taken.status,
          body: await taken.text(),
          cookies: taken.headers.getSetCookie().length,
        },
        answer,
      )
      assert.equal(watched.calls.length, before + 1)

      // The token went nowhere a caller or the logs can see, and is not kept.
      const visible = [
        answer.body,
        JSON.stringify([...asked.headers]),
        logged.slice(from).join('\n'),
      ].join('\n')

      assert.equal(visible.includes(token), false)

      const { rows } = await db().execute(
        sql`select count(*)::int as "n" from "auth"."verification" where position(${token} in "identifier") > 0 or position(${token} in "value") > 0`,
      )

      assert.deepEqual(rows, [{ n: 0 }])

      // The library's own second step, driven with the tokens it handed out:
      // the current address confirms, then the NEW address is asked, and only
      // that link moves the account.
      assert.equal((await openLink(token, cookie)).status, 200)

      const second = watched.calls.slice(before + 1)

      assert.deepEqual(
        second.map((call) => [call.callback, call.to]),
        [['sendVerificationEmail', next]],
      )
      assert.deepEqual(await accounts(current, next), [
        { email: current, emailVerified: true },
      ])

      assert.ok(second[0]?.token)
      assert.equal((await openLink(second[0].token, cookie)).status, 200)
      assert.deepEqual(await accounts(current, next), [
        { email: next, emailVerified: true },
      ])
      assert.deepEqual(outside, [])
    } finally {
      watched.restore()
    }
  })

  it('a completed password reset answers as done; its notice is refused unbuilt', async () => {
    const watched = await watchAuthCallbacks(auth)
    const from = logged.length
    const who = address('known')

    try {
      const requested = await request('/request-password-reset', {
        email: who,
        redirectTo: '/obnova-hesla',
      })

      assert.equal(requested.status, 200)

      const reset = watched.calls.find(
        (call) => call.callback === 'sendResetPassword' && call.to === who,
      )

      assert.ok(reset?.token && reset.url?.includes(reset.token))

      const done = await request('/reset-password', {
        newPassword: NEW_PASSWORD,
        token: reset.token,
      })
      const body = await done.text()

      assert.equal(done.status, 200)
      assert.deepEqual(JSON.parse(body), { status: true })
      assert.deepEqual(
        watched.calls
          .filter((call) => call.callback === 'onPasswordReset')
          .map((call) => call.to),
        [who],
      )

      const lines = logged.slice(from)

      assert.ok(
        lines.some(
          (line) =>
            line.includes('"email.disabled"') &&
            line.includes('"password_changed"'),
        ),
        'the notice was refused by the switch',
      )
      assert.equal(
        lines.some((line) => line.includes('email.render_failed')),
        false,
      )
      assert.equal(`${body}\n${lines.join('\n')}`.includes(reset.token), false)

      // The new password is the one that works now.
      const signedIn = await request('/sign-in/email', {
        email: who,
        password: NEW_PASSWORD,
      })

      assert.equal(signedIn.status, 200)
      assert.deepEqual(outside, [])
    } finally {
      watched.restore()
    }
  })
})
