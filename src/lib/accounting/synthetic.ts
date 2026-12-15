/**
 * What makes a document from the fake accounting provider recognisable.
 *
 * The decision follows the document's NUMBER, not the current configuration: a
 * test document stays a test document after the provider is switched. Only the
 * fake adapter allocates numbers with this prefix, and it always uses it.
 */
import { cs } from '../../i18n/messages/cs.ts'
import { isEmail, isText, isValidIco } from '../legal/operator.ts'
import type { AccountingProvider } from './registry.ts'

export const SYNTHETIC_NUMBER_PREFIX = 'TEST-'

/**
 * Banner for customer-facing Czech output, from the message catalogue.
 *
 * Not the stored marker: see `SYNTHETIC_OPERATOR_SNAPSHOT` below.
 */
export const SYNTHETIC_LABEL = cs.testDocument.label

export const isSyntheticDocumentNumber = (number: string): boolean =>
  number.startsWith(SYNTHETIC_NUMBER_PREFIX)

/* -------------------------------------------------------------------------- */
/* The stored marker and the row classes                                      */
/* -------------------------------------------------------------------------- */

/**
 * The operator snapshot every test invoice row carries.
 *
 * STORED DATA, NOT COPY. Every test row written since PR51 holds exactly
 * these six values, and `classifyOperatorSnapshot` recognises a test row by
 * them. Changing one would turn every existing test row AMBIGUOUS. So this is
 * frozen and is deliberately not taken from the message catalogue: the label
 * customers read may change, the marker may not. Customers never see it; it
 * appears only on our own invoice row.
 *
 * `00000000` is not an IČO anybody can hold: it fails the checksum.
 */
export const SYNTHETIC_OPERATOR_SNAPSHOT = Object.freeze({
  legalName: 'TEST – NENÍ ÚČETNÍ DOKLAD',
  address: 'TEST',
  businessId: '00000000',
  taxId: null,
  vatRegistered: false,
  email: 'test@example.invalid',
} as const)

/**
 * What a stored row is.
 *
 *  - TEST: written while the fake provider was configured.
 *  - LIVE: written while the real provider was configured.
 *  - AMBIGUOUS: neither can be shown from the stored data. Legacy, malformed,
 *    hand-made, or a snapshot and a number that disagree. Needs a person.
 */
export type DocumentClass = 'TEST' | 'LIVE' | 'AMBIGUOUS'

const field = (snapshot: object, key: string): unknown =>
  (snapshot as Record<string, unknown>)[key]

const isAbsent = (value: unknown): boolean =>
  value === null || value === undefined

/**
 * The class of a stored operator snapshot, from the snapshot alone.
 *
 * TEST only for the exact marker: an invalid IČO on its own proves nothing,
 * so `00000000` with any other values is AMBIGUOUS. LIVE only for an identity
 * that passes the same field rules `operator.ts` applies to the real one, with
 * no DIČ (the operator is not VAT registered, and a natural person's DIČ is
 * never stored). Anything else is AMBIGUOUS. Deterministic and read-only.
 */
export const classifyOperatorSnapshot = (snapshot: unknown): DocumentClass => {
  if (typeof snapshot !== 'object' || snapshot === null) return 'AMBIGUOUS'

  const legalName = field(snapshot, 'legalName')
  const address = field(snapshot, 'address')
  const businessId = field(snapshot, 'businessId')
  const taxId = field(snapshot, 'taxId')
  const vatRegistered = field(snapshot, 'vatRegistered')
  const email = field(snapshot, 'email')

  const marker = SYNTHETIC_OPERATOR_SNAPSHOT

  if (
    legalName === marker.legalName &&
    address === marker.address &&
    businessId === marker.businessId &&
    isAbsent(taxId) &&
    vatRegistered === marker.vatRegistered &&
    email === marker.email
  ) {
    return 'TEST'
  }

  if (
    isText(legalName) &&
    !/^test\b/i.test(legalName) &&
    isText(address) &&
    address.toUpperCase() !== 'TEST' &&
    isText(businessId) &&
    isValidIco(businessId) &&
    isAbsent(taxId) &&
    typeof vatRegistered === 'boolean' &&
    isEmail(email)
  ) {
    return 'LIVE'
  }

  return 'AMBIGUOUS'
}

/**
 * The class of a stored invoice row: its snapshot, checked against its number.
 *
 * A `TEST-` number is evidence of a test document. Any other number is not
 * evidence of a real one: before the prefix existed the fake numbered its
 * documents like the real series. So the number can only contradict the
 * snapshot, never stand in for it, and a contradiction is AMBIGUOUS.
 */
export const classifyDocumentRow = (row: {
  operatorSnapshot?: unknown
  fakturoidNumber?: string | null
}): DocumentClass => {
  const snapshot = classifyOperatorSnapshot(row.operatorSnapshot)
  const number =
    typeof row.fakturoidNumber === 'string' && row.fakturoidNumber !== ''
      ? row.fakturoidNumber
      : null

  if (snapshot === 'AMBIGUOUS' || number === null) return snapshot

  const testNumber = isSyntheticDocumentNumber(number)

  if (snapshot === 'TEST') return testNumber ? 'TEST' : 'AMBIGUOUS'

  return testNumber ? 'AMBIGUOUS' : 'LIVE'
}

/** The class of row a provider may issue: the real one LIVE, the fake TEST. */
export const documentClassForProvider = (
  provider: AccountingProvider,
): 'TEST' | 'LIVE' => (provider === 'FAKTUROID' ? 'LIVE' : 'TEST')

/**
 * Czech text without its diacritics, for the standard PDF font.
 *
 * Only the accents go; the words and their case stay as the catalogue has
 * them.
 */
export const withoutDiacritics = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '')

/**
 * A one-page PDF that says TEST in large print and names nobody.
 *
 * ASCII only: the standard PDF fonts do not cover every Czech letter without
 * embedding a font. So the Czech lines from the catalogue are drawn without
 * their diacritics. Czech only: there is no English line.
 */
export const renderSyntheticPdf = (number: string): Buffer => {
  const line = (size: number, y: number, text: string): string =>
    `BT /F1 ${String(size)} Tf 60 ${String(y)} Td (${withoutDiacritics(text).replace(/[^\w .:-]/g, '')}) Tj ET`

  const content = [
    '0.7 0 0 rg',
    line(140, 600, 'TEST'),
    line(32, 520, cs.testDocument.pdf.notADocument),
    line(26, 470, cs.testDocument.pdf.doNotPay),
    '0 0 0 rg',
    line(14, 370, number),
  ].join('\n')

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${String(content.length)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  ]

  let body = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = body.length
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`

    return offset
  })

  const xref = body.length
  body +=
    `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n` +
    offsets
      .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
      .join('') +
    `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\n` +
    `startxref\n${String(xref)}\n%%EOF\n`

  return Buffer.from(body, 'latin1')
}
