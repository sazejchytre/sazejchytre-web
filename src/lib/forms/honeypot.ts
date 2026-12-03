/**
 * The hidden input's name. Must stay in step with the form component.
 *
 * Its own file, because the form runs in the browser: importing this from
 * `schema.ts` sent the whole of `zod` there too.
 */
export const HONEYPOT_FIELD = 'website'
