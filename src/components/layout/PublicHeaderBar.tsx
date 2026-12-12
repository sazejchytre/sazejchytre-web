'use client'

/**
 * The public header and its mobile panel (D-005 point 2).
 *
 * Client code for two reasons only: the panel's open state, and
 * `aria-current`, which needs the path. The panel is in normal flow directly
 * below the header. Escape closes it and returns focus to the trigger;
 * opened from the keyboard, focus moves to its first link; following a link
 * closes it, because a client navigation keeps this component mounted.
 */
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useEffect, useId, useRef, useState } from 'react'

import {
  CloseIcon,
  LogoMark,
  MenuIcon,
} from '@/app/(preview)/nahled/homepage/parts'
import type { Theme } from '@/lib/design/theme'

import { Button } from '../ui/Button'
import { cn } from '../ui/cn'
import { isCurrentLink } from './current-link'
import { ThemeSwitch } from './ThemeSwitch'

export type PublicHeaderText = {
  brand: string
  ageBadge: string
  ageLong: string
  navLabel: string
  cta: string
  menu: { open: string; close: string }
  theme: Readonly<Record<Theme, string>>
}

export type PublicNavItem = { href: string; label: string }

const CTA_HREF = '/historie'

export const PublicHeaderBar = ({
  items,
  text,
}: {
  items: readonly PublicNavItem[]
  text: PublicHeaderText
}) => {
  const pathname = usePathname()
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const focusFirstOnOpen = useRef(false)

  useEffect(() => {
    if (!open) return

    if (focusFirstOnOpen.current) {
      focusFirstOnOpen.current = false
      panelRef.current?.querySelector<HTMLElement>('a[href]')?.focus()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return

      setOpen(false)
      triggerRef.current?.focus()
    }

    document.addEventListener('keydown', onKeyDown)

    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  const close = () => setOpen(false)

  // As drawn, the first link is at full strength and the rest are dimmed.
  // The current page is at full strength too, and underlined, so it is not
  // told apart by tone alone.
  const navLink = (item: PublicNavItem, index: number, className?: string) => {
    const current = isCurrentLink(pathname, item.href)

    return (
      <Link
        href={item.href}
        aria-current={current ? 'page' : undefined}
        onClick={close}
        className={cn(
          'v3-navlink',
          className,
          index > 0 && !current && 'v3-navlink--dim',
          current && 'underline decoration-2 underline-offset-8',
        )}
      >
        {item.label}
      </Link>
    )
  }

  return (
    <div className="v3">
      <header className="v3-header">
        <div className="v3-container v3-header__bar">
          <Link href="/" className="v3-logo min-h-11" onClick={close}>
            <LogoMark className="v3-logo__mark" />
            <span className="v3-wordmark">{text.brand}</span>
            <span className="v3-age" aria-hidden="true">
              {text.ageBadge}
            </span>
            <span className="sr-only-focusable">{text.ageLong}</span>
          </Link>

          <nav aria-label={text.navLabel} className="v3-nav">
            {items.map((item, index) => (
              <span key={item.href} className="inline-flex">
                {navLink(item, index, 'inline-flex min-h-11 items-center')}
              </span>
            ))}
          </nav>

          <div className="v3-header__actions">
            <ThemeSwitch labels={text.theme} />
            <Button
              href={CTA_HREF}
              variant="primary"
              size="md"
              arrow
              className="v3-header__cta"
            >
              {text.cta}
            </Button>
            <button
              ref={triggerRef}
              type="button"
              className="v3-iconbtn v3-hamburger"
              aria-expanded={open}
              aria-controls={panelId}
              aria-label={open ? text.menu.close : text.menu.open}
              onClick={(event) => {
                // `detail` is 0 for a click made with Enter or Space.
                focusFirstOnOpen.current = !open && event.detail === 0
                setOpen(!open)
              }}
            >
              {open ? <CloseIcon size={22} /> : <MenuIcon size={22} />}
            </button>
          </div>
        </div>
      </header>

      <div id={panelId} ref={panelRef} className="v3-menu" hidden={!open}>
        <div className="v3-container">
          <nav aria-label={text.navLabel}>
            <ul className="v3-menu__list">
              {items.map((item, index) => (
                <li key={item.href} className="v3-menu__item">
                  {navLink(item, index, 'v3-menu__link')}
                </li>
              ))}
            </ul>
            <Button
              href={CTA_HREF}
              variant="primary"
              size="md"
              arrow
              className="v3-menu__cta"
              onClick={close}
            >
              {text.cta}
            </Button>
          </nav>
        </div>
      </div>
    </div>
  )
}
