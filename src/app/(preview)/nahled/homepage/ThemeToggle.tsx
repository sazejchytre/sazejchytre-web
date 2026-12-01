'use client'

/**
 * The theme toggle (handoff 6.15).
 *
 * The icon is switched by CSS from the theme attribute, so it is right on
 * first paint, before this component hydrates. The accessible name names
 * the action and follows the attribute through `useSyncExternalStore`: the
 * server snapshot is the dark default, the client reads the attribute the
 * head script may already have changed, so there is no hydration mismatch.
 *
 * Known limit: until hydration, a visitor with a stored light preference
 * gets the server's dark-default name ("Přepnout na světlý režim") on a page
 * that is already light. Hydration corrects it. A stylesheet-only remedy
 * exists (two visually hidden names inside the button, switched by the theme
 * attribute), but it replaces `aria-label`, which is how the approved
 * behaviour names this toggle (handoff 6.15), so it is the owner's decision.
 * The head script would not change either way.
 *
 * Clicking writes the attribute and the stored preference. Nothing animates.
 */
import { useSyncExternalStore } from 'react'

import {
  DEFAULT_THEME,
  THEME_ATTRIBUTE,
  THEME_STORAGE_KEY,
  isTheme,
  otherTheme,
  type Theme,
} from '@/lib/design/theme'

import { COPY } from './copy'
import { MoonIcon, SunIcon } from './parts'

const subscribe = (onChange: () => void) => {
  const observer = new MutationObserver(onChange)

  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [THEME_ATTRIBUTE],
  })

  return () => observer.disconnect()
}

const readTheme = (): Theme => {
  const value = document.documentElement.getAttribute(THEME_ATTRIBUTE)

  return isTheme(value) ? value : DEFAULT_THEME
}

export const ThemeToggle = () => {
  const theme = useSyncExternalStore(subscribe, readTheme, () => DEFAULT_THEME)

  const toggle = () => {
    const next = otherTheme(readTheme())

    document.documentElement.setAttribute(THEME_ATTRIBUTE, next)

    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // Storage disabled: the switch still applies to this page view.
    }
  }

  return (
    <button
      type="button"
      className="v3-iconbtn"
      aria-label={COPY.header.themeToggle[theme]}
      onClick={toggle}
    >
      <SunIcon size={20} className="v3-theme-icon--sun" />
      <MoonIcon size={20} className="v3-theme-icon--moon" />
    </button>
  )
}
