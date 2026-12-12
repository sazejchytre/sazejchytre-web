/**
 * The shape of a Stripe secret API key, and whether a key is live.
 *
 * This module imports nothing, on purpose. `src/lib/env.ts` validates
 * `STRIPE_SECRET_KEY` with the rule below, so anything imported here would
 * load before the environment is validated, and an import of the environment
 * would be a cycle. It also lets the unit tests check the rule without a
 * server environment.
 */

/**
 * A secret (`sk_`) or restricted (`rk_`) key, in test or live mode.
 *
 * A restricted key is the recommended runtime credential: it holds only the
 * permissions the application uses (listed in `.env.example`), so a leaked
 * key cannot do more than the application itself could.
 *
 * The body after the mode is letters, digits and underscores. Real keys are
 * alphanumeric; the underscore is allowed because the structurally valid,
 * non-functional placeholders in CI and in the deployment tooling use it.
 * Anything else, in particular whitespace, a line ending or quotes copied in
 * with the value, fails the boot here instead of failing the first API call
 * with an authentication error that reads like a revoked key.
 *
 * Live keys are accepted: production has to be able to hold one. Telling
 * test from live is a runtime decision, see `isLiveStripeKey`.
 */
const STRIPE_SECRET_KEY = /^(?:sk|rk)_(?:test|live)_[A-Za-z0-9_]+$/

/** Is this a Stripe secret or restricted API key? */
export const isStripeSecretKey = (value: string): boolean =>
  STRIPE_SECRET_KEY.test(value)

/** Why the environment schema rejects a value. Never includes the value. */
export const STRIPE_SECRET_KEY_FORMAT_ERROR =
  'must be a Stripe secret or restricted key (sk_… or rk_…, test or live)'

/**
 * Is this a live-mode key?
 *
 * Used by the product reconciliation script, which refuses to touch live data
 * without an explicit confirmation flag. Deliberately a runtime check rather
 * than something the env schema enforces: production genuinely needs a live
 * key, so a schema that rejected one would simply be wrong, and a schema that
 * ignored the distinction would let a script meant for test mode rewrite real
 * prices.
 */
export const isLiveStripeKey = (key: string): boolean =>
  /^(?:sk|rk|pk)_live_/.test(key)
