/**
 * Czech wording for the emails that carry a document.
 *
 * Short on purpose. The document is the attachment; this is the covering note,
 * and a covering note that restates the whole invoice gives the recipient two
 * things to reconcile instead of one. It says what arrived, for what, how much,
 * and that nothing is owed.
 *
 * It deliberately does NOT contain a download link. A link in an email either
 * needs a token (another bearer credential, in a place that gets forwarded) or
 * leads to a sign-in the customer did not ask for. The PDF is attached and the
 * account page lists everything; neither needs a URL in an inbox.
 */
import { formatMinorAmount } from '../billing/money.ts'
import type { Currency } from '../billing/constants.ts'
import { wrap } from '../auth/email-templates.ts'
import type { RenderedEmail } from '../auth/email-templates.ts'
import {
  SYNTHETIC_LABEL,
  isSyntheticDocumentNumber,
} from '../accounting/synthetic.ts'
import { cs } from '../../i18n/messages/cs.ts'

/**
 * Fill `{name}` placeholders of a catalogue string, literally.
 *
 * A function replacer, so a value containing `$&` or `$1` is inserted as it
 * is rather than read as a replacement pattern.
 */
const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match)

const czechDate = (value: Date): string =>
  new Intl.DateTimeFormat('cs-CZ', {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
    timeZone: 'Europe/Prague',
  }).format(value)

/**
 * The covering email for a document from the fake accounting provider.
 *
 * Shared by invoices and corrections, because the message is the same: this is
 * a test. It names neither the operator nor the service and never claims that
 * anything was issued or paid.
 */
const syntheticDocumentEmail = (args: {
  number: string
  amount: string
  isProduction: boolean
}): RenderedEmail => ({
  subject: `${SYNTHETIC_LABEL} (${args.number})`,
  ...wrap({
    heading: cs.testDocument.email.heading,
    paragraphs: [
      cs.testDocument.email.notADocument,
      fill(cs.testDocument.email.details, {
        number: args.number,
        amount: args.amount,
      }),
      cs.testDocument.email.attachment,
    ],
    isProduction: args.isProduction,
    testBanner: SYNTHETIC_LABEL,
  }),
})

export const invoiceDeliveryEmail = (args: {
  number: string
  amount: number
  currency: Currency
  periodStart: Date
  periodEnd: Date
  isProduction: boolean
}): RenderedEmail => {
  const amount = formatMinorAmount(args.amount, args.currency)

  if (isSyntheticDocumentNumber(args.number)) {
    return syntheticDocumentEmail({ ...args, amount })
  }

  const period = `${czechDate(args.periodStart)} – ${czechDate(args.periodEnd)}`

  return {
    subject: `Faktura ${args.number} – sazejchytre.cz`,
    ...wrap({
      heading: 'Faktura k vašemu předplatnému',
      paragraphs: [
        `V příloze posíláme fakturu č. ${args.number} za období ${period}.`,
        `Celková částka ${amount} byla již uhrazena. Tento e-mail není výzvou k platbě.`,
        'Fakturu najdete také ve svém účtu v přehledu dokladů.',
      ],
      isProduction: args.isProduction,
    }),
  }
}

export const creditNoteDeliveryEmail = (args: {
  number: string
  amount: number
  currency: Currency
  correctsNumber: string
  isProduction: boolean
}): RenderedEmail => {
  const amount = formatMinorAmount(args.amount, args.currency)

  if (isSyntheticDocumentNumber(args.number)) {
    return syntheticDocumentEmail({ ...args, amount })
  }

  return {
    subject: `Opravný doklad ${args.number} – sazejchytre.cz`,
    ...wrap({
      heading: 'Opravný doklad',
      paragraphs: [
        `V příloze posíláme opravný doklad č. ${args.number}` +
          (args.correctsNumber ? ` k faktuře č. ${args.correctsNumber}` : '') +
          '.',
        `Vrácená částka: ${amount}.`,
        'Doklad najdete také ve svém účtu v přehledu dokladů.',
      ],
      isProduction: args.isProduction,
    }),
  }
}
