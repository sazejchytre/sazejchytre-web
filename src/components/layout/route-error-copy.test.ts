import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

import { cs } from '../../i18n/messages/cs.ts'
import { ROUTE_ERROR_COPY } from './route-error-copy.ts'

const read = (file: string): string =>
  readFileSync(path.join(process.cwd(), 'src', file), 'utf8')

describe('error page texts', () => {
  it('are the texts of the catalogue', () => {
    assert.deepEqual(ROUTE_ERROR_COPY, {
      heading: cs.errors.generic.heading,
      body: cs.errors.generic.body,
      retryCta: cs.errors.generic.retryCta,
      homeCta: cs.errors.notFound.homeCta,
    })
  })

  it('reach no page through next-intl in the browser (D-024 budget)', () => {
    for (const file of [
      'components/forms/ContactFormClient.tsx',
      'components/forms/NewsletterFormClient.tsx',
      'components/layout/RouteError.tsx',
      'components/layout/NavigationProgress.tsx',
      'components/layout/PublicHeaderBar.tsx',
      'components/layout/ThemeSwitch.tsx',
    ]) {
      assert.doesNotMatch(read(file), /from 'next-intl'/, file)
    }

    assert.doesNotMatch(
      read('app/(frontend)/layout.tsx'),
      /NextIntlClientProvider/,
    )
  })

  it('the forms do not bring zod to the browser', () => {
    for (const file of [
      'HoneypotField',
      'ContactFormClient',
      'NewsletterFormClient',
      'Turnstile',
    ]) {
      assert.doesNotMatch(
        read(`components/forms/${file}.tsx`),
        /forms\/schema'|from 'zod'/,
        file,
      )
    }
  })
})
