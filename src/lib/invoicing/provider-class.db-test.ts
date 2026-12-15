/**
 * Row class against the provider, on the real database.
 *
 * What only Postgres can prove: that a refused row is left exactly as it was
 * stored, with no number, no document id and an untouched operator snapshot;
 * that FAILED takes it out of the delivery sweep's selection; and that a
 * real row kept waiting under the fake still gets exactly one document once
 * the real provider is configured again, with the number then locked.
 *
 * The real provider is only ever a configuration value here. Every document
 * comes from the injected fake port; nothing leaves the process.
 *
 * Run with `pnpm test:db`.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'

import { getPayload, type Payload } from 'payload'

import type * as PayloadDrizzle from '@payloadcms/db-postgres/drizzle'

import config from '@/payload.config'
import { env } from '@/lib/env'
import { openDisposableDatabase } from '@/lib/testing/disposable-database'
import { createFakeAccountingPort } from '@/lib/accounting/fake-adapter'
import type { ConfirmedPayment } from '@/lib/invoicing/confirmed-payment'
import { issueInvoiceForPayment } from '@/lib/invoicing/issue'
import { ensureInvoiceDocument } from '@/lib/invoicing/accounting-document'

const guard = await openDisposableDatabase(env.DATABASE_URL)
const RUN = `dbtest-pclass-${Date.now()}`

/**
 * One year per test file (see invoicing.db-test.ts): 2099 invariants,
 * 2098 checks, 2097 refunds, 2096 invoicing, 2095 this file.
 */
const TEST_YEAR = 2095

let payload: Payload
let sql: typeof PayloadDrizzle.sql

const db = () =>
  (
    payload.db as unknown as {
      drizzle: { execute: (q: unknown) => Promise<unknown> }
    }
  ).drizzle

const originalProvider = process.env.ACCOUNTING_PROVIDER

const useProvider = (value: string | undefined): void => {
  if (value === undefined) delete process.env.ACCOUNTING_PROVIDER
  else process.env.ACCOUNTING_PROVIDER = value
}

before(async () => {
  payload = await getPayload({ config })
  sql = (await import('@payloadcms/db-postgres/drizzle')).sql
})

afterEach(() => useProvider(originalProvider))

after(async () => {
  // Raw SQL: invoices refuse deletion by design. Scoped by this run's
  // customers, as in invoicing.db-test.ts.
  await db().execute(
    sql`DELETE FROM "invoices"
        WHERE "customer_id" IN (
          SELECT "id" FROM "customers" WHERE "email" LIKE ${`${RUN}%`}
        )`,
  )
  await db().execute(
    sql`DELETE FROM "customers" WHERE "email" LIKE ${`${RUN}%`}`,
  )
})

after(() => guard.end())

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

let counter = 0

const makeCustomer = async (suffix: string) =>
  payload.create({
    collection: 'customers',
    overrideAccess: true,
    depth: 0,
    data: {
      email: `${RUN}-${suffix}-${++counter}@example.test`,
      name: `Zkušební Zákazník ${suffix}`,
      billingCountry: 'CZ',
      preferredLocale: 'cs',
      currency: 'CZK',
    },
  })

const payment = (): ConfirmedPayment => ({
  providerPaymentId: `pi_${RUN}_${String(++counter)}`,
  providerChargeId: `ch_${RUN}`,
  currency: 'CZK',
  amountMinor: 34_900,
  paidAt: new Date(`${String(TEST_YEAR)}-06-01T10:00:00.000Z`),
  method: 'CARD',
  cardBrand: 'visa',
  cardLast4: '4242',
  cardCountry: 'CZ',
})

/** A row written by the real issuing path, under whatever is configured now. */
const issueRow = async (suffix: string): Promise<number> => {
  const customer = await makeCustomer(suffix)
  const issued = await issueInvoiceForPayment({
    payload,
    customerId: Number(customer.id),
    payment: payment(),
    period: {
      planName: 'Start',
      periodStart: new Date(`${String(TEST_YEAR)}-06-01T00:00:00.000Z`),
      periodEnd: new Date(`${String(TEST_YEAR)}-07-01T00:00:00.000Z`),
    },
    now: new Date(`${String(TEST_YEAR)}-06-01T10:00:00.000Z`),
  })

  assert.equal(issued.created, true)

  return issued.id
}

const readRow = async (id: number) =>
  payload.findByID({
    collection: 'invoices',
    id,
    overrideAccess: true,
    depth: 0,
  })

/** The delivery sweep's own selection (route.ts), narrowed to one row. */
const sweepSelects = async (id: number): Promise<boolean> => {
  const found = await payload.find({
    collection: 'invoices',
    depth: 0,
    limit: 1,
    pagination: false,
    overrideAccess: true,
    where: {
      and: [
        { id: { equals: id } },
        { deliveryState: { not_equals: 'SENT' } },
        { deliveryAttempts: { less_than: 8 } },
        { accountingState: { not_equals: 'FAILED' } },
      ],
    },
  })

  return found.docs.length === 1
}

/* ========================================================================== */

describe('[corrective] a TEST row after a switch to the real provider (AC-14)', () => {
  it('is refused, left as stored, and leaves the sweep', async () => {
    useProvider('FAKE')

    const id = await issueRow('test-row')
    const written = await readRow(id)

    assert.equal(written.operatorSnapshot.businessId, '00000000')
    assert.equal(await sweepSelects(id), true)

    useProvider('FAKTUROID')

    const port = createFakeAccountingPort()
    const outcome = await ensureInvoiceDocument({ payload, id, port })

    assert.equal(outcome.reason, 'TEST_ROW_UNDER_REAL_PROVIDER')
    assert.equal(port.fake.documents().length, 0)
    assert.equal(port.fake.subjects().length, 0)

    const stored = await readRow(id)

    assert.equal(stored.accountingState, 'FAILED')
    assert.equal(stored.fakturoidNumber ?? null, null)
    assert.equal(stored.fakturoidDocumentId ?? null, null)
    assert.deepEqual(stored.operatorSnapshot, written.operatorSnapshot)
    assert.equal(await sweepSelects(id), false)
  })
})

describe('[corrective] a LIVE row while the fake is configured (AC-15)', () => {
  it('waits, then gets exactly one document once the real provider is back', async () => {
    // Writing a LIVE row only builds the snapshot; no adapter is created.
    useProvider('FAKTUROID')

    const id = await issueRow('live-row')
    const written = await readRow(id)

    assert.equal(written.operatorSnapshot.businessId.length, 8)
    assert.notEqual(written.operatorSnapshot.businessId, '00000000')

    useProvider('FAKE')

    const waiting = createFakeAccountingPort()
    const refused = await ensureInvoiceDocument({ payload, id, port: waiting })

    assert.equal(refused.reason, 'LIVE_ROW_UNDER_FAKE_PROVIDER')
    assert.equal(waiting.fake.documents().length, 0)

    const pending = await readRow(id)

    assert.equal(pending.accountingState, 'PENDING')
    assert.equal(pending.fakturoidNumber ?? null, null)
    assert.equal(await sweepSelects(id), true, 'still waiting for the fix')

    // The configuration is fixed. The injected port is the fake again: the
    // point is that the row now goes through, once.
    useProvider('FAKTUROID')

    const port = createFakeAccountingPort()
    const issued = await ensureInvoiceDocument({ payload, id, port })

    assert.equal(issued.reason, 'ISSUED')
    assert.equal(port.fake.documents().length, 1)

    const again = await ensureInvoiceDocument({ payload, id, port })

    assert.equal(again.reason, 'ALREADY_ISSUED')
    assert.equal(port.fake.documents().length, 1, 'exactly one document')

    const stored = await readRow(id)

    assert.equal(stored.accountingState, 'ISSUED')
    assert.equal(stored.fakturoidNumber, issued.number)
    assert.deepEqual(stored.operatorSnapshot, written.operatorSnapshot)

    // The number is locked once set, as before this change.
    await assert.rejects(() =>
      payload.update({
        collection: 'invoices',
        id,
        overrideAccess: true,
        data: { fakturoidNumber: 'OTHER-0001' },
      }),
    )
  })
})

describe('[corrective] an AMBIGUOUS legacy row (AC-16)', () => {
  it('is refused under the fake, marked FAILED, and nothing else changes', async () => {
    useProvider('FAKE')

    const customer = await makeCustomer('legacy-row')
    // The placeholders the code before PR51 stored outside production.
    const legacySnapshot = {
      legalName: 'TODO: registered business name',
      address: 'TODO: street and number, TODO: postal code TODO: city',
      businessId: 'TODO: 8-digit IČO',
      taxId: null,
      vatRegistered: false,
      email: 'TODO: info@sazejchytre.cz',
    }

    const created = await payload.create({
      collection: 'invoices',
      overrideAccess: true,
      depth: 0,
      data: {
        accountingState: 'PENDING',
        customer: customer.id,
        issuedAt: `${String(TEST_YEAR)}-06-01T10:00:00.000Z`,
        taxableSupplyDate: `${String(TEST_YEAR)}-06-01T00:00:00.000Z`,
        currency: 'CZK',
        subtotalMinor: 34_900,
        taxMinor: 0,
        totalMinor: 34_900,
        taxTreatment: 'NONE_NOT_VAT_REGISTERED',
        taxRateBasisPoints: 0,
        providerPaymentId: `pi_${RUN}_legacy`,
        deliveryState: 'PENDING',
        deliveryAttempts: 0,
        status: 'ISSUED',
        serviceSnapshot: {
          planName: 'Start',
          description: 'Předplatné služby – tarif Start',
          periodStart: `${String(TEST_YEAR)}-06-01T00:00:00.000Z`,
          periodEnd: `${String(TEST_YEAR)}-07-01T00:00:00.000Z`,
        },
        paymentSnapshot: {
          method: 'CARD',
          paidAt: `${String(TEST_YEAR)}-06-01T10:00:00.000Z`,
        },
        operatorSnapshot: legacySnapshot,
        customerSnapshot: {
          name: 'Zkušební Zákazník',
          email: customer.email,
          country: 'CZ',
        },
      },
    })

    const port = createFakeAccountingPort()
    const outcome = await ensureInvoiceDocument({
      payload,
      id: created.id,
      port,
    })

    assert.equal(outcome.reason, 'ROW_CLASS_AMBIGUOUS')
    assert.equal(port.fake.documents().length, 0)

    const stored = await readRow(created.id)

    assert.equal(stored.accountingState, 'FAILED')
    assert.equal(stored.fakturoidNumber ?? null, null)
    assert.equal(stored.operatorSnapshot.legalName, legacySnapshot.legalName)
    assert.equal(stored.operatorSnapshot.businessId, legacySnapshot.businessId)
    assert.equal(await sweepSelects(created.id), false)
  })
})
