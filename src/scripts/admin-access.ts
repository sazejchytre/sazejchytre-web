/**
 * Private administrator command: initialization, verification and recovery.
 *
 * Runs from a shell on the server, against the configured database, with the
 * web application running or stopped. It is not reachable over HTTP. The
 * procedure is in `docs/DEPLOYMENT.md` ("First administrator").
 *
 *   node --env-file-if-exists=.env --no-deprecation --import tsx \
 *     src/scripts/admin-access.ts <init|verify|recover|status> [options]
 *
 * Each command is one database transaction under the administrator lock, in
 * every environment: it either completes or leaves nothing behind, and can be
 * re-run after any interruption (`src/lib/admin-presence/commands.ts`).
 * Success is printed only after the database has confirmed the commit and
 * the account has been read back as usable with the new binding.
 *
 * DEADLINE. Everything from the first database query on is bounded
 * (`COMMAND_DEADLINE_MS`). When it passes
 * the process exits, which closes its connections; the database then rolls
 * back the open transaction, so nothing can be written after that point.
 *
 * Passwords come from a hidden prompt (asked twice when setting one), or from
 * standard input with `--password-stdin`. Never from an argument or a
 * variable. The command prints no password, salt, hash, token or connection
 * string, and reduces database errors to their class and SQLSTATE.
 *
 * Exit codes: 0 done and confirmed · 2 refused (nothing changed) · 3 refused
 * because the account is temporarily locked (nothing changed) · 4 the outcome
 * could not be confirmed (run `status`) · 1 anything else (nothing changed).
 */
/* eslint-disable no-console -- this is a CLI; stdout is its interface. */
import { stdin, stdout } from 'node:process'

import {
  COMMAND_DEADLINE_MS,
  OUTCOME_UNKNOWN_EXIT_CODE,
} from '../lib/admin-presence/policy.ts'
import {
  USAGE,
  checkAdministratorPassword,
  needsPassword,
  parseCommandArguments,
  passwordFromStdinText,
  setsPassword,
} from '../lib/admin-presence/init-args.ts'

// Payload and its configuration are imported only once the arguments and the
// password have been checked (below): loading them takes a while, and a
// refusal should not.

const fail = (message: string, code = 2): never => {
  console.error(`admin-access: ${message}`)
  process.exit(code)
}

const readAllStdin = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of stdin) chunks.push(Buffer.from(chunk))

  return Buffer.concat(chunks).toString('utf8')
}

/** One line from the terminal without echoing it. */
const promptHidden = (question: string): Promise<string> =>
  new Promise((resolve, reject) => {
    if (!stdin.isTTY) {
      reject(
        new Error(
          'No terminal for the password prompt. Run with a TTY (docker -it) or pass --password-stdin.',
        ),
      )
      return
    }

    stdout.write(question)
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')

    let value = ''

    const done = (error?: Error) => {
      stdin.setRawMode(false)
      stdin.pause()
      stdin.removeListener('data', onData)
      stdout.write('\n')
      if (error) reject(error)
      else resolve(value)
    }

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return done()
        if (char === '\u0003') return done(new Error('Cancelled.'))
        if (char === '\u007f' || char === '\b') {
          value = [...value].slice(0, -1).join('')
          continue
        }
        value += char
      }
    }

    stdin.on('data', onData)
  })

const parsed = parseCommandArguments(process.argv.slice(2))
if (!parsed.ok) fail(`${parsed.error}\n${USAGE}`)
const args = parsed.ok ? parsed.value : (undefined as never)

let password = ''
if (needsPassword(args.command)) {
  try {
    if (args.passwordFromStdin) {
      password = passwordFromStdinText(await readAllStdin())
    } else {
      const label = setsPassword(args.command) ? 'New password: ' : 'Password: '
      password = await promptHidden(label)
      if (setsPassword(args.command)) {
        const repeated = await promptHidden('Repeat new password: ')
        if (repeated !== password) fail('The two passwords do not match.')
      }
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : 'No password read.')
  }
  if (setsPassword(args.command)) {
    const verdict = checkAdministratorPassword(password)
    if (!verdict.ok) fail(verdict.error)
  } else if (password.length === 0) {
    fail('No password given.')
  }
}

const { getPayload } = await import('payload')
const { default: config } = await import('../payload.config.ts')
const commands = await import('../lib/admin-presence/commands.ts')

let payload: Awaited<ReturnType<typeof getPayload>>
try {
  payload = await getPayload({ config })
} catch (error) {
  payload = fail(`could not start Payload: ${commands.safeMessage(error)}`, 1)
}

// From the first query on, the run is bounded. (Loading Payload and the
// configuration before this point writes nothing.)
let committing = false
const onCommitStart = () => {
  committing = true
}
const deadline = setTimeout(() => {
  const seconds = COMMAND_DEADLINE_MS / 1000
  fail(
    committing
      ? `no answer within ${seconds} s while committing; the outcome is unknown. Run "status".`
      : `no answer within ${seconds} s; stopped. The database rolls back the open transaction of this closed connection. Nothing was changed.`,
    committing ? OUTCOME_UNKNOWN_EXIT_CODE : 1,
  )
}, COMMAND_DEADLINE_MS)

const database = await (
  payload.db as unknown as {
    pool: { query: (text: string) => Promise<{ rows: { name: string }[] }> }
  }
).pool.query('SELECT current_database() AS "name"')
console.log(`admin-access: database "${database.rows[0]?.name ?? 'unknown'}"`)

try {
  if (args.command === 'status') {
    const status = await commands.administratorStatus(payload)
    console.log(`admin-access: usable administrators: ${status.usable}`)
    for (const account of status.accounts) {
      console.log(
        `admin-access:   id ${account.id}: ${account.state}${account.locked ? ', locked out' : ''}`,
      )
    }
  } else {
    const result =
      args.command === 'init'
        ? await commands.initAdministrator(payload, {
            email: args.email as string,
            name: args.name as string,
            password,
            onCommitStart,
          })
        : args.command === 'verify'
          ? await commands.verifyAdministrator(payload, {
              email: args.email as string,
              password,
              onCommitStart,
            })
          : await commands.recoverAdministrator(payload, {
              email: args.email,
              id: args.id,
              name: args.name,
              password,
              onCommitStart,
            })
    for (const line of result.lines) console.log(`admin-access: ${line}`)
    console.log(
      `admin-access: usable administrators: ${result.usableAdministrators}`,
    )
  }
} catch (error) {
  const code =
    error instanceof commands.CommandRefusal
      ? error.exitCode
      : (error as { status?: unknown }).status === 409 ||
          (error as { status?: unknown }).status === 403
        ? 2
        : 1
  const message = commands.safeMessage(error)
  const explicit =
    error instanceof commands.CommandRefusal && !error.appendNothingChanged
  fail(explicit ? message : `${message} Nothing was changed.`, code)
}

clearTimeout(deadline)
process.exit(0)
