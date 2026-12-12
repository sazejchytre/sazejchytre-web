/**
 * Watch the e-mail callbacks better-auth calls, WITHOUT replacing them.
 *
 * For the DB tests only. Each watched callback writes down what the library
 * handed it (recipient, link, token) and then runs the production callback
 * unchanged, so the production sender still decides. While e-mail is off it
 * refuses before a message is built; nothing here can make one leave or open
 * the switch.
 *
 * Installed on the live auth context, which is the object every endpoint and
 * `auth.handler` read the callbacks from on each request. `restore()` puts the
 * originals back.
 */
import type { Auth } from '@/lib/auth/config'

export type AuthCallbackName =
  | 'sendVerificationEmail'
  | 'sendResetPassword'
  | 'onPasswordReset'
  | 'sendChangeEmailConfirmation'

export type AuthCallbackCall = {
  callback: AuthCallbackName
  /** The address the production callback sends to. */
  to: string
  url?: string
  token?: string
  newEmail?: string
}

type Data = {
  user: { email: string }
  url?: string
  token?: string
  newEmail?: string
}

type Holder = Record<string, unknown> | undefined

export const watchAuthCallbacks = async (
  auth: Auth,
): Promise<{ calls: AuthCallbackCall[]; restore: () => void }> => {
  const { options } = await auth.$context
  const calls: AuthCallbackCall[] = []
  const restores: (() => void)[] = []

  const watch = (holder: Holder, name: AuthCallbackName): void => {
    const original = holder?.[name]

    // Not configured: there is nothing to watch, and a test that expects this
    // callback to run fails on the calls it does not see.
    if (!holder || typeof original !== 'function') return

    holder[name] = async (data: Data, request?: Request): Promise<unknown> => {
      calls.push({
        callback: name,
        to: data.user.email,
        ...(data.url === undefined ? {} : { url: data.url }),
        ...(data.token === undefined ? {} : { token: data.token }),
        ...(data.newEmail === undefined ? {} : { newEmail: data.newEmail }),
      })

      return (original as (d: Data, r?: Request) => Promise<unknown>)(
        data,
        request,
      )
    }

    restores.push(() => {
      holder[name] = original
    })
  }

  watch(options.emailVerification as Holder, 'sendVerificationEmail')
  watch(options.emailAndPassword as Holder, 'sendResetPassword')
  watch(options.emailAndPassword as Holder, 'onPasswordReset')
  watch(options.user?.changeEmail as Holder, 'sendChangeEmailConfirmation')

  return {
    calls,
    restore: () => {
      for (const undo of restores.reverse()) undo()
    },
  }
}
