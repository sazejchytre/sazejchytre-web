/* eslint-disable no-console --
 * This suite's OUTPUT is its deliverable. It prints the number of every real
 * document it created in the account's statutory series, so those documents
 * can be accounted for; `console.warn` would be a lie about what the lines
 * are, and the logger is not available in a bare test process.
 */
/**
 * The accounting contract, run against a REAL Fakturoid account: the owner's
 * dedicated test account, and only once it has been verified as that.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * READ THIS BEFORE RUNNING IT
 *
 * There is no Fakturoid sandbox. Every document this creates is a real
 * document, carrying a real number in a statutory series, and it CANNOT be
 * cleaned up: deleting one leaves a gap in a numbered sequence. A stray
 * document can at least be accounted for; a gap cannot.
 *
 * So:
 *
 *   - This file is NOT in `pnpm test` or `pnpm test:db`. Its name ends
 *     `.fakturoid-test.ts`, which neither glob matches.
 *   - It refuses to run unless FAKTUROID_LIVE_TEST=1, which only `pnpm
 *     test:fakturoid` sets. A hand-written glob cannot start it by accident.
 *   - It refuses to run unless `test-account-guard.ts` verifies the target
 *     first: credentials only from `.env.fakturoid-test` (never from `.env`),
 *     the owner's own confirmation from outside the repository, and the
 *     account's name and settings as Fakturoid reports them. Until all of
 *     that has passed, the contract is not even registered. A refusal is one
 *     failing test and nothing else.
 *   - It creates the MINIMUM: one subject, one invoice, one correction.
 *   - It deletes NOTHING, ever.
 *   - It prints every document number it created, so they can be accounted
 *     for.
 *
 * Run it once, with the owner's authorisation. Then read the numbers it
 * printed and file them.
 */
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { type AccountingDocument, type AccountingPort } from '../port.ts'
import { runAccountingPortContract } from '../port-contract.ts'
import { createFakturoidAccountingPort } from './adapter.ts'
import { gateLiveRun, prepareLiveFakturoidRun } from './test-account-guard.ts'

const OPTED_IN = process.env.FAKTUROID_LIVE_TEST === '1'

/** Every document this run created, printed at the end. */
const created: AccountingDocument[] = []

if (!OPTED_IN) {
  describe('Fakturoid live contract', () => {
    it('is skipped unless explicitly opted in', (t) => {
      t.skip(
        'Set FAKTUROID_LIVE_TEST=1 (or use `pnpm test:fakturoid`) to run ' +
          'against the verified Fakturoid test account. Every document it ' +
          'creates is real and permanent.',
      )
    })
  })
} else {
  // Everything is verified HERE, before a single test is registered. A
  // failed check inside a test would not stop the suites registered next to
  // it: `node:test` runs them regardless, and they are the ones that create
  // documents.
  const prepared = await prepareLiveFakturoidRun({ processEnv: process.env })

  gateLiveRun(prepared, {
    refuse: (reasons) => {
      process.exitCode = 1

      describe('Fakturoid live contract', () => {
        it('refuses to run against an account that is not verified', () => {
          assert.fail(
            [
              'test:fakturoid refused before any request that could create ' +
                'a document. The contract was not registered.',
              ...reasons.map((reason) => `  - ${reason}`),
            ].join('\n'),
          )
        })
      })
    },

    run: ({ config, account, rateLimit }) => {
      console.log(
        `[fakturoid] verified test account ${account.slug}: ` +
          `${account.normalizedName}, vat_mode=${account.vatMode}, ` +
          `currency=${account.currency}`,
      )
      console.log(
        `[fakturoid] rate limit: ${String(rateLimit.remaining)} requests ` +
          `left, window resets in ${String(rateLimit.resetsInSeconds)}s`,
      )

      const port: AccountingPort = createFakturoidAccountingPort({ config })

      // A fresh run id every run. A reused one would be ADOPTED from the
      // previous run, so the create path would silently never execute and the
      // suite would pass without testing anything — the trap the Stripe
      // contract's hard-coded idempotency keys set in step 4.
      const runId = `qa${String(Date.now()).slice(-9)}`

      before(() => {
        console.log(
          `[fakturoid] LIVE RUN ${runId} against account ${config.slug}. ` +
            'Documents created here are real and will not be deleted.',
        )
      })

      runAccountingPortContract({
        label: `live Fakturoid account ${config.slug}`,
        mode: 'live',
        port,
        runId,
        onPdfFetched: (pdf, document) => {
          // Kept so the rendered document can be looked at. What Fakturoid
          // actually prints is not knowable from the API, and the account's
          // settings may include a natural-person DIČ derived from a rodné
          // číslo — which we never store and would not choose to publish.
          // Whether it appears on the document is a question only the file
          // can answer.
          const out = path.join(
            tmpdir(),
            `fakturoid-${document.documentType.toLowerCase()}-${document.number.replace(/[^\w.-]/g, '_')}.pdf`,
          )

          writeFileSync(out, pdf)
          console.log(`[fakturoid] saved ${document.number} PDF to ${out}`)
        },
        onDocumentCreated: (document) => {
          created.push(document)

          // Printed as it happens, not only at the end: if the suite dies
          // halfway, the numbers of what was created are still needed.
          console.log(
            `[fakturoid] CREATED ${document.documentType} ${document.number} ` +
              `(id ${document.providerDocumentId}, ` +
              `${String(document.totalMinor)} minor ${document.currency})`,
          )
        },
      })

      after(() => {
        console.log('')
        console.log('─'.repeat(72))
        console.log(
          `REAL DOCUMENTS CREATED IN ACCOUNT ${config.slug}, run ${runId}`,
        )
        console.log('─'.repeat(72))

        if (created.length === 0) {
          console.log('  (none)')
        }

        for (const document of created) {
          console.log(
            `  ${document.documentType.padEnd(11)} ${document.number.padEnd(16)} ` +
              `${String(document.totalMinor).padStart(8)} minor ${document.currency}` +
              `  id=${document.providerDocumentId}`,
          )
        }

        console.log('─'.repeat(72))
        console.log(
          'These were NOT deleted. Deleting a document leaves a gap in a ' +
            'statutory number series.',
        )
        console.log(
          'Account for them, or have the accountant cancel them properly.',
        )
        console.log('─'.repeat(72))
      })
    },
  })
}
