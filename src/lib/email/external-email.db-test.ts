/**
 * While e-mail is off, the real flows send nothing, and the answers do not say
 * whether an address has an account.
 *
 * The real sender runs here: the transport is NOT replaced. Every connection
 * that does not go to this computer is refused and written down, below
 * `fetch` and every SDK. The first test proves that this notices an attempt.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { sql as drizzleSql } from '@payloadcms/db-postgres/drizzle'
import { getPayload, type Payload } from 'payload'

import config from '@/payload.config'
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
import { issueInvoiceForPayment } from '@/lib/invoicing/issue'
import { sweepWhere } from '@/lib/invoicing/sweep'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'

const guard = await openDisposableDatabase(env.DATABASE_URL)
const RUN = `dbtest-mail-${Date.now().toString(36)}`
const PASSWORD = 'tajne-dlouhe-heslo-2026'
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

const request = (route: string, body: unknown): Promise<Response> =>
  auth.handler(
    new Request(`${env.BETTER_AUTH_URL}/auth${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: env.BETTER_AUTH_URL,
      },
      body: JSON.stringify(body),
    }),
  )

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
})
