/**
 * A test invoice must never look like a real one.
 *
 * The real values are read from `operator.ts`, never retyped here.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createFakeAccountingPort } from '../accounting/fake-adapter.ts'
import { configuredAccountingProvider } from '../accounting/registry.ts'
// A namespace, so this file still loads against code without the classifier.
import * as synthetic from '../accounting/synthetic.ts'
import { OPERATOR } from '../legal/operator.ts'
import {
  creditNoteDeliveryEmail,
  invoiceDeliveryEmail,
} from './email-templates.ts'
import { operatorSnapshot } from './issue.ts'

const original = process.env.ACCOUNTING_PROVIDER

const assertNoIdentity = (printed: string): void => {
  for (const real of [
    OPERATOR.name,
    OPERATOR.street,
    OPERATOR.city,
    OPERATOR.ico,
    OPERATOR.email,
    OPERATOR.registryNote,
    'sazejchytre',
  ]) {
    assert.equal(printed.includes(real), false, `contains "${real}"`)
  }
}

const useProvider = (value: string | undefined): void => {
  if (value === undefined) delete process.env.ACCOUNTING_PROVIDER
  else process.env.ACCOUNTING_PROVIDER = value
}

describe('operatorSnapshot', () => {
  afterEach(() => useProvider(original))

  for (const provider of [undefined, 'FAKE', 'typo']) {
    it(`is a marked test without real identity (${provider ?? 'unset'})`, () => {
      useProvider(provider)

      const snapshot = operatorSnapshot()
      const printed = JSON.stringify(snapshot)

      assert.match(snapshot.legalName, /^TEST /)
      assertNoIdentity(printed)
    })
  }

  it('carries the real identity, without VAT, for the real provider', () => {
    // Only builds the snapshot. No adapter is created and nothing is sent.
    useProvider('FAKTUROID')

    const snapshot = operatorSnapshot()

    assert.equal(snapshot.legalName, OPERATOR.name)
    assert.equal(snapshot.businessId, OPERATOR.ico)
    assert.equal(snapshot.email, OPERATOR.email)
    assert.equal(snapshot.vatRegistered, false)
    assert.equal(snapshot.taxId, null)
  })

  it('[protective] stores exactly the frozen marker for the fake (AC-21)', () => {
    // Stored data, not copy: classifying rows already written depends on
    // these values never changing, whatever the customer-facing label says.
    useProvider('FAKE')

    assert.deepEqual(operatorSnapshot(), {
      legalName: 'TEST – NENÍ ÚČETNÍ DOKLAD',
      address: 'TEST',
      businessId: '00000000',
      taxId: null,
      vatRegistered: false,
      email: 'test@example.invalid',
    })
  })

  for (const provider of [undefined, 'FAKE', 'typo', 'FAKTUROID']) {
    it(`[unit] is never AMBIGUOUS and matches the provider (AC-5, ${provider ?? 'unset'})`, () => {
      useProvider(provider)

      const written = synthetic.classifyOperatorSnapshot(operatorSnapshot())

      assert.notEqual(written, 'AMBIGUOUS')
      assert.equal(
        written,
        synthetic.documentClassForProvider(configuredAccountingProvider()),
      )
    })
  }
})

describe('the fake accounting provider', () => {
  it('marks every document number and the PDF as a test', async () => {
    const port = createFakeAccountingPort({ pdfAttemptsBeforeReady: 0 })
    const subject = await port.ensureSubject({
      customId: 'cust-1',
      name: 'Test',
      email: 'test@example.invalid',
      country: 'CZ',
    })
    assert.ok(subject.ok)

    const lines = [{ name: 'Test', quantity: 1, unitPriceMinor: 100 }]
    const date = new Date('2026-01-01T00:00:00Z')
    const { providerSubjectId } = subject.value

    const invoice = await port.issueInvoice({
      customId: 'inv-1',
      providerSubjectId,
      currency: 'CZK',
      lines,
      issuedOn: date,
      taxableFulfillmentDue: date,
      alreadyPaid: true,
      paidOn: date,
      paymentMethod: 'CARD',
    })
    assert.ok(invoice.ok)

    const note = await port.issueCreditNote({
      customId: 'cn-1',
      providerSubjectId,
      correctsProviderDocumentId: invoice.value.document.providerDocumentId,
      currency: 'CZK',
      lines,
      issuedOn: date,
      reason: 'Test',
    })
    assert.ok(note.ok)

    const pdf = await port.fetchDocumentPdf(
      invoice.value.document.providerDocumentId,
    )
    assert.ok(pdf.ok && pdf.value.ready)

    assert.match(invoice.value.document.number, /^TEST-/)
    assert.match(note.value.document.number, /^TEST-/)

    // Drawn on a page, not hidden in a comment.
    const raw = pdf.value.pdf.toString('latin1')
    const drawn = [...raw.matchAll(/\(([^)]*)\) Tj/g)].map((m) => m[1])

    assert.match(raw, /\/Type \/Page /)
    for (const text of [
      'TEST',
      'NENI UCETNI DOKLAD',
      'NOT AN ACCOUNTING DOCUMENT',
      invoice.value.document.number,
    ]) {
      assert.ok(drawn.includes(text), `"${text}" is not visible on the page`)
    }
    assertNoIdentity(raw)

    // The cross-reference table must point at the objects, or a strict reader
    // refuses the file.
    const start = Number(/startxref\n(\d+)/.exec(raw)?.[1])
    assert.equal(raw.slice(start, start + 4), 'xref')
    for (const match of raw.matchAll(/^(\d{10}) 00000 n /gm)) {
      assert.match(raw.slice(Number(match[1])), /^\d+ 0 obj/)
    }
  })
})

describe('document emails', () => {
  const common = {
    amount: 34900,
    currency: 'CZK' as const,
    isProduction: true,
  }
  const period = {
    periodStart: new Date('2026-01-01T00:00:00Z'),
    periodEnd: new Date('2026-02-01T00:00:00Z'),
  }

  const invoice = (number: string) =>
    invoiceDeliveryEmail({ ...common, ...period, number })
  const credit = (number: string) =>
    creditNoteDeliveryEmail({ ...common, number, correctsNumber: number })

  for (const [kind, email] of [
    ['invoice', invoice('TEST-2026-0001')],
    ['credit note', credit('TEST-2026-C0001')],
  ] as const) {
    it(`mark a synthetic ${kind} as TEST and name nobody`, () => {
      assert.match(email.subject, /^TEST – NENÍ ÚČETNÍ DOKLAD/)
      assert.match(email.text, /^\*\*\* TEST – NENÍ ÚČETNÍ DOKLAD \*\*\*/)

      // First thing in the body, above the heading.
      const banner = email.html.indexOf('TEST – NENÍ ÚČETNÍ DOKLAD')
      assert.ok(banner > 0 && banner < email.html.indexOf('<h1'))

      for (const part of [email.subject, email.text, email.html]) {
        assertNoIdentity(part)
        assert.doesNotMatch(part, /uhrazena|posíláme|Vrácená/)
      }
    })
  }

  it('leave a real document unchanged', () => {
    for (const email of [invoice('2026-0001'), credit('2026-C0001')]) {
      assert.doesNotMatch(email.subject + email.text + email.html, /TEST/)
      assert.ok(email.text.includes(OPERATOR.name))
      assert.ok(email.html.includes(OPERATOR.ico))
    }
  })
})
