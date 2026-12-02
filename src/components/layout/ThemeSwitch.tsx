'use client'

/**
 * The theme toggle of the public header (D-005). Same behaviour as the
 * approved preview: the icon follows the theme attribute through CSS, the
 * name says what the button does, and the choice is stored in the browser.
 */
import { useSyncExternalStore } from 'react'

import { MoonIcon, SunIcon } from '@/app/(preview)/nahled/homepage/parts'
import {
  DEFAULT_THEME,
  isTheme,
  otherTheme,
  THEME_ATTRIBUTE,
  THEME_STORAGE_KEY,
  type Theme,
} from '@/lib/design/theme'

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

/** `labels[theme]` names the action while that theme is on. */
export const ThemeSwitch = ({
  labels,
}: {
  labels: Readonly<Record<Theme, string>>
}) => {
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
      aria-label={labels[theme]}
      onClick={toggle}
    >
      <SunIcon size={20} className="v3-theme-icon--sun" />
      <MoonIcon size={20} className="v3-theme-icon--moon" />
    </button>
  )
}
