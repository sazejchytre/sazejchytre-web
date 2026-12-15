/**
 * Which rows may become accounting documents under which provider.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE PROPERTY UNDER TEST
 *
 * A row records which kind of document it is meant for at the moment it is
 * written: a test row carries the synthetic operator snapshot, a real row
 * carries the operator's identity. The provider is looked up again later,
 * when the document is issued. If the configuration changed in between, the
 * row must not reach the provider at all:
 *
 *  - a TEST row must never get a real, permanently numbered document;
 *  - a LIVE row must never get a `TEST-` number, which `lockOnceSet` would
 *    then keep for good;
 *  - a row that is neither (AMBIGUOUS) waits for a person.
 *
 * Three groups, named in each `describe`:
 *
 *  - [unit]        the classification itself;
 *  - [corrective]  behaviour this change corrects. These fail on the code
 *                  before it, and pass after;
 *  - [protective]  behaviour that already worked and must not change. These
 *                  pass on both.
 *
 * No network and no `payload` runtime: an in-memory Payload double and the
 * fake accounting port, wrapped so every call to it is recorded. The provider
 * configuration is switched per test through `ACCOUNTING_PROVIDER`, which is
 * what the code under test reads. FAKTUROID is only ever a configuration
 * value here; no real adapter is created and nothing leaves the process.
 *
 * Imported as namespaces so this file also loads against the code before the
 * change, where the [unit] exports do not exist yet.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import * as synthetic from '../accounting/synthetic.ts'
import { createFakeAccountingPort } from '../accounting/fake-adapter.ts'
import {
  ACCOUNTING_PORT_OPERATIONS,
  type AccountingPort,
} from '../accounting/port.ts'
import { OPERATOR, formatOperatorAddress } from '../legal/operator.ts'
import {
  ACCOUNTING_REASONS,
  ensureCreditNoteDocument,
  ensureInvoiceDocument,
} from './accounting-document.ts'

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The stored synthetic marker, typed out on purpose.
 *
 * It is stored data, not copy: every test row written since PR51 carries
 * exactly these values, and classifying old rows depends on them never
 * changing. Pinned here so a change shows up as a failing test.
 */
const TEST_SNAPSHOT = {
  legalName: 'TEST – NENÍ ÚČETNÍ DOKLAD',
  address: 'TEST',
  businessId: '00000000',
  taxId: null,
  vatRegistered: false,
  email: 'test@example.invalid',
} as const

/** What a row written with the real provider configured carries. */
const LIVE_SNAPSHOT = {
  legalName: OPERATOR.name,
  address: formatOperatorAddress(),
  businessId: OPERATOR.ico,
  taxId: null,
  vatRegistered: OPERATOR.vatPayer,
  email: OPERATOR.email,
}

/**
 * What the code before PR51 stored outside production: the placeholders of
 * the time, copied verbatim.
 */
const LEGACY_SNAPSHOT = {
  legalName: 'TODO: registered business name',
  address: 'TODO: street and number, TODO: postal code TODO: city',
  businessId: 'TODO: 8-digit IČO',
  taxId: null,
  vatRegistered: false,
  email: 'TODO: info@sazejchytre.cz',
}

type Row = Record<string, unknown> & { id: number }

const invoiceRow = (overrides: Partial<Row> = {}): Row => ({
  id: 42,
  customer: 7,
  currency: 'CZK',
  totalMinor: 34_900,
  issuedAt: '2026-10-16T09:00:00.000Z',
  taxableSupplyDate: '2026-10-16T00:00:00.000Z',
  accountingState: 'PENDING',
  fakturoidDocumentId: null,
  fakturoidNumber: null,
  pdfStorageKey: null,
  serviceSnapshot: {
    planName: 'Start',
    description: 'Předplatné služby – tarif Start',
    periodStart: '2026-10-16T00:00:00.000Z',
    periodEnd: '2026-11-15T00:00:00.000Z',
  },
  paymentSnapshot: { paidAt: '2026-10-16T09:30:00.000Z' },
  operatorSnapshot: { ...TEST_SNAPSHOT },
  ...overrides,
})

const customerRow = (): Row => ({
  id: 7,
  email: 'zakaznik@example.test',
  name: 'Zkušební Zákazník',
  billingCountry: 'CZ',
  fakturoidSubjectId: null,
})

const creditNoteRow = (): Row => ({
  id: 9,
  invoice: 42,
  currency: 'CZK',
  amountMinor: 34_900,
  reason: 'Vrácení platby na žádost zákazníka',
  issuedAt: '2026-10-20T10:00:00.000Z',
  accountingState: 'PENDING',
  fakturoidDocumentId: null,
  fakturoidNumber: null,
})

/** A Payload double that keeps every update, so "no write" can be asserted. */
const createWorld = (seed: Record<string, Row[]>) => {
  const store = new Map<string, Row[]>(
    Object.entries(seed).map(([collection, rows]) => [
      collection,
      rows.map((row) => structuredClone(row)),
    ]),
  )
  const updates: { collection: string; id: number; data: unknown }[] = []

  const rows = (collection: string): Row[] => store.get(collection) ?? []

  const find = (collection: string, id: number): Row => {
    const found = rows(collection).find((row) => row.id === Number(id))

    if (!found) throw new Error(`${collection}/${String(id)} not found`)

    return found
  }

  const payload = {
    findByID: async ({ collection, id }: { collection: string; id: number }) =>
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
      updates.push({ collection, id: Number(id), data: structuredClone(data) })

      return Object.assign(find(collection, id), data)
    },
  }

  return { payload: payload as never, rows, updates }
}

/** The fake port, with every call to a port operation recorded. */
const recordingPort = () => {
  const port = createFakeAccountingPort()
  const calls: string[] = []
  const operations: readonly string[] = ACCOUNTING_PORT_OPERATIONS

  const recorded = new Proxy(port, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver)

      if (
        typeof value === 'function' &&
        operations.includes(String(property))
      ) {
        return (...args: unknown[]) => {
          calls.push(String(property))

          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      }

      return value
    },
  })

  return { port: recorded as AccountingPort, fake: port.fake, raw: port, calls }
}

/** Give the fake an invoice document, so a correction has something to correct. */
const fakeInvoiceDocument = async (
  port: ReturnType<typeof createFakeAccountingPort>,
): Promise<{ providerDocumentId: string; providerSubjectId: string }> => {
  const subject = await port.ensureSubject({
    customId: 'cust-7',
    name: 'Zkušební Zákazník',
    email: 'zakaznik@example.test',
  })

  assert.ok(subject.ok)

  const issued = await port.issueInvoice({
    customId: 'inv-42',
    providerSubjectId: subject.value.providerSubjectId,
    currency: 'CZK',
    lines: [{ name: 'Předplatné', unitPriceMinor: 34_900, quantity: 1 }],
    issuedOn: new Date('2026-10-16T09:00:00.000Z'),
    taxableFulfillmentDue: new Date('2026-10-16T00:00:00.000Z'),
    alreadyPaid: true,
    paidOn: new Date('2026-10-16T09:30:00.000Z'),
    paymentMethod: 'CARD',
  })

  assert.ok(issued.ok)

  return {
    providerDocumentId: issued.value.document.providerDocumentId,
    providerSubjectId: subject.value.providerSubjectId,
  }
}

const originalProvider = process.env.ACCOUNTING_PROVIDER

const useProvider = (value: string | undefined): void => {
  if (value === undefined) delete process.env.ACCOUNTING_PROVIDER
  else process.env.ACCOUNTING_PROVIDER = value
}

afterEach(() => useProvider(originalProvider))

/* -------------------------------------------------------------------------- */
/* [unit] Classification                                                      */
/* -------------------------------------------------------------------------- */

describe('[unit] the operator snapshot class', () => {
  const classify = (snapshot: unknown) =>
    synthetic.classifyOperatorSnapshot(snapshot)

  it('is TEST only for the exact stored marker (AC-1)', () => {
    assert.equal(classify(TEST_SNAPSHOT), 'TEST')
    assert.equal(classify({ ...TEST_SNAPSHOT, taxId: undefined }), 'TEST')
    assert.deepEqual(synthetic.SYNTHETIC_OPERATOR_SNAPSHOT, TEST_SNAPSHOT)
  })

  it('is AMBIGUOUS when any one field of the marker differs (AC-1)', () => {
    const variants: Record<string, unknown>[] = [
      // The customer-facing label is NOT the stored marker.
      { ...TEST_SNAPSHOT, legalName: 'TEST – není účetní doklad' },
      { ...TEST_SNAPSHOT, address: 'Test' },
      { ...TEST_SNAPSHOT, businessId: '00000001' },
      { ...TEST_SNAPSHOT, taxId: 'CZ00000000' },
      { ...TEST_SNAPSHOT, vatRegistered: true },
      { ...TEST_SNAPSHOT, email: 'test@example.com' },
    ]

    for (const variant of variants) {
      assert.equal(classify(variant), 'AMBIGUOUS', JSON.stringify(variant))
    }

    const { email: _email, ...withoutEmail } = TEST_SNAPSHOT

    assert.equal(classify(withoutEmail), 'AMBIGUOUS')
  })

  it('never calls a record TEST because its IČO is invalid (AC-1)', () => {
    // The placeholder IČO alone, with everything else real.
    assert.equal(
      classify({ ...LIVE_SNAPSHOT, businessId: '00000000' }),
      'AMBIGUOUS',
    )
  })

  it('is LIVE for the operator identity as issue.ts writes it (AC-2)', () => {
    assert.equal(classify(LIVE_SNAPSHOT), 'LIVE')
    assert.equal(classify({ ...LIVE_SNAPSHOT, taxId: undefined }), 'LIVE')
  })

  it('is AMBIGUOUS for malformed or incomplete identities (AC-2)', () => {
    const variants: unknown[] = [
      { ...LIVE_SNAPSHOT, legalName: 'TODO: registered business name' },
      { ...LIVE_SNAPSHOT, legalName: '' },
      { ...LIVE_SNAPSHOT, legalName: ' Adam Veverka' },
      { ...LIVE_SNAPSHOT, legalName: 'TEST s.r.o.' },
      { ...LIVE_SNAPSHOT, address: '' },
      { ...LIVE_SNAPSHOT, address: 'TEST' },
      { ...LIVE_SNAPSHOT, businessId: '23302829' }, // checksum fails
      { ...LIVE_SNAPSHOT, businessId: '2330282' },
      { ...LIVE_SNAPSHOT, email: 'info@example.com' },
      { ...LIVE_SNAPSHOT, email: '' },
      { ...LIVE_SNAPSHOT, email: undefined },
      { ...LIVE_SNAPSHOT, taxId: 'CZ1234567890' },
      { ...LIVE_SNAPSHOT, vatRegistered: 'false' },
      null,
      undefined,
      'Adam Veverka',
      {},
    ]

    for (const variant of variants) {
      assert.equal(classify(variant), 'AMBIGUOUS', JSON.stringify(variant))
    }
  })

  it('is AMBIGUOUS for legacy and hand-made snapshots (AC-3)', () => {
    assert.equal(classify(LEGACY_SNAPSHOT), 'AMBIGUOUS')
    // The shapes existing database tests write directly.
    assert.equal(
      classify({
        legalName: 'Test Operator',
        address: 'Praha',
        businessId: '00000000',
        vatRegistered: false,
      }),
      'AMBIGUOUS',
    )
    assert.equal(
      classify({
        legalName: 'Op',
        address: 'Praha',
        businessId: '1',
        vatRegistered: false,
      }),
      'AMBIGUOUS',
    )
  })
})

describe('[unit] the row class (AC-4)', () => {
  const row = (operatorSnapshot: unknown, fakturoidNumber: string | null) =>
    synthetic.classifyDocumentRow({ operatorSnapshot, fakturoidNumber })

  it('follows the table in the design, row by row', () => {
    const table: [unknown, string | null, string][] = [
      [TEST_SNAPSHOT, null, 'TEST'],
      [TEST_SNAPSHOT, '', 'TEST'],
      [TEST_SNAPSHOT, 'TEST-2026-0001', 'TEST'],
      [TEST_SNAPSHOT, '2026-0001', 'AMBIGUOUS'],
      [LIVE_SNAPSHOT, null, 'LIVE'],
      [LIVE_SNAPSHOT, '2026-0001', 'LIVE'],
      [LIVE_SNAPSHOT, 'TEST-2026-0001', 'AMBIGUOUS'],
      [LEGACY_SNAPSHOT, null, 'AMBIGUOUS'],
      [LEGACY_SNAPSHOT, 'TEST-2026-0001', 'AMBIGUOUS'],
      [LEGACY_SNAPSHOT, '2026-0001', 'AMBIGUOUS'],
    ]

    for (const [snapshot, number, expected] of table) {
      assert.equal(
        row(snapshot, number),
        expected,
        `${JSON.stringify(snapshot)} + ${String(number)}`,
      )
    }
  })

  it('maps the configured provider onto a class', () => {
    assert.equal(synthetic.documentClassForProvider('FAKTUROID'), 'LIVE')
    assert.equal(synthetic.documentClassForProvider('FAKE'), 'TEST')
  })
})

describe('[unit] the reason vocabulary (AC-12)', () => {
  it('has the three new reasons, still all distinct', () => {
    for (const reason of [
      'TEST_ROW_UNDER_REAL_PROVIDER',
      'LIVE_ROW_UNDER_FAKE_PROVIDER',
      'ROW_CLASS_AMBIGUOUS',
    ]) {
      assert.ok(
        (ACCOUNTING_REASONS as readonly string[]).includes(reason),
        `${reason} is missing`,
      )
    }

    assert.equal(new Set(ACCOUNTING_REASONS).size, ACCOUNTING_REASONS.length)
  })
})

/* -------------------------------------------------------------------------- */
/* [corrective] Issuing refuses a row whose class does not match              */
/* -------------------------------------------------------------------------- */

describe('[corrective] an invoice row whose class does not match', () => {
  it('T3: a TEST row under the real provider never reaches it (AC-6)', async () => {
    useProvider('FAKTUROID')

    const { payload, rows, updates } = createWorld({
      invoices: [invoiceRow()],
      customers: [customerRow()],
    })
    const { port, calls, fake } = recordingPort()

    const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

    assert.equal(outcome.reason, 'TEST_ROW_UNDER_REAL_PROVIDER')
    assert.equal(outcome.retryable, false)
    assert.equal(outcome.number, undefined)
    assert.deepEqual(calls, [], 'the provider must not be called at all')
    assert.equal(fake.documents().length, 0)
    // The only write: FAILED, so the sweep stops and a person is told.
    assert.deepEqual(updates, [
      { collection: 'invoices', id: 42, data: { accountingState: 'FAILED' } },
    ])

    const invoice = rows('invoices')[0]

    assert.equal(invoice?.fakturoidNumber, null)
    assert.equal(invoice?.fakturoidDocumentId, null)
    assert.deepEqual(invoice?.operatorSnapshot, TEST_SNAPSHOT)
  })

  it('T3: refuses before the adapter is even resolved (AC-6)', async () => {
    // No port injected: the registry would have to build the real adapter.
    // Inside a test run it refuses to (MISCONFIGURED); the class check must
    // come first and never get that far.
    useProvider('FAKTUROID')

    const { payload } = createWorld({
      invoices: [invoiceRow()],
      customers: [customerRow()],
    })

    const outcome = await ensureInvoiceDocument({ payload, id: 42 })

    assert.equal(outcome.reason, 'TEST_ROW_UNDER_REAL_PROVIDER')
  })

  it('T4: a LIVE row under the fake gets no TEST- number (AC-7)', async () => {
    useProvider('FAKE')

    const { payload, rows, updates } = createWorld({
      invoices: [invoiceRow({ operatorSnapshot: { ...LIVE_SNAPSHOT } })],
      customers: [customerRow()],
    })
    const { port, calls } = recordingPort()

    const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

    assert.equal(outcome.reason, 'LIVE_ROW_UNDER_FAKE_PROVIDER')
    assert.equal(outcome.retryable, false)
    assert.deepEqual(calls, [])
    // No write at all: PENDING, like MISCONFIGURED, so it goes through once
    // the configuration is fixed.
    assert.deepEqual(updates, [])
    assert.equal(rows('invoices')[0]?.accountingState, 'PENDING')
    assert.equal(rows('invoices')[0]?.fakturoidNumber, null)
  })

  for (const provider of ['FAKE', 'FAKTUROID'] as const) {
    it(`T5: an AMBIGUOUS row waits for a person under ${provider} (AC-8)`, async () => {
      useProvider(provider)

      for (const operatorSnapshot of [
        LEGACY_SNAPSHOT,
        { ...LIVE_SNAPSHOT, businessId: '00000000' },
      ]) {
        const { payload, rows, updates } = createWorld({
          invoices: [invoiceRow({ operatorSnapshot })],
          customers: [customerRow()],
        })
        const { port, calls } = recordingPort()

        const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

        assert.equal(outcome.reason, 'ROW_CLASS_AMBIGUOUS')
        assert.equal(outcome.retryable, false)
        assert.deepEqual(calls, [])
        assert.deepEqual(updates, [
          {
            collection: 'invoices',
            id: 42,
            data: { accountingState: 'FAILED' },
          },
        ])
        assert.equal(rows('invoices')[0]?.fakturoidNumber, null)
        assert.deepEqual(
          rows('invoices')[0]?.operatorSnapshot,
          operatorSnapshot,
        )
      }
    })
  }
})

describe('[corrective] a correction whose invoice class does not match (AC-11)', () => {
  const world = async (invoice: Partial<Row>) => {
    const recorder = recordingPort()
    const document = await fakeInvoiceDocument(recorder.raw)
    // Setting up the fake is not part of what is measured.
    recorder.calls.length = 0

    const created = createWorld({
      invoices: [
        invoiceRow({
          accountingState: 'ISSUED',
          fakturoidDocumentId: document.providerDocumentId,
          ...invoice,
        }),
      ],
      customers: [
        { ...customerRow(), fakturoidSubjectId: document.providerSubjectId },
      ],
      'credit-notes': [creditNoteRow()],
    })

    return { ...created, ...recorder }
  }

  it('T3: a correction of a TEST invoice under the real provider', async () => {
    useProvider('FAKTUROID')

    const { payload, rows, updates, port, calls } = await world({
      fakturoidNumber: 'TEST-2026-0001',
    })

    const outcome = await ensureCreditNoteDocument({ payload, id: 9, port })

    assert.equal(outcome.reason, 'TEST_ROW_UNDER_REAL_PROVIDER')
    assert.deepEqual(calls, [])
    assert.deepEqual(updates, [
      {
        collection: 'credit-notes',
        id: 9,
        data: { accountingState: 'FAILED' },
      },
    ])
    assert.equal(rows('credit-notes')[0]?.fakturoidNumber, null)
  })

  it('T4: a correction of a LIVE invoice under the fake', async () => {
    useProvider('FAKE')

    const { payload, rows, updates, port, calls } = await world({
      operatorSnapshot: { ...LIVE_SNAPSHOT },
      fakturoidNumber: '2026-0001',
    })

    const outcome = await ensureCreditNoteDocument({ payload, id: 9, port })

    assert.equal(outcome.reason, 'LIVE_ROW_UNDER_FAKE_PROVIDER')
    assert.deepEqual(calls, [])
    assert.deepEqual(updates, [])
    assert.equal(rows('credit-notes')[0]?.accountingState, 'PENDING')
  })

  it('T5: a correction of an invoice whose snapshot and number disagree', async () => {
    useProvider('FAKE')

    const { payload, updates, port, calls } = await world({
      // A test snapshot carrying a number from the real series.
      fakturoidNumber: '2026-0001',
    })

    const outcome = await ensureCreditNoteDocument({ payload, id: 9, port })

    assert.equal(outcome.reason, 'ROW_CLASS_AMBIGUOUS')
    assert.deepEqual(calls, [])
    assert.deepEqual(updates, [
      {
        collection: 'credit-notes',
        id: 9,
        data: { accountingState: 'FAILED' },
      },
    ])
  })
})

/* -------------------------------------------------------------------------- */
/* [protective] Valid, consistent rows behave exactly as before               */
/* -------------------------------------------------------------------------- */

describe('[protective] rows whose class matches the provider (AC-9)', () => {
  it('T1: a TEST row under the fake is issued, numbered TEST- and locked', async () => {
    useProvider('FAKE')

    const { payload, rows } = createWorld({
      invoices: [invoiceRow()],
      customers: [customerRow()],
    })
    const { port, calls, raw } = recordingPort()

    const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

    assert.equal(outcome.reason, 'ISSUED')
    assert.match(outcome.number ?? '', /^TEST-/)
    assert.deepEqual(calls, ['ensureSubject', 'issueInvoice', 'lockDocument'])
    assert.equal(rows('invoices')[0]?.accountingState, 'ISSUED')

    const document = await raw.getDocument(outcome.providerDocumentId ?? '')

    assert.ok(document.ok)
    assert.equal(document.value.locked, true)
  })

  for (const provider of [undefined, 'typo'] as const) {
    it(`T1: an unset or unknown setting means the fake (${String(provider)})`, async () => {
      useProvider(provider)

      const { payload } = createWorld({
        invoices: [invoiceRow()],
        customers: [customerRow()],
      })
      const { port } = recordingPort()

      const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

      assert.equal(outcome.reason, 'ISSUED')
    })
  }

  it('T2: a LIVE row under the real provider reaches it', async () => {
    // FAKTUROID is configured, but the port is the injected fake: nothing
    // leaves the process. Its number is TEST- because the fake allocates it.
    useProvider('FAKTUROID')

    const { payload, rows } = createWorld({
      invoices: [invoiceRow({ operatorSnapshot: { ...LIVE_SNAPSHOT } })],
      customers: [customerRow()],
    })
    const { port, calls } = recordingPort()

    const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

    assert.equal(outcome.reason, 'ISSUED')
    assert.deepEqual(calls, ['ensureSubject', 'issueInvoice', 'lockDocument'])
    assert.equal(rows('invoices')[0]?.accountingState, 'ISSUED')
  })

  it('keeps the provider failure mapping for a consistent row', async () => {
    useProvider('FAKE')

    const refused = createWorld({
      invoices: [invoiceRow()],
      customers: [customerRow()],
    })
    const rejecting = recordingPort()

    rejecting.fake.scriptFailure({ code: 'REJECTED_DATA' })

    const rejected = await ensureInvoiceDocument({
      payload: refused.payload,
      id: 42,
      port: rejecting.port,
    })

    assert.equal(rejected.reason, 'REJECTED_DATA')
    assert.equal(refused.rows('invoices')[0]?.accountingState, 'FAILED')

    const down = createWorld({
      invoices: [invoiceRow()],
      customers: [customerRow()],
    })
    const unreachable = recordingPort()

    unreachable.fake.setUnreachable(true)

    const waiting = await ensureInvoiceDocument({
      payload: down.payload,
      id: 42,
      port: unreachable.port,
    })

    assert.equal(waiting.reason, 'PROVIDER_UNREACHABLE')
    assert.equal(waiting.retryable, true)
    assert.equal(down.rows('invoices')[0]?.accountingState, 'PENDING')
  })
})

describe('[protective] an issued row is never judged again (AC-10)', () => {
  const issued = [
    [
      'TEST',
      {
        operatorSnapshot: { ...TEST_SNAPSHOT },
        fakturoidNumber: 'TEST-2026-0001',
      },
    ],
    [
      'LIVE',
      { operatorSnapshot: { ...LIVE_SNAPSHOT }, fakturoidNumber: '2026-0001' },
    ],
    [
      'AMBIGUOUS',
      {
        operatorSnapshot: { ...LEGACY_SNAPSHOT },
        fakturoidNumber: '2026-0001',
      },
    ],
    [
      'a conflict',
      { operatorSnapshot: { ...TEST_SNAPSHOT }, fakturoidNumber: '2026-0001' },
    ],
  ] as const

  for (const [label, fields] of issued) {
    for (const provider of ['FAKE', 'FAKTUROID'] as const) {
      it(`returns ALREADY_ISSUED for ${label} under ${provider}, writing nothing`, async () => {
        useProvider(provider)

        const { payload, updates } = createWorld({
          invoices: [
            invoiceRow({
              ...fields,
              accountingState: 'ISSUED',
              fakturoidDocumentId: 'doc-1',
            }),
          ],
          customers: [customerRow()],
        })
        const { port, calls } = recordingPort()

        const outcome = await ensureInvoiceDocument({ payload, id: 42, port })

        assert.equal(outcome.reason, 'ALREADY_ISSUED')
        assert.equal(outcome.number, fields.fakturoidNumber)
        assert.deepEqual(calls, [])
        assert.deepEqual(updates, [])
      })
    }
  }
})

describe('[protective] corrections of a consistent invoice (AC-11)', () => {
  it('issues a correction of a TEST invoice under the fake', async () => {
    useProvider('FAKE')

    const recorder = recordingPort()
    const document = await fakeInvoiceDocument(recorder.raw)
    const { payload, rows } = createWorld({
      invoices: [
        invoiceRow({
          accountingState: 'ISSUED',
          fakturoidDocumentId: document.providerDocumentId,
          fakturoidNumber: 'TEST-2026-0001',
        }),
      ],
      customers: [
        { ...customerRow(), fakturoidSubjectId: document.providerSubjectId },
      ],
      'credit-notes': [creditNoteRow()],
    })

    const outcome = await ensureCreditNoteDocument({
      payload,
      id: 9,
      port: recorder.port,
    })

    assert.equal(outcome.reason, 'ISSUED')
    assert.equal(rows('credit-notes')[0]?.accountingState, 'ISSUED')
  })

  it('still waits when the invoice has no document yet', async () => {
    useProvider('FAKE')

    const { payload, rows, updates } = createWorld({
      invoices: [invoiceRow()],
      customers: [customerRow()],
      'credit-notes': [creditNoteRow()],
    })
    const { port, calls } = recordingPort()

    const outcome = await ensureCreditNoteDocument({ payload, id: 9, port })

    assert.equal(outcome.reason, 'PROVIDER_UNREACHABLE')
    assert.equal(outcome.retryable, true)
    assert.match(outcome.detail ?? '', /no accounting document yet/)
    assert.deepEqual(calls, [])
    assert.deepEqual(updates, [])
    assert.equal(rows('credit-notes')[0]?.accountingState, 'PENDING')
  })
})
