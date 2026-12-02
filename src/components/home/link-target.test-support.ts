/** The public pages the homepage may link to. Test support only. */
const PUBLIC = new Set(['/', '/historie', '/metodika', '/cenik', '/kontakt'])

export const isPublicLink = (href: string): boolean =>
  PUBLIC.has(href) || /^\/tipy\/[a-z0-9-]+$/.test(href)
