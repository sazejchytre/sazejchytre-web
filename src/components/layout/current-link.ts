/** Is this link the page we are on? PURE. */
export const isCurrentLink = (
  pathname: string | null,
  href: string,
): boolean => {
  if (pathname === null) return false
  if (href === '/') return pathname === '/'

  // A tip page is reached from the history and belongs to it.
  if (href === '/historie' && pathname.startsWith('/tipy/')) return true

  return pathname === href || pathname.startsWith(`${href}/`)
}
