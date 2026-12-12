/**
 * Administrator credentials: the password policy, and an independent check
 * of a password against a stored salt and hash.
 *
 * ONE POLICY. `checkAdministratorPassword` is applied wherever an
 * administrator password is set — the private command, an account created or
 * changed through Payload (admin panel, REST, Local API), a password reset —
 * and again wherever one is bound (`hooks.ts`). It is the customer policy
 * (`src/lib/auth/password-policy.ts`: length in code points, not whitespace
 * only, at most 200 characters, not a common password) with a longer minimum.
 * Everything it accepts is also accepted by Payload's sign-in input, which
 * only refuses a password that is empty or whitespace.
 *
 * INDEPENDENT CHECK. `verifyStoredPassword` recomputes the hash the way
 * Payload 3.90 stores it (`payload/dist/auth/strategies/local/`
 * `generatePasswordSaltHash.js`, `authenticate.js`): PBKDF2-SHA256 over the
 * password and the hex salt, 600 000 iterations and 32 bytes behind the
 * `pbkdf2-sha256-v1:` prefix, or the legacy 25 000 iterations and 512 bytes
 * without it, compared in constant time. A binding is written only after this
 * check passes for exactly the salt and hash being bound, so it never rests
 * on Payload's internal state alone. The DB suite checks that this function
 * and Payload's own sign-in agree on both formats; if a Payload upgrade
 * changes the format, sign-ins stop binding (and the suite fails) rather than
 * binding something unchecked.
 *
 * Dependency-free apart from Node built-ins and the policy module: unit tests
 * run it under Node's type stripping.
 */
import { pbkdf2, timingSafeEqual } from 'node:crypto'

import { checkPassword } from '../auth/password-policy.ts'

import { ADMINISTRATOR_MIN_PASSWORD_LENGTH } from './policy.ts'

export type PasswordVerdict = { ok: true } | { ok: false; error: string }

/**
 * The customer password policy (length, whitespace, common-password list),
 * with a longer minimum: this account can read every customer and
 * accounting record.
 */
export const checkAdministratorPassword = (
  password: unknown,
): PasswordVerdict => {
  if (typeof password !== 'string') {
    return { ok: false, error: 'The password must be text.' }
  }
  if ([...password].length < ADMINISTRATOR_MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      error: `The password must have at least ${ADMINISTRATOR_MIN_PASSWORD_LENGTH} characters.`,
    }
  }

  const check = checkPassword(password)

  if (!check.ok) {
    return {
      ok: false,
      error:
        check.reason === 'TOO_COMMON'
          ? 'The password is on the list of common passwords.'
          : check.reason === 'TOO_LONG'
            ? 'The password is too long.'
            : check.reason === 'WHITESPACE_ONLY'
              ? 'The password cannot consist of spaces only.'
              : 'The password is not acceptable.',
    }
  }

  return { ok: true }
}

const CURRENT_PREFIX = 'pbkdf2-sha256-v1:'
const CURRENT = { iterations: 600_000, keyLength: 32 }
const LEGACY = { iterations: 25_000, keyLength: 512 }

/** The parameters a stored hash was made with, and its hex digest. */
export const hashParameters = (
  hash: string,
): { iterations: number; keyLength: number; hex: string } =>
  hash.startsWith(CURRENT_PREFIX)
    ? { ...CURRENT, hex: hash.slice(CURRENT_PREFIX.length) }
    : { ...LEGACY, hex: hash }

/**
 * Does `password` match this stored salt and hash? False for anything
 * malformed; never throws.
 */
export const verifyStoredPassword = async (
  password: unknown,
  salt: unknown,
  hash: unknown,
): Promise<boolean> => {
  if (
    typeof password !== 'string' ||
    typeof salt !== 'string' ||
    typeof hash !== 'string' ||
    salt.length === 0 ||
    hash.length === 0
  ) {
    return false
  }
  const { iterations, keyLength, hex } = hashParameters(hash)
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length !== keyLength * 2) return false
  const stored = Buffer.from(hex, 'hex')

  try {
    const computed = await new Promise<Buffer>((resolve, reject) =>
      pbkdf2(password, salt, iterations, keyLength, 'sha256', (error, key) =>
        error ? reject(error) : resolve(key),
      ),
    )

    return (
      computed.length === stored.length && timingSafeEqual(computed, stored)
    )
  } catch {
    return false
  }
}
