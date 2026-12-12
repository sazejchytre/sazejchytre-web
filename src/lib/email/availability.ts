/**
 * Whether this site may send anything to an e-mail provider. Off for the
 * first launch (owner decision R6).
 *
 *   - `transactional`: every message sent through `lib/auth/email.ts`.
 *   - `newsletter`: the Ecomail list, `lib/forms/ecomail.ts`.
 *
 * A constant and not an environment variable on purpose: turning e-mail on
 * takes a reviewed change, and no deployment setting or API key can do it by
 * accident. It does not depend on `LAUNCH_MODE`.
 *
 * Before turning one on: SC-031 (transactional), SC-032 (newsletter).
 *
 * Dependency-free, so it runs under Node's native type stripping in tests.
 */
export type ExternalEmail = 'transactional' | 'newsletter'

const EXTERNAL_EMAIL: Readonly<Record<ExternalEmail, boolean>> = Object.freeze({
  transactional: false,
  newsletter: false,
})

/**
 * May this kind of message leave?
 *
 * Fails closed: only the exact boolean `true`, set for this kind itself, opens
 * it. The second argument exists so a test can prove that.
 */
export const isExternalEmailEnabled = (
  kind: ExternalEmail,
  switches: Readonly<Record<string, unknown>> = EXTERNAL_EMAIL,
): boolean => Object.hasOwn(switches, kind) && switches[kind] === true
