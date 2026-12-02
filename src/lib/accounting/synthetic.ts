/**
 * What makes a document from the fake accounting provider recognisable.
 *
 * The decision follows the document's NUMBER, not the current configuration: a
 * test document stays a test document after the provider is switched. Only the
 * fake adapter allocates numbers with this prefix, and it always uses it.
 */
export const SYNTHETIC_NUMBER_PREFIX = 'TEST-'

/** Banner for customer-facing Czech output. */
export const SYNTHETIC_LABEL = 'TEST – NENÍ ÚČETNÍ DOKLAD'

export const isSyntheticDocumentNumber = (number: string): boolean =>
  number.startsWith(SYNTHETIC_NUMBER_PREFIX)

/**
 * A one-page PDF that says TEST in large print and names nobody.
 *
 * ASCII only: the standard PDF fonts do not cover every Czech letter without
 * embedding a font.
 */
export const renderSyntheticPdf = (number: string): Buffer => {
  const line = (size: number, y: number, text: string): string =>
    `BT /F1 ${String(size)} Tf 60 ${String(y)} Td (${text.replace(/[^\w .:-]/g, '')}) Tj ET`

  const content = [
    '0.7 0 0 rg',
    line(140, 600, 'TEST'),
    line(32, 520, 'NENI UCETNI DOKLAD'),
    line(26, 470, 'NENI FAKTURA. NEPLATIT.'),
    line(20, 420, 'NOT AN ACCOUNTING DOCUMENT'),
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
