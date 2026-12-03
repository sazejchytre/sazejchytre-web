/**
 * Which message namespaces the BROWSER gets.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY NOT ALL OF THEM
 *
 * `NextIntlClientProvider` serialises whatever it is handed into the HTML of
 * every page. Handed the whole catalogue, it ships all 10 236 bytes of it
 * everywhere — and a Lighthouse run on `/historie` found a contact-form error
 * string ("Zprávu se nepodařilo odeslat") sitting in the markup of a page
 * that has no form on it.
 *
 * It is not a large number. It is pure waste, though: server components
 * resolve their text on the server through `getTranslations`, so `common`,
 * `home`, `history`, `tip`, `pricing` and `legal` — 7 889 of those bytes —
 * are never read by anything in the browser.
 *
 * Today no namespace is sent. The forms and the error page get their texts as
 * props or from a small file, because the library alone is 12 kB gzip on every
 * page that uses it (D-024). The list stays as a guard: a client component that
 * calls `useTranslations` fails `client-messages.test.ts` until it is added
 * here and a provider is placed around it.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE FAILURE MODE IF THIS LIST GOES STALE
 *
 * A new client component calling `useTranslations('pricing')` would find
 * nothing. In development that throws, loudly, which is fine. In PRODUCTION
 * `onError` deliberately swallows it and `getMessageFallback` returns the
 * key — so the page would quietly render `pricing.cta` as the button label.
 * A missing namespace is therefore a silent, production-only defect, which is
 * the worst shape a bug can have.
 *
 * `client-messages.test.ts` scans every `'use client'` file for
 * `useTranslations(...)` calls and fails if one names a namespace that is not
 * in this list. The list is enforced, not documented.
 */
import type { Messages } from './messages/cs.ts'

/**
 * Top-level namespaces sent to the browser.
 *
 * A client component may use a nested path — `contact.form`, `errors.generic`
 * — and the test resolves those to their top-level namespace before checking.
 */
export const CLIENT_NAMESPACES =
  [] as const satisfies readonly (keyof Messages)[]

export type ClientNamespace = (typeof CLIENT_NAMESPACES)[number]

export type ClientMessages = Pick<Messages, ClientNamespace>

/**
 * Narrow a full catalogue to the client's share.
 *
 * Takes `Messages` rather than next-intl's loose `AbstractIntlMessages` so
 * that a renamed namespace is a type error here rather than an empty object
 * in the browser.
 */
export const pickClientMessages = (messages: Messages): ClientMessages =>
  Object.fromEntries(
    CLIENT_NAMESPACES.map((namespace) => [namespace, messages[namespace]]),
  ) as ClientMessages
