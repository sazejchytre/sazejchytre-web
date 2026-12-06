/**
 * How a message is sent, apart from where it is sent to.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ONE PRODUCTION SENDER, AND NO WAY TO SWAP ITS PARTS
 *
 * `lib/auth/email.ts` builds the application's sender once, from the Resend
 * transport and the switch in `availability.ts`, and offers nothing that
 * replaces either. While the switch is off that sender refuses before it
 * builds a message, reads a credential or calls a transport, whoever calls it
 * and whatever they pass (owner decision R6).
 *
 * A test that wants to see what WOULD be sent builds its own sender here, with
 * a transport and a switch of its own. That is a different object: nothing a
 * test sender does opens or reaches the production one. Only
 * `lib/auth/email.ts` and test files call `createEmailSender`;
 * `source-guard.test.ts` reads the sources to keep it that way.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * FAILURES ARE NOT SWALLOWED
 *
 * A send that fails must be visible. The two failure modes have different
 * consequences and are handled differently:
 *
 *  - A VERIFICATION email that does not arrive leaves the customer stuck with
 *    an account they cannot finish setting up. So an account e-mail lets the
 *    error propagate: the caller surfaces it as a retryable action ("Poslat
 *    e-mail znovu") rather than claiming success.
 *
 *  - A SECURITY NOTICE ("your password changed") must never block the action
 *    that triggered it. Those sends are allowed to fail, but they are LOGGED
 *    and reported through the return value, never silently discarded.
 *
 * Dependency-free apart from the redacting logger, so it runs under Node's
 * native type stripping in tests.
 */
import type { RenderedEmail } from '../auth/email-templates.ts'
import { authLog } from '../auth/logging.ts'

/** Raised when the provider refuses or cannot be reached. */
export class EmailDeliveryError extends Error {
  readonly code = 'EMAIL_DELIVERY_FAILED'
  /** True when retrying later could plausibly succeed. */
  readonly retryable: boolean

  constructor(message: string, retryable: boolean, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EmailDeliveryError'
    this.retryable = retryable
  }
}

/**
 * Raised when e-mail is switched off (`lib/email/availability.ts`).
 *
 * Deliberately NOT an `EmailDeliveryError`: the auth actions turn that one
 * into "could not send, try again", which appears only for an existing account
 * and would tell anybody whether an address has one.
 */
export class EmailSendingDisabledError extends Error {
  readonly code = 'EMAIL_SENDING_DISABLED'

  constructor() {
    super('E-mail sending is switched off.')
    this.name = 'EmailSendingDisabledError'
  }
}

/**
 * A file travelling with the email.
 *
 * Added for invoicing: a customer receiving "here is your invoice" with no
 * invoice attached has to come and find it, which defeats the point of
 * sending anything. The content is held in memory because an invoice is a few
 * kilobytes; anything large enough to need streaming does not belong in an
 * email.
 */
export type EmailAttachment = {
  /** As the recipient will see it, e.g. `FA2026-000001.pdf`. */
  filename: string
  content: Buffer
  /** Defaults to `application/pdf`, which is all we currently send. */
  contentType?: string
}

export type SendArgs = {
  to: string
  email: RenderedEmail
  /** Short label for logs. Never the subject, which can contain user data. */
  kind: string
  /**
   * Files to attach.
   *
   * Never logged, not even by name: an attachment name carries the document
   * number, and a document number plus an email address is more than a log
   * line needs.
   */
  attachments?: readonly EmailAttachment[]
}

/** The thing that puts a message on the wire. */
export type EmailTransport = (args: SendArgs) => Promise<void>

/**
 * A message built only once the switch has said yes.
 *
 * Building one needs more than the address (in production, the operator's
 * details), and nothing it needs may decide the answer while e-mail is off.
 */
export type DeferredSend = Omit<SendArgs, 'email'> & {
  render: () => RenderedEmail | Promise<RenderedEmail>
}

export type EmailSender = {
  /** Whether a message may leave through this sender. */
  readonly isAvailable: () => boolean
  /**
   * Send one message. Asks the switch FIRST.
   *
   * @throws {EmailSendingDisabledError} while e-mail is off.
   * @throws {EmailDeliveryError} on any refusal or transport fault.
   */
  readonly sendEmail: (args: SendArgs) => Promise<void>
  /**
   * Send a message that only an existing account causes: a password reset, an
   * address verification, an address-change confirmation.
   *
   * While e-mail is off this ends as if it had been sent, before the message
   * is built. The provider answers these requests for an unknown address with
   * success, so a thrown error would answer "does this address have an
   * account?". Any other failure still propagates.
   */
  readonly sendAccountEmail: (args: DeferredSend) => Promise<void>
  /**
   * Send a security notice: best effort, reported, never blocking.
   *
   * While e-mail is off it ends before the message is built. A notice that
   * cannot be built is logged at error and reported as not delivered: the
   * action it accompanies has already happened and must still answer as done.
   *
   * @returns whether it went out, so a caller can tell the user if it did not.
   */
  readonly sendSecurityNotice: (
    args: DeferredSend,
  ) => Promise<{ delivered: boolean }>
}

export const createEmailSender = ({
  transport,
  isOpen,
}: {
  transport: EmailTransport
  isOpen: () => boolean
}): EmailSender => {
  const sendEmail = async (args: SendArgs): Promise<void> => {
    if (!isOpen()) {
      authLog.warn('email.disabled', { kind: args.kind })
      throw new EmailSendingDisabledError()
    }

    await transport(args)
  }

  const sendAccountEmail = async ({
    render,
    ...args
  }: DeferredSend): Promise<void> => {
    if (!isOpen()) {
      authLog.warn('email.disabled', { kind: args.kind })
      return
    }

    try {
      await sendEmail({ ...args, email: await render() })
    } catch (error) {
      if (!(error instanceof EmailSendingDisabledError)) throw error
    }
  }

  const sendSecurityNotice = async ({
    render,
    ...args
  }: DeferredSend): Promise<{ delivered: boolean }> => {
    if (!isOpen()) {
      authLog.warn('email.disabled', { kind: args.kind })
      return { delivered: false }
    }

    let email: RenderedEmail

    try {
      email = await render()
    } catch (error) {
      authLog.error('email.render_failed', {
        kind: args.kind,
        reason: error instanceof Error ? error.name : 'unknown',
      })

      return { delivered: false }
    }

    try {
      await sendEmail({ ...args, email })

      return { delivered: true }
    } catch (error) {
      // A transport failure is already logged at error by the transport.
      // Swallowed HERE and only here, because the action it accompanies must
      // still complete.
      authLog.warn('email.notice_not_delivered', {
        kind: args.kind,
        email: args.to,
        retryable:
          error instanceof EmailDeliveryError ? error.retryable : false,
      })

      return { delivered: false }
    }
  }

  return Object.freeze({
    isAvailable: isOpen,
    sendEmail,
    sendAccountEmail,
    sendSecurityNotice,
  })
}
