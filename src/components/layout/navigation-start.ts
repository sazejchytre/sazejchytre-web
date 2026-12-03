/** The parts of a click and its link that decide whether a page is loading. */
export type LinkClick = {
  /** The link's absolute address. */
  href: string
  target: string
  download: boolean
  button: number
  /** Ctrl, Cmd, Shift or Alt was held: the browser opens it elsewhere. */
  modified: boolean
}

/** Does this click replace the page at `current` with another one? PURE. */
export const startsNavigation = (
  click: LinkClick,
  current: string,
): boolean => {
  if (click.button !== 0 || click.modified || click.download) return false
  if (click.target !== '' && click.target !== '_self') return false

  if (!URL.canParse(click.href)) return false

  const to = new URL(click.href)
  const from = new URL(current)

  return (
    to.origin === from.origin &&
    to.pathname + to.search !== from.pathname + from.search
  )
}
