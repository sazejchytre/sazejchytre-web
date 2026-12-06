/**
 * Transactional email delivery through Resend.
 *
 * THE APPLICATION'S ONE TRANSPORT. It lives under `auth/` because that is
 * where the first sender was, and billing now sends through it too — one
 * place that holds the Resend credential and one redacting logger. Invoice
 * mail benefits from that logger as much as auth mail does: an invoice email
 * carries a name, an address and a document number, none of which belong in
 * a log.
 *
 * THE SENDER CANNOT BE REPLACED
 *
 * This module builds the one production sender (`lib/email/sender.ts`) from
 * the Resend transport and the switch in `lib/email/availability.ts`, and
 * exports nothing that swaps either. While the switch is off every export
 * below refuses before a message is built, a credential is read or a transport
 * runs, whatever its caller passes (owner decision R6). Tests that need to see
 * what WOULD be sent build their own sender from `createEmailSender`; it is a
 * separate object and cannot open this one.
 *
 * Resend is called over plain HTTP rather than through its SDK: one fetch, no
 * extra dependency, and no surprise retry behaviour inside someone else's
 * client.
 */
import { isExternalEmailEnabled } from '../email/availability.ts'
import {
  EmailDeliveryError,
  EmailSendingDisabledError,
  createEmailSender,
  type EmailTransport,
} from '../email/sender.ts'
import { env, isProduction } from '../env.ts'
import { authLog } from './logging.ts'

export { EmailDeliveryError, EmailSendingDisabledError }
export type {
  DeferredSend,
  EmailAttachment,
  EmailTransport,
  SendArgs,
} from '../email/sender.ts'

const RESEND_ENDPOINT = 'https://api.resend.com/emails'
const RESEND_TIMEOUT_MS = 10_000

const resendTransport: EmailTransport = async ({
  to,
  email,
  kind,
  attachments,
}) => {
  // Again here, so that the only code that reaches Resend cannot run while
  // e-mail is off, however it was called.
  if (!isExternalEmailEnabled('transactional')) {
    throw new EmailSendingDisabledError()
  }

  let response: Response

  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from: env.RESEND_FROM_EMAIL,
        to: [to],
        subject: email.subject,
        html: email.html,
        // Always both parts. A security notice that renders blank in a
        // text-only client is the same as no notice.
        text: email.text,
        ...(attachments && attachments.length > 0
          ? {
              attachments: attachments.map((attachment) => ({
                filename: attachment.filename,
                // Resend takes base64. Done here rather than by the caller so
                // no other code has to know the provider's wire format.
                content: attachment.content.toString('base64'),
                content_type: attachment.contentType ?? 'application/pdf',
              })),
            }
          : {}),
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      cache: 'no-store',
    })
  } catch (cause) {
    // Transport-level: timeout, DNS, TLS. Retrying may work.
    authLog.error('email.transport_failed', { kind, email: to })
    throw new EmailDeliveryError('E-mail se nepodařilo odeslat.', true, {
      cause,
    })
  }

  if (!response.ok) {
    // 4xx is usually our fault (unverified domain, bad address) and will not
    // fix itself; 5xx and 429 are worth retrying.
    const retryable = response.status >= 500 || response.status === 429

    authLog.error('email.rejected', {
      kind,
      email: to,
      status: response.status,
      retryable,
    })

    throw new EmailDeliveryError(
      'E-mail se nepodařilo odeslat.',
      retryable,
      // The body can echo the payload, which includes the token-bearing link.
      // It is deliberately not attached to the error or logged.
    )
  }

  // Note what was sent and to whom, as a hash. Never the subject, the body or
  // the link — all three carry the token.
  // Count, not names: an attachment filename carries the document number.
  authLog.info('email.sent', {
    kind,
    email: to,
    ...(attachments && attachments.length > 0
      ? { attachmentCount: attachments.length }
      : {}),
  })
}

/**
 * Can an e-mail be sent at all? Only the switch decides.
 */
export const isEmailSendingAvailable = (): boolean =>
  isExternalEmailEnabled('transactional')

/** The production sender. Built once; nothing replaces its parts. */
const sender = createEmailSender({
  transport: resendTransport,
  isOpen: isEmailSendingAvailable,
})

/**
 * Send one email.
 *
 * Asks the switch FIRST: while e-mail is off, no credential is read, no
 * request is built and nothing leaves. The log line has the kind only.
 *
 * @throws {EmailSendingDisabledError} while e-mail is off.
 * @throws {EmailDeliveryError} on any refusal or transport fault.
 */
export const sendEmail = sender.sendEmail

/**
 * Send an e-mail that only an existing account causes: a password reset, an
 * address verification, an address-change confirmation.
 *
 * While e-mail is off this ends as if it had been sent, before the message is
 * built. See `EmailSender.sendAccountEmail`.
 */
export const sendAccountEmail = sender.sendAccountEmail

/**
 * Send a security notice: best effort, reported, never blocking. Built only
 * after the switch said yes.
 *
 * @returns whether it went out, so a caller can tell the user if it did not.
 */
export const sendSecurityNotice = sender.sendSecurityNotice

/** Whether templates should assert operator identity. */
export const emailIsProduction = (): boolean => isProduction

/* -------------------------------------------------------------------------- */
/* Named notices                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Tell the account's address that its password changed.
 *
 * Extracted into a named function because better-auth has NO hook for
 * `changePassword` — only `onPasswordReset`. The notice therefore cannot be
 * attached to the provider and has to be sent at the call site, so there is
 * exactly one call site (`changePasswordAction`) and this function is what it
 * calls. Keeping it here also makes the notice testable without a request
 * context, which a server action is not.
 */
export const notifyPasswordChanged = (
  to: string,
  changedAt: Date = new Date(),
): Promise<{ delivered: boolean }> =>
  sendSecurityNotice({
    to,
    kind: 'password_changed',
    // Built only once the switch said yes. While e-mail is off the template,
    // and the operator details it needs in production, are never touched.
    render: async () => {
      const { passwordChangedTemplate } = await import('./email-templates.ts')

      return passwordChangedTemplate({ changedAt, isProduction })
    },
  })
