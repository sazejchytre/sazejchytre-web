'use client'

/**
 * Shows that the next page is loading.
 *
 * There is no shared `loading.tsx`: it kept the content of every first visit
 * hidden until scripts ran. Without it, a click on a link gave no sign of life
 * until the server answered (2 to 5 s on a slow network or database). This
 * line is that sign. It is not part of the first paint and takes no space.
 */
import { usePathname, useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'

import { startsNavigation } from './navigation-start'

/** A fast page never shows the line. */
const SHOW_AFTER_MS = 150

/** A navigation that was cancelled must not leave the line on for ever. */
const GIVE_UP_AFTER_MS = 30_000

export const NavigationProgress = ({ label }: { label: string }) => {
  const here = `${usePathname()}?${useSearchParams().toString()}`
  /** The address the visitor is leaving. Over as soon as it changes. */
  const [leaving, setLeaving] = useState<string | null>(null)
  const pending = leaving === here

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined

    const stop = () => {
      clearTimeout(timer)
      setLeaving(null)
    }

    const onClick = (event: MouseEvent) => {
      const link =
        event.target instanceof Element ? event.target.closest('a') : null

      if (
        !link ||
        !startsNavigation(
          {
            href: link.href,
            target: link.target,
            download: link.hasAttribute('download'),
            button: event.button,
            modified:
              event.ctrlKey || event.metaKey || event.shiftKey || event.altKey,
          },
          window.location.href,
        )
      ) {
        return
      }

      clearTimeout(timer)
      timer = setTimeout(() => {
        setLeaving(here)
        timer = setTimeout(stop, GIVE_UP_AFTER_MS)
      }, SHOW_AFTER_MS)
    }

    document.addEventListener('click', onClick)
    // A page restored by the Back button is not loading.
    window.addEventListener('pageshow', stop)

    return () => {
      clearTimeout(timer)
      document.removeEventListener('click', onClick)
      window.removeEventListener('pageshow', stop)
    }
  }, [here])

  return (
    <div role="status">
      {pending ? (
        <div
          data-nav-progress=""
          className="fixed inset-x-0 top-0 z-50 h-1 animate-pulse bg-brand motion-reduce:animate-none"
        >
          <span className="sr-only">{label}</span>
        </div>
      ) : null}
    </div>
  )
}
