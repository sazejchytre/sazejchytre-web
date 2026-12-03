/**
 * Theme switching for the V3 design (D-005, handoff 6.15). PURE.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE RULES
 *
 *   - Dark is the default. The server renders `data-theme="dark"` on the
 *     root element, so a visitor with no stored preference, or with
 *     JavaScript off, gets dark.
 *   - The toggle stores the choice in `localStorage` under one key.
 *   - The system colour scheme is NOT read: the owner asked for a manual
 *     toggle with a persisted preference.
 *   - No wrong-theme flash: `THEME_SCRIPT` runs in `<head>` before the body
 *     is parsed, so before first paint, and swaps the attribute for the
 *     stored value. It is the only inline script the design adds.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY THE SCRIPT LOOKS LIKE THIS
 *
 * The project ships no Content-Security-Policy today and a nonce-based one
 * is SC-012's work, so the script must work with the headers exactly as they
 * are and accept a nonce later without being rewritten. It is a constant
 * string rendered by the framework as one `<script>` element (a nonce is
 * then one prop), with no `eval`, no `new Function`, no event handler
 * attributes and no `style` writes. It sets one data attribute and nothing
 * else, and any failure (storage disabled, a value that is not a theme)
 * leaves the server's dark default in place.
 */

export type Theme = 'dark' | 'light'

export const DEFAULT_THEME: Theme = 'dark'

/** The `localStorage` key. One key, no prefix games. */
export const THEME_STORAGE_KEY = 'sc-theme'

/** The attribute on `<html>` that the token blocks in globals.css select on. */
export const THEME_ATTRIBUTE = 'data-theme'

export const isTheme = (value: unknown): value is Theme =>
  value === 'dark' || value === 'light'

export const otherTheme = (theme: Theme): Theme =>
  theme === 'dark' ? 'light' : 'dark'

/**
 * Executed in `<head>` before first paint. Keep it short and give it no other
 * job; `theme.test.ts` runs it against fake storage and pins its shape.
 */
export const THEME_SCRIPT = `try{var t=localStorage.getItem('${THEME_STORAGE_KEY}');if(t==='light'||t==='dark')document.documentElement.setAttribute('${THEME_ATTRIBUTE}',t)}catch(e){}`
