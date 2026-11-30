/**
 * Small pieces the preview sections share: the logo mark, the inert link,
 * and the artifact's icons (handoff section 7). Server-safe, no state.
 */
import type { ReactNode } from 'react'

import { cn } from '@/components/ui/cn'

/**
 * A link whose destination does not exist yet (handoff section 2, item 5).
 *
 * No `href`, so activating it goes nowhere; `role="link"` and `tabIndex`
 * keep it focusable and announced as the link it looks like. Inventing an
 * `href` would be inventing a page.
 */
export const InertLink = ({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) => (
  <a role="link" tabIndex={0} className={className}>
    {children}
  </a>
)

/**
 * The logo tile: a 32-unit square, radius 8, in `--accent`, with the check
 * line in `--onaccent`. Decorative wherever it appears, because the
 * wordmark next to it is the name.
 */
export const LogoMark = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 32 32"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <rect className="v3-logo__tile" width="32" height="32" rx="8" />
    <path
      className="v3-logo__check"
      d="M6.5 21.5l6-6.5 4.5 4.2 8.5-9.7"
      fill="none"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

type IconProps = { size: number; strokeWidth?: number; className?: string }

const Icon = ({
  size,
  strokeWidth = 2,
  className,
  children,
}: IconProps & { children: ReactNode }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    className={cn('block flex-none', className)}
  >
    {children}
  </svg>
)

export const SunIcon = (props: IconProps) => (
  <Icon {...props}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </Icon>
)

export const MoonIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" />
  </Icon>
)

export const MenuIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M4 7h16M4 12h16M4 17h16" />
  </Icon>
)

/** The open state's icon: the one icon not drawn in the artifact (6.13). */
export const CloseIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Icon>
)

/** The ROI badge's solid triangle. */
export const TriangleUpIcon = (props: IconProps) => (
  <Icon {...props}>
    <path d="M12 5l7 12H5z" fill="currentColor" />
  </Icon>
)
