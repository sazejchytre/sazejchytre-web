/**
 * A test invoice must never look like a real one.
 *
 * The real values are read from `operator.ts`, never retyped here.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { createFakeAccountingPort } from '../accounting/fake-adapter.ts'
import { OPERATOR } from '../legal/operator.ts'
import { operatorSnapshot } from './issue.ts'

const original = process.env.ACCOUNTING_PROVIDER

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
      for (const real of [
        OPERATOR.name,
        OPERATOR.street,
        OPERATOR.ico,
        OPERATOR.email,
      ]) {
        assert.equal(printed.includes(real), false)
      }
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
    assert.match(pdf.value.pdf.toString('latin1'), /NOT AN ACCOUNTING DOCUMENT/)
  })
})
