'use client'
/**
 * The code editor of the admin (Payload's `json` and `code` fields) runs the
 * Monaco bundled with this app, served from this origin (owner decision R26).
 *
 * `@payloadcms/ui` ships its client code pre-bundled, with a PRIVATE copy of
 * `@monaco-editor/react` and `@monaco-editor/loader`. Left alone, that loader
 * injects `loader.js` of Monaco 0.55.1 from cdn.jsdelivr.net: a third-party
 * script in the admin, which the admin Content-Security-Policy refuses
 * (SC-012), and which carries a DOMPurify older than the 3.5.0 floor. No
 * import from this app reaches that private copy, so the pnpm patch of
 * `@payloadcms/ui` (`patches/@payloadcms__ui@3.90.2.patch`) replaces its CDN
 * branch with a call to the function registered here, and its CDN default
 * with a same-origin path that does not exist. There is no remote fallback:
 * without this function the editor fails closed and shows its error state.
 *
 * This module is part of the admin layout (`admin.components.providers`), so
 * it is evaluated before any editor can mount. Monaco itself is loaded only
 * when an editor asks for it. Maintenance and removal: `patches/README.md`.
 */
import type { ReactNode } from 'react'

declare global {
  interface Window {
    /** Read by the patched Monaco loader inside `@payloadcms/ui`. */
    __sazejchytreLocalMonaco?: () => Promise<unknown>
  }
}

let local: Promise<unknown> | undefined

if (typeof window !== 'undefined') {
  window.__sazejchytreLocalMonaco = () =>
    (local ??= import('./local-monaco').then(({ monaco }) => monaco))
}

export const LocalMonacoProvider = ({
  children,
}: {
  children: ReactNode
}): ReactNode => children
