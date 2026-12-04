/**
 * The button, and the two text links of the V3 design (D-005).
 *
 * ──────────────────────────────────────────────────────────────────────────
 * VARIANTS (handoff 6.3)
 *
 *   primary    `--accent` fill and border, `--onaccent` text. The token
 *              flips with the theme, the component does not know.
 *   secondary  transparent, 1px `--input` outline, `--ink` text.
 *   accent     the final call to action: the mint written as a constant,
 *              because that section is dark in both themes.
 *   ghost      the accent text link (Geist 600 15/24, `--accent`).
 *   quiet      the underlined ink link ("Metodika" in the dashboard).
 *
 * SIZES: 44, 56 and 60px high, radius 10, Geist 600 at line height 1. The
 * height is fixed rather than a minimum because the artifact fixes it; the
 * label never wraps (`whitespace-nowrap`), so a fixed height cannot clip.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * STATES (handoff 6.14), and nothing that moves
 *
 *   hover     pointer devices only (Tailwind's `hover:` is already inside
 *             `@media (hover: hover)`): fills drop to 0.9 opacity, outlines
 *             take `--ink`, text links underline at a 4px offset.
 *   active    0.8 opacity.
 *   focus     the global `:focus-visible` outline in globals.css.
 *   disabled  0.5 opacity, `cursor: not-allowed`.
 *
 * No transition: the design specifies no motion (handoff section 2, item 10).
 *
 * ──────────────────────────────────────────────────────────────────────────
 * ELEMENTS
 *
 * `href` renders a `next/link`: a link that looks like a button is still a
 * link. `inertLink` renders a link with no destination at all, for the
 * design preview, where every destination is still undecided (handoff
 * section 2, item 5): it is focusable and announced as a link, and
 * activating it does nothing. Inventing an `href` would be inventing a page.
 */
import Link from 'next/link'
import type { ComponentProps, ReactNode } from 'react'

import { cn } from './cn'

export type ButtonVariant =
  'primary' | 'secondary' | 'accent' | 'ghost' | 'quiet'
export type ButtonSize = 'md' | 'lg' | 'xl'

/** Box buttons: everything but the two text links. */
const BOX = cn(
  'inline-flex items-center gap-2.5 rounded-button',
  'font-semibold leading-none whitespace-nowrap select-none',
)

const BOX_SIZES: Readonly<Record<ButtonSize, string>> = {
  /** 44px: header and mobile panel. Geist 600 15/15, padding 0 20. */
  md: 'h-11 px-5 text-[0.9375rem]',
  /** 56px: hero and section actions. Geist 600 17/17, padding 0 28. */
  lg: 'h-14 px-7 text-[1.0625rem]',
  /** 60px: the final call to action. Geist 600 18/18, padding 0 36. */
  xl: 'h-15 px-9 text-[1.125rem]',
}

/** Arrow icon size per button size (handoff section 7). */
const ARROW_SIZES: Readonly<Record<ButtonSize, number>> = {
  md: 18,
  lg: 20,
  xl: 22,
}

const VARIANTS: Readonly<Record<ButtonVariant, string>> = {
  primary: cn(
    'border border-accent bg-accent text-onaccent',
    'hover:opacity-90 active:opacity-80',
  ),
  secondary: cn(
    'border border-input bg-transparent text-ink',
    'hover:border-ink active:opacity-80',
  ),
  // No border: the artifact draws this one button without one.
  accent: cn(
    'bg-cta-accent text-cta-onaccent',
    'hover:opacity-90 active:opacity-80',
  ),
  ghost: cn(
    'inline-flex items-center gap-2 text-accent',
    'text-[0.9375rem] leading-6 font-semibold',
    'underline-offset-4 hover:underline active:opacity-80',
  ),
  quiet: cn(
    'text-ink text-[0.9375rem] leading-6 font-medium',
    'underline decoration-input underline-offset-4',
    'hover:decoration-ink active:opacity-80',
  ),
}

const DISABLED = cn(
  'disabled:cursor-not-allowed disabled:opacity-50',
  'aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
  'aria-busy:cursor-progress',
)

/** The artifact's arrow: `M5 12h14M13 6l6 6-6 6`, stroke 2.2. */
export const ArrowIcon = ({ size }: { size: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    className="block flex-none"
  >
    <path d="M5 12h14M13 6l6 6-6 6" />
  </svg>
)

type CommonProps = {
  variant?: ButtonVariant
  size?: ButtonSize
  /** The trailing arrow the design draws on its forward actions. */
  arrow?: boolean
  className?: string
  children: ReactNode
}

type AsButton = CommonProps &
  Omit<ComponentProps<'button'>, 'className' | 'children'> & {
    href?: undefined
    inertLink?: undefined
  }

type AsLink = CommonProps &
  Omit<ComponentProps<typeof Link>, 'className' | 'children' | 'href'> & {
    href: string
    inertLink?: undefined
  }

type AsInertLink = CommonProps & {
  href?: undefined
  /** A link whose destination does not exist yet. See the header. */
  inertLink: true
}

export type ButtonProps = AsButton | AsLink | AsInertLink

export const buttonClasses = (
  variant: ButtonVariant,
  size: ButtonSize,
  className?: string,
): string =>
  variant === 'ghost' || variant === 'quiet'
    ? cn(VARIANTS[variant], DISABLED, className)
    : cn(BOX, BOX_SIZES[size], VARIANTS[variant], DISABLED, className)

export const Button = (props: ButtonProps) => {
  const {
    variant = 'primary',
    size = 'md',
    arrow = false,
    className,
    children,
  } = props
  const classes = buttonClasses(variant, size, className)
  const content = (
    <>
      {children}
      {arrow ? (
        <ArrowIcon
          size={
            variant === 'ghost' || variant === 'quiet' ? 17 : ARROW_SIZES[size]
          }
        />
      ) : null}
    </>
  )

  if (props.inertLink) {
    return (
      // No href on purpose (see the header). `role="link"` and `tabIndex`
      // keep it in the keyboard order and announced as what it looks like.
      <a role="link" tabIndex={0} className={classes} data-variant={variant}>
        {content}
      </a>
    )
  }

  if (props.href !== undefined) {
    const {
      variant: _variant,
      size: _size,
      arrow: _arrow,
      className: _className,
      children: _children,
      inertLink: _inertLink,
      href,
      ...anchorProps
    } = props

    return (
      <Link
        href={href}
        className={classes}
        data-variant={variant}
        {...anchorProps}
      >
        {content}
      </Link>
    )
  }

  const {
    variant: _variant,
    size: _size,
    arrow: _arrow,
    className: _className,
    children: _children,
    inertLink: _inertLink,
    href: _href,
    ...buttonProps
  } = props

  return (
    // `type` defaults to "submit" inside a form, which fires the form when a
    // caller only wanted a plain button. Defaulted here so every caller does
    // not have to remember.
    <button
      type={buttonProps.type ?? 'button'}
      className={classes}
      data-variant={variant}
      {...buttonProps}
    >
      {content}
    </button>
  )
}
