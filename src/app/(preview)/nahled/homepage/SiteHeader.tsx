'use client'

/**
 * The preview's header and its mobile navigation panel (handoff 6.2, 6.13).
 *
 * ──────────────────────────────────────────────────────────────────────────
 * THE PANEL, EXACTLY AS APPROVED
 *
 *   - A sibling of the header, directly below it, in normal flow: no
 *     overlay, no drawer, no transform, no animation, no scroll locking,
 *     and so no focus trap.
 *   - The same four links as the desktop navigation, in the same order,
 *     then the primary button. Nothing added.
 *   - The trigger is the artifact's hamburger: `aria-expanded`,
 *     `aria-controls`, and a name that switches between "Otevřít menu" and
 *     "Zavřít menu"; the icon becomes an X while open.
 *   - Escape closes the panel and returns focus to the trigger. Opened from
 *     the keyboard, focus moves to the first link.
 *
 * The header is a client component only because the trigger and the panel
 * share one piece of state; everything in it is static.
 */
import { useEffect, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/Button'
import { cn } from '@/components/ui/cn'

import { COPY } from './copy'
import { CloseIcon, InertLink, LogoMark, MenuIcon } from './parts'
import { ThemeToggle } from './ThemeToggle'

export const SiteHeader = () => {
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const focusFirstOnOpen = useRef(false)

  useEffect(() => {
    if (!open) return

    if (focusFirstOnOpen.current) {
      focusFirstOnOpen.current = false
      panelRef.current?.querySelector<HTMLElement>('[role="link"]')?.focus()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return

      setOpen(false)
      triggerRef.current?.focus()
    }

    document.addEventListener('keydown', onKeyDown)

    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  return (
    <>
      <header className="v3-header">
        <div className="v3-container v3-header__bar">
          <InertLink className="v3-logo">
            <LogoMark className="v3-logo__mark" />
            <span className="v3-wordmark">{COPY.brand}</span>
            <span className="v3-age">{COPY.ageBadge}</span>
          </InertLink>

          <nav aria-label={COPY.header.navLabel} className="v3-nav">
            {COPY.header.nav.map((label, index) => (
              <InertLink
                key={label}
                className={cn('v3-navlink', index > 0 && 'v3-navlink--dim')}
              >
                {label}
              </InertLink>
            ))}
          </nav>

          <div className="v3-header__actions">
            <ThemeToggle />
            <Button
              inertLink
              variant="primary"
              size="md"
              arrow
              className="v3-header__cta"
            >
              {COPY.header.cta}
            </Button>
            <button
              ref={triggerRef}
              type="button"
              className="v3-iconbtn v3-hamburger"
              aria-expanded={open}
              aria-controls={panelId}
              aria-label={open ? COPY.header.menu.close : COPY.header.menu.open}
              onClick={(event) => {
                // `detail` is 0 for a click synthesised from Enter or Space.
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
          <nav aria-label={COPY.header.navLabel}>
            <ul className="v3-menu__list">
              {COPY.header.nav.map((label, index) => (
                <li key={label} className="v3-menu__item">
                  <InertLink
                    className={cn(
                      'v3-navlink v3-menu__link',
                      index > 0 && 'v3-navlink--dim',
                    )}
                  >
                    {label}
                  </InertLink>
                </li>
              ))}
            </ul>
            {/* Inside the landmark, so nothing in the panel sits outside one. */}
            <Button
              inertLink
              variant="primary"
              size="md"
              arrow
              className="v3-menu__cta"
            >
              {COPY.header.cta}
            </Button>
          </nav>
        </div>
      </div>
    </>
  )
}
