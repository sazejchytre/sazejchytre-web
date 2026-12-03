import { FormMessages } from './FormMessages'
import { NewsletterFormClient } from './NewsletterFormClient'

/** The form with the texts it needs in the browser. */
export const NewsletterForm = ({ siteKey }: { siteKey: string }) => (
  <FormMessages>
    <NewsletterFormClient siteKey={siteKey} />
  </FormMessages>
)
