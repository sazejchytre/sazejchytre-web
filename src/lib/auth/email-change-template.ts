/**
 * The confirmation a VERIFIED account's current address receives when someone
 * asks to change it.
 *
 * better-auth 1.7.10 (`changeEmail`, `sendChangeEmailConfirmation`) sends this
 * link to the CURRENT address. Using it makes the library send a verification
 * link to the new address; the account's address changes only when that second
 * link is used. So this message asks for a decision and says nothing has
 * changed yet. It is not the "address was changed" notice.
 *
 * Kept out of `email-templates.ts` only because another open branch owns that
 * file; it uses the same layout and footer through `wrap`.
 */
import { wrap, type RenderedEmail } from './email-templates.ts'

export const emailChangeConfirmationTemplate = (args: {
  newEmail: string
  url: string
  isProduction: boolean
}): RenderedEmail => ({
  subject: 'Potvrďte změnu e-mailu',
  ...wrap({
    heading: 'Potvrďte změnu e-mailu',
    paragraphs: [
      `U vašeho účtu někdo požádal o změnu e-mailu na adresu ${args.newEmail}.`,
      'Pokud jste to byli vy, potvrďte změnu odkazem níže. Potom pošleme ověřovací odkaz na novou adresu. E-mail účtu se změní až po jeho potvrzení.',
      'Odkaz platí 24 hodin.',
    ],
    action: { label: 'Potvrdit změnu e-mailu', url: args.url },
    closing: [
      'Pokud jste o změnu nežádali, odkaz nepoužívejte. E-mail účtu zůstane beze změny. Žádost přišla z přihlášeného účtu, proto si raději změňte heslo.',
    ],
    isProduction: args.isProduction,
  }),
})
