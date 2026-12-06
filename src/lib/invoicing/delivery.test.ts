/**
 * Direct delivery of an invoice or a credit note while e-mail is off (R6).
 *
 * The real `deliverDocument` with the real switch, which is off. Doubles stand
 * in for Payload, the accounting provider and the bucket, nothing else. Every
 * connection that would leave this computer is refused and written down, so
 * reading the attachment back from R2 or reaching for an e-mail provider would
 * show up here. The sender's own refusal is logged; that log stays empty too,
 * because nothing is handed to the sender at all.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, afterEach, before, describe, it } from 'node:test'

import {
  createFakeAccountingPort,
  type FakeAccountingPort,
} from '../accounting/fake-adapter.ts'
import { isEmailSendingAvailable } from '../auth/email.ts'
import { setAuthLogSink } from '../auth/logging.ts'
import {
  ensureCreditNoteDocument,
  ensureInvoiceDocument,
} from './accounting-document.ts'
import { deliverDocument, type DocumentCollection } from './delivery.ts'

/* -------------------------------------------------------------------------- */
/* Nothing leaves                                                             */
/* -------------------------------------------------------------------------- */

const outside: string[] = []
const logged: string[] = []
const connect = net.Socket.prototype.connect
let restoreLog: (() => void) | undefined

before(() => {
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

    if (!options.path) {
      outside.push(options.host ?? 'unknown')
      process.nextTick(() => this.destroy(new Error('refused by the test')))

      return this
    }

    return Reflect.apply(connect, this, args) as net.Socket
  } as typeof connect
})

after(() => {
  net.Socket.prototype.connect = connect
  restoreLog?.()
})

afterEach(() => {
  const left = outside.splice(0)
  const handed = logged.splice(0)

  assert.deepEqual(left, [], 'a connection tried to leave this computer')
  assert.deepEqual(handed, [], 'something was handed to the e-mail sender')
})

/* -------------------------------------------------------------------------- */
/* A Payload double that remembers every write                                */
/* -------------------------------------------------------------------------- */

type Row = Record<string, unknown> & { id: number }

const createPayloadDouble = (seed: Record<string, Row[]>) => {
  const store = new Map<string, Row[]>(Object.entries(seed))
  const writes: { collection: string; data: Record<string, unknown> }[] = []

  const rows = (collection: string): Row[] => store.get(collection) ?? []

  const find = (collection: string, id: number): Row => {
    const found = rows(collection).find((row) => row.id === Number(id))

    if (!found) throw new Error(`${collection}/${String(id)} not found`)

    return found
  }

  const payload = {
    findByID: async ({ collection, id }: { collection: string; id: number }) =>
      // A copy, as a database read would be: later writes must not leak into
      // what the caller already holds.
      structuredClone(find(collection, id)),
    update: async ({
      collection,
      id,
      data,
    }: {
      collection: string
      id: number
      data: Record<string, unknown>
    }) => {
      writes.push({ collection, data })

      return Object.assign(find(collection, id), data)
    },
  }

  return { payload: payload as never, rows, writes }
}

const deliveryOf = (row: Row | undefined) => ({
  deliveryState: row?.deliveryState,
  deliveryAttempts: row?.deliveryAttempts,
  deliveryError: row?.deliveryError,
  deliveredAt: row?.deliveredAt,
})

const untouched = {
  deliveryState: 'PENDING',
  deliveryAttempts: 0,
  deliveryError: null,
  deliveredAt: null,
}

/* -------------------------------------------------------------------------- */
/* Synthetic documents                                                        */
/* -------------------------------------------------------------------------- */

const invoiceRow = (overrides: Partial<Row> = {}): Row => ({
  id: 42,
  customer: 7,
  currency: 'CZK',
  totalMinor: 79_900,
  issuedAt: '2026-10-16T09:00:00.000Z',
  taxableSupplyDate: '2026-10-16T00:00:00.000Z',
  accountingState: 'PENDING',
  fakturoidDocumentId: null,
  fakturoidNumber: null,
  pdfStorageKey: null,
  customerSnapshot: { email: 'zakaznik@example.test', name: 'Syntetický' },
  serviceSnapshot: {
    planName: 'PRO',
    description: 'Předplatné služby – tarif PRO',
    periodStart: '2026-10-16T00:00:00.000Z',
    periodEnd: '2026-11-15T00:00:00.000Z',
  },
  paymentSnapshot: { paidAt: '2026-10-16T09:30:00.000Z' },
  ...untouched,
  ...overrides,
})

const creditNoteRow = (overrides: Partial<Row> = {}): Row => ({
  id: 9,
  invoice: 42,
  currency: 'CZK',
  amountMinor: 79_900,
  reason: 'Vrácení platby, syntetický případ',
  issuedAt: '2026-10-20T10:00:00.000Z',
  accountingState: 'PENDING',
  fakturoidDocumentId: null,
  fakturoidNumber: null,
  pdfStorageKey: null,
  ...untouched,
  ...overrides,
})

const noWait = async (): Promise<void> => {
  /* no waiting between PDF polls */
}

/**
 * An issued invoice and an issued credit note for it, both issued by the same
 * fake provider the delivery then asks for the PDF: one provider, one process,
 * so no document is unknown to it.
 */
const world = async (
  overrides: {
    invoice?: Partial<Row>
    creditNote?: Partial<Row>
    port?: FakeAccountingPort
  } = {},
) => {
  const double = createPayloadDouble({
    invoices: [invoiceRow(overrides.invoice ?? {})],
    customers: [
      {
        id: 7,
        email: 'zakaznik@example.test',
        name: 'Syntetický zákazník',
        billingCountry: 'CZ',
        fakturoidSubjectId: null,
      },
    ],
    'credit-notes': [creditNoteRow(overrides.creditNote ?? {})],
  })
  const port = overrides.port ?? createFakeAccountingPort()

  const invoice = await ensureInvoiceDocument({
    payload: double.payload,
    id: 42,
    port,
  })
  const creditNote = await ensureCreditNoteDocument({
    payload: double.payload,
    id: 9,
    port,
  })

  assert.equal(invoice.reason, 'ISSUED')
  assert.equal(creditNote.reason, 'ISSUED')

  // Only what the delivery writes is of interest from here on.
  double.writes.length = 0

  const stored: { key: string; body: Buffer }[] = []
  const write = async (key: string, body: Buffer): Promise<string> => {
    stored.push({ key, body })

    return key
  }

  const deliver = (collection: DocumentCollection, id: number) =>
    deliverDocument({
      payload: double.payload,
      collection,
      id,
      port,
      write,
      sleep: noWait,
    })

  return { ...double, port, stored, write, deliver }
}

const DOCUMENTS = [
  { label: 'an invoice', collection: 'invoices', id: 42 },
  { label: 'a credit note', collection: 'credit-notes', id: 9 },
] as const

/* -------------------------------------------------------------------------- */

describe('direct delivery while e-mail is off', () => {
  it('runs with the real switch, which is off', () => {
    assert.equal(isEmailSendingAvailable(), false)
  })

  for (const { label, collection, id } of DOCUMENTS) {
    describe(label, () => {
      it('stores a missing PDF, prepares nothing to send and keeps the delivery state', async () => {
        const { deliver, rows, stored, writes } = await world()

        const outcome = await deliver(collection, id)

        assert.equal(outcome.delivered, false)
        assert.equal(outcome.reason, 'EMAIL_DISABLED')
        assert.equal(outcome.pdfStored, true)
        assert.ok(outcome.storageKey)

        const row = rows(collection)[0]

        assert.equal(row?.pdfStorageKey, outcome.storageKey)
        assert.deepEqual(deliveryOf(row), untouched)

        assert.equal(stored.length, 1)
        assert.equal(stored[0]?.key, outcome.storageKey)
        assert.equal(stored[0]?.body.subarray(0, 5).toString('latin1'), '%PDF-')

        // The PDF key is the only thing written.
        assert.deepEqual(
          writes.map((write) => Object.keys(write.data)),
          [['pdfStorageKey']],
        )
      })

      it('leaves an already stored PDF as it is and writes nothing', async () => {
        const { deliver, port, rows, stored, writes } = await world()
        const first = await deliver(collection, id)
        const asked = port.fake
          .documents()
          .map((document) => document.providerDocumentId)

        writes.length = 0

        const second = await deliver(collection, id)

        assert.deepEqual(second, {
          delivered: false,
          pdfStored: false,
          storageKey: first.storageKey,
          reason: 'EMAIL_DISABLED',
        })
        assert.equal(stored.length, 1, 'a second copy of one document')
        assert.deepEqual(writes, [])
        assert.deepEqual(deliveryOf(rows(collection)[0]), untouched)
        assert.deepEqual(
          port.fake.documents().map((document) => document.providerDocumentId),
          asked,
        )
      })

      it('gives the same answer however often it is called', async () => {
        const { deliver, rows, stored } = await world()
        const first = await deliver(collection, id)
        const again = await Promise.all([
          deliver(collection, id),
          deliver(collection, id),
          deliver(collection, id),
        ])

        for (const outcome of again) {
          assert.equal(outcome.reason, 'EMAIL_DISABLED')
          assert.equal(outcome.storageKey, first.storageKey)
          assert.equal(outcome.delivered, false)
        }

        assert.equal(stored.length, 1)
        assert.deepEqual(deliveryOf(rows(collection)[0]), untouched)
      })

      it('keeps an earlier failure exactly as it was recorded', async () => {
        const earlier = {
          deliveryState: 'FAILED',
          deliveryAttempts: 3,
          deliveryError: 'EMAIL_FAILED_RETRYABLE: synthetic earlier failure',
          deliveredAt: null,
        }
        const { deliver, rows } = await world({
          invoice: earlier,
          creditNote: earlier,
        })

        const outcome = await deliver(collection, id)

        assert.equal(outcome.reason, 'EMAIL_DISABLED')
        assert.deepEqual(deliveryOf(rows(collection)[0]), earlier)
      })

      it('changes no delivery state when the PDF cannot be stored, and stores it on the next call', async () => {
        const { deliver, payload, port, rows, stored, writes } = await world()

        await assert.rejects(
          deliverDocument({
            payload,
            collection,
            id,
            port,
            sleep: noWait,
            write: async () => {
              throw new Error('synthetic storage failure')
            },
          }),
          /synthetic storage failure/u,
        )

        assert.equal(rows(collection)[0]?.pdfStorageKey, null)
        assert.deepEqual(deliveryOf(rows(collection)[0]), untouched)
        assert.deepEqual(writes, [])

        const retried = await deliver(collection, id)

        assert.equal(retried.reason, 'EMAIL_DISABLED')
        assert.equal(retried.pdfStored, true)
        assert.equal(stored.length, 1)
        assert.deepEqual(deliveryOf(rows(collection)[0]), untouched)
      })

      it('changes no delivery state when the provider has no PDF yet', async () => {
        const { deliver, rows, stored, writes } = await world({
          port: createFakeAccountingPort({ pdfAttemptsBeforeReady: 999 }),
        })

        const outcome = await deliver(collection, id)

        assert.equal(outcome.delivered, false)
        assert.equal(outcome.pdfStored, false)
        assert.equal(outcome.storageKey, null)
        assert.equal(outcome.reason, 'PDF_PDF_GENERATING')
        assert.equal(stored.length, 0)
        assert.deepEqual(writes, [])
        assert.deepEqual(deliveryOf(rows(collection)[0]), untouched)
      })

      it('changes no delivery state when the provider refuses the PDF', async () => {
        const { deliver, port, rows, writes } = await world()

        port.fake.scriptFailure({ code: 'DOCUMENT_NOT_FOUND' })

        const outcome = await deliver(collection, id)

        assert.equal(outcome.delivered, false)
        assert.equal(outcome.storageKey, null)
        assert.match(outcome.reason ?? '', /^PDF_/u)
        assert.notEqual(outcome.reason, 'PDF_PDF_GENERATING')
        assert.deepEqual(writes, [])
        assert.deepEqual(deliveryOf(rows(collection)[0]), untouched)
      })
    })
  }

  it('still answers NO_ACCOUNTING_DOCUMENT before anything else', async () => {
    const port = createFakeAccountingPort()
    const { payload, rows, writes } = createPayloadDouble({
      invoices: [invoiceRow()],
    })

    const outcome = await deliverDocument({
      payload,
      collection: 'invoices',
      id: 42,
      port,
      sleep: noWait,
      write: async () => {
        throw new Error('nothing may be stored for an unissued document')
      },
    })

    assert.deepEqual(outcome, {
      delivered: false,
      pdfStored: false,
      storageKey: null,
      reason: 'NO_ACCOUNTING_DOCUMENT',
    })
    assert.deepEqual(writes, [])
    assert.deepEqual(port.fake.documents(), [])
    assert.deepEqual(deliveryOf(rows('invoices')[0]), untouched)
  })

  it('still answers ALREADY_SENT for a document that was sent', async () => {
    const { deliver, rows, stored, writes } = await world({
      invoice: {
        deliveryState: 'SENT',
        deliveryAttempts: 1,
        deliveredAt: '2026-10-16T10:00:00.000Z',
        pdfStorageKey: 'invoices/2026/sent.pdf',
      },
    })

    const outcome = await deliver('invoices', 42)

    assert.deepEqual(outcome, {
      delivered: false,
      pdfStored: false,
      storageKey: 'invoices/2026/sent.pdf',
      reason: 'ALREADY_SENT',
    })
    assert.equal(stored.length, 0)
    assert.deepEqual(writes, [])
    assert.equal(rows('invoices')[0]?.deliveryState, 'SENT')
    assert.equal(rows('invoices')[0]?.deliveryAttempts, 1)
  })
})
