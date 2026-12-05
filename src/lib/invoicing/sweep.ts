/**
 * What the delivery sweep looks for. PURE.
 *
 * While e-mail is off, a document that only waits for its e-mail is left out.
 * Trying it every day would fail every day until the sweep gives up on it, and
 * the oldest waiting documents would keep newer ones out of the batch.
 */
export const sweepWhere = (options: {
  maxAttempts: number
  emailAvailable: boolean
}) => ({
  and: [
    { deliveryState: { not_equals: 'SENT' } },
    { deliveryAttempts: { less_than: options.maxAttempts } },
    // Not FAILED: that means the provider refused our data or the provider
    // account is blocked, and retrying sends the same request for the same
    // answer. Counted separately by the sweep.
    { accountingState: { not_equals: 'FAILED' } },
    ...(options.emailAvailable
      ? []
      : [
          {
            or: [
              { accountingState: { not_equals: 'ISSUED' } },
              { pdfStorageKey: { exists: false } },
              { pdfStorageKey: { equals: '' } },
            ],
          },
        ]),
  ],
})
