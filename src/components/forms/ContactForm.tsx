import { FormMessages } from './FormMessages'
import { ContactFormClient } from './ContactFormClient'

/** The form with the texts it needs in the browser. */
export const ContactForm = ({ siteKey }: { siteKey: string }) => (
  <FormMessages>
    <ContactFormClient siteKey={siteKey} />
  </FormMessages>
)
