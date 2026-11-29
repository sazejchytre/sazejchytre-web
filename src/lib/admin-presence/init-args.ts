/**
 * Arguments and password rules for the private command
 * (`src/scripts/admin-access.ts`).
 *
 * The password is never accepted as an argument or an environment variable:
 * both end up in shell history, process listings and container metadata. It
 * comes from a hidden prompt on a terminal, or from standard input with
 * `--password-stdin` (for piping from a password manager).
 *
 * Dependency-free apart from the shared password policy, so it is unit-tested
 * under Node's type stripping.
 */
import { checkPassword } from '../auth/password-policy.ts'

import { ADMINISTRATOR_MIN_PASSWORD_LENGTH } from './policy.ts'

export type Command = 'init' | 'verify' | 'recover' | 'status'

export type CommandArguments = {
  command: Command
  email?: string
  id?: number
  name?: string
  passwordFromStdin: boolean
}

export type ParseResult =
  { ok: true; value: CommandArguments } | { ok: false; error: string }

export const USAGE = [
  'Usage: admin-access <command> [options]',
  '  init     --email <address> --name <display name>   create the first administrator',
  '  verify   --email <address>                         verify and bind an existing password',
  '  recover  (--email <address> | --id <n>) [--email <new>] [--name <n>]',
  '                                                     set a new password, clear the lockout,',
  '                                                     revoke sessions, verify and bind',
  '  status                                             what the presence check sees',
  '  Passwords come from a hidden prompt, or standard input with --password-stdin.',
  '  They are never accepted as an argument.',
].join('\n')

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const COMMANDS: readonly Command[] = ['init', 'verify', 'recover', 'status']

export const parseCommandArguments = (argv: readonly string[]): ParseResult => {
  const [first, ...rest] = argv
  if (!first || !COMMANDS.includes(first as Command)) {
    return {
      ok: false,
      error: 'Give a command: init, verify, recover or status.',
    }
  }
  const command = first as Command

  let email: string | undefined
  let name: string | undefined
  let id: number | undefined
  let passwordFromStdin = false

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index] ?? ''
    const [flag, inline] = argument.startsWith('--')
      ? (argument.split(/=(.*)/s, 2) as [string, string | undefined])
      : [argument, undefined]

    const takeValue = (): string | undefined => {
      if (inline !== undefined) return inline
      const next = rest[index + 1]
      if (next === undefined || next.startsWith('--')) return undefined
      index += 1

      return next
    }

    switch (flag) {
      case '--email':
        email = takeValue()
        if (email === undefined)
          return { ok: false, error: '--email needs a value.' }
        break
      case '--name':
        name = takeValue()
        if (name === undefined)
          return { ok: false, error: '--name needs a value.' }
        break
      case '--id': {
        const value = takeValue()
        if (value === undefined || !/^[1-9][0-9]{0,9}$/.test(value)) {
          return { ok: false, error: '--id needs a positive integer.' }
        }
        id = Number(value)
        break
      }
      case '--password-stdin':
        passwordFromStdin = true
        break
      case '--password':
        return {
          ok: false,
          error:
            'The password is not accepted as an argument. Use the prompt or --password-stdin.',
        }
      default:
        return { ok: false, error: `Unknown argument: ${flag}` }
    }
  }

  const normalisedEmail = email?.trim().toLowerCase()
  const trimmedName = name?.trim()

  if (normalisedEmail !== undefined && !EMAIL.test(normalisedEmail)) {
    return { ok: false, error: 'The --email value is not a valid address.' }
  }
  if (trimmedName !== undefined && trimmedName.length === 0) {
    return { ok: false, error: 'The --name value is empty.' }
  }

  switch (command) {
    case 'init':
      if (!normalisedEmail || !trimmedName) {
        return { ok: false, error: 'init needs --email and --name.' }
      }
      break
    case 'verify':
      if (!normalisedEmail || id !== undefined) {
        return { ok: false, error: 'verify needs --email (and no --id).' }
      }
      break
    case 'recover':
      if (!normalisedEmail && id === undefined) {
        return { ok: false, error: 'recover needs --email or --id.' }
      }
      break
    case 'status':
      if (
        normalisedEmail ||
        trimmedName ||
        id !== undefined ||
        passwordFromStdin
      ) {
        return { ok: false, error: 'status takes no options.' }
      }
      break
  }

  return {
    ok: true,
    value: {
      command,
      ...(normalisedEmail ? { email: normalisedEmail } : {}),
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(id !== undefined ? { id } : {}),
      passwordFromStdin,
    },
  }
}

/** Does this command need a password? */
export const needsPassword = (command: Command): boolean => command !== 'status'

/** Does this command set a NEW password (so it is checked and asked twice)? */
export const setsPassword = (command: Command): boolean =>
  command === 'init' || command === 'recover'

export type PasswordVerdict = { ok: true } | { ok: false; error: string }

/**
 * The customer password policy (length, common-password list), with a
 * longer minimum: this account can read every customer and accounting
 * record.
 */
export const checkAdministratorPassword = (
  password: string,
): PasswordVerdict => {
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
            : 'The password is not acceptable.',
    }
  }

  return { ok: true }
}

/** Standard input as a password: one trailing newline removed, no more. */
export const passwordFromStdinText = (text: string): string =>
  text.replace(/\r?\n$/, '')
