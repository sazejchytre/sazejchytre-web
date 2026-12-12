/**
 * Which public forms this site offers. Both are off for the first launch.
 *
 * One switch, read in two places:
 *
 *   - the server actions ask it FIRST, before reading the submission, so a
 *     closed form stores nothing, queues nothing and calls nobody. This is
 *     the control;
 *   - the pages ask it before rendering a form, so a visitor is not offered
 *     one that refuses. This is presentation only.
 *
 * It is a constant and not an environment variable on purpose: opening a form
 * takes a reviewed change, and no deployment setting can do it by accident.
 * It also does not depend on `LAUNCH_MODE`, so a wider mode does not open it.
 *
 * Before turning one on: SC-020 (both), SC-031 (contact), SC-032 (newsletter).
 *
 * Dependency-free, so it runs under Node's native type stripping in tests.
 */
export type PublicForm = 'contact' | 'newsletter'

const PUBLIC_FORMS: Readonly<Record<PublicForm, boolean>> = Object.freeze({
  contact: false,
  newsletter: false,
})

/**
 * Is this form open?
 *
 * Fails closed: only the exact boolean `true`, set for this form itself, opens
 * it. The second argument exists so a test can prove that.
 */
export const isPublicFormEnabled = (
  form: PublicForm,
  switches: Readonly<Record<string, unknown>> = PUBLIC_FORMS,
): boolean => Object.hasOwn(switches, form) && switches[form] === true
