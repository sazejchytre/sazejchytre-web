/**
 * Card, badge, section heading and headline figure, in V3 values (D-005).
 *
 * Small components whose only job is to stop the same utility strings being
 * retyped on twelve pages, which is how a design system drifts.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * A CARD (handoff 6.5 to 6.9)
 *
 * A 1px `--border` hairline, radius 16 (`card`) or 20 (`panel`, the hero
 * dashboard and the free-tip card), 12 for the mobile KPI tiles (`tile`).
 * Three surfaces: `--surface` (`raised`, the default), `--raised`
 * (`accent`, the metric cards) and `--bg` (`page`).
 *
 * Shadows are the artifact's and nothing else (DESIGN.md rule 43): `shadow`
 * is `var(--shadow)`, a resting shadow in the light theme and `none` in the
 * dark one; `glow` is `var(--glow)`, the hero dashboard's accent glow in the
 * dark theme and `none` in the light one.
 */
import type { ComponentProps, ReactNode } from 'react'

import { cn } from './cn'
import { figureEm } from './figure-fit'

/* -------------------------------------------------------------------------- */
/* Card                                                                       */
/* -------------------------------------------------------------------------- */

export type CardProps = Omit<ComponentProps<'div'>, 'className'> & {
  /** `raised`: `--surface`. `accent`: `--raised`. `page`: `--bg`. */
  tone?: 'raised' | 'accent' | 'page'
  /** 16px by default; 20px for the two feature panels; 12px for tiles. */
  radius?: 'card' | 'panel' | 'tile'
  /** `none` by default. See the header. */
  elevation?: 'none' | 'shadow' | 'glow'
  /** Removes the padding, for a card whose child owns its own edges (a table). */
  flush?: boolean
  className?: string
  children: ReactNode
}

const TONES = {
  raised: 'bg-surface',
  accent: 'bg-raised',
  page: 'bg-bg',
} as const

const RADII = {
  card: 'rounded-card',
  panel: 'rounded-panel',
  tile: 'rounded-tile',
} as const

const ELEVATIONS = {
  none: '',
  shadow: 'shadow-card',
  glow: 'shadow-glow',
} as const

export const Card = ({
  tone = 'raised',
  radius = 'card',
  elevation = 'none',
  flush = false,
  className,
  children,
  ...rest
}: CardProps) => (
  <div
    className={cn(
      // `overflow-hidden` so a flush child (a table) cannot square the corners.
      'overflow-hidden border border-border',
      TONES[tone],
      RADII[radius],
      ELEVATIONS[elevation],
      // 24px on a phone, 32px from 640px: the artifact's card padding.
      !flush && 'p-6 sm:p-8',
      className,
    )}
    {...rest}
  >
    {children}
  </div>
)

/* -------------------------------------------------------------------------- */
/* Badge                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * `outline` is the artifact's chip (1px `--input`, radius 6, Geist 600
 * 14/14, 30px high including the border). The result tones are the tinted
 * badge colours; for a full result badge with its icon use
 * `ResultIndicator`.
 */
export type BadgeTone =
  'neutral' | 'outline' | 'brand' | 'accent' | 'win' | 'loss' | 'void'

const BADGE_TONES: Readonly<Record<BadgeTone, string>> = {
  neutral: 'border-border bg-bg text-muted',
  outline: 'border-input text-ink',
  brand: 'border-accent bg-accent text-onaccent',
  // Pending: the ochre on its tint, as in the result badge.
  accent: 'border-transparent bg-pendbg text-pend',
  win: 'border-transparent bg-winbg text-win',
  loss: 'border-transparent bg-lossbg text-loss',
  void: 'border-transparent bg-voidbg text-void',
}

export type BadgeProps = {
  tone?: BadgeTone
  className?: string
  children: ReactNode
}

export const Badge = ({
  tone = 'neutral',
  className,
  children,
}: BadgeProps) => (
  <span
    className={cn(
      'inline-flex h-7.5 items-center gap-1.5 rounded-badge border px-3',
      'text-sm leading-none font-semibold whitespace-nowrap',
      BADGE_TONES[tone],
      className,
    )}
  >
    {children}
  </span>
)

/* -------------------------------------------------------------------------- */
/* Section                                                                    */
/* -------------------------------------------------------------------------- */

export type SectionProps = {
  /** The heading. Rendered as h2 by default; pages own their single h1. */
  title: string
  as?: 'h1' | 'h2' | 'h3'
  /** One sentence under the heading. */
  lead?: ReactNode
  /** Rendered at the end of the heading row, for a "see all" link. */
  action?: ReactNode
  id?: string
  className?: string
  children: ReactNode
}

const HEADING_STYLES = {
  h1: 'text-display-xl font-display',
  h2: 'text-display-lg font-display',
  h3: 'text-heading',
} as const

export const Section = ({
  title,
  as: Heading = 'h2',
  lead,
  action,
  id,
  className,
  children,
}: SectionProps) => (
  <section id={id} className={cn('flex flex-col gap-6', className)}>
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
      <div className="flex flex-col gap-2">
        <Heading className={cn(HEADING_STYLES[Heading], 'text-ink')}>
          {title}
        </Heading>
        {lead ? (
          <p className="max-w-prose text-body text-muted">{lead}</p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>

    {children}
  </section>
)

/* -------------------------------------------------------------------------- */
/* Figure                                                                     */
/* -------------------------------------------------------------------------- */

export type FigureProps = {
  label: string
  /** Pre-formatted. Formatting lives in `src/lib/format`, not here. */
  value: string
  /** A result tone, when the figure carries one (profit, ROI). */
  tone?: 'default' | 'win' | 'loss' | 'void'
  /** Smaller print under the value: a sample size, a unit. */
  foot?: ReactNode
  /** The rows the figure is computed from (DESIGN.md rule 49). */
  href?: string
  /** Read after the value by assistive tech when `href` is set. */
  hrefHint?: string
  className?: string
}

const FIGURE_TONES = {
  default: 'text-ink',
  win: 'text-win',
  loss: 'text-loss',
  void: 'text-void',
} as const

/**
 * One column below 30rem, where half the width is too little for a signed
 * amount. The list sets the size; see `figure-fit.ts`.
 */
export const Figure = ({
  label,
  value,
  tone = 'default',
  foot,
  href,
  hrefHint,
  className,
}: FigureProps) => (
  <div
    data-figure-em={figureEm(value)}
    className={cn(
      '@container col-span-full flex flex-col gap-1 min-[30rem]:col-span-1',
      className,
    )}
  >
    <dt className="font-mono text-label text-muted">{label}</dt>
    <dd className="flex flex-col gap-1">
      {href ? (
        // A plain anchor, not next/link: Card.tsx is also in the client graph of
        // the error boundaries, and importing next/link here would add to
        // their JavaScript (D-024). The page is server-rendered either way.
        <a
          href={href}
          className={cn(
            'font-display text-figure underline decoration-1 underline-offset-8',
            FIGURE_TONES[tone],
          )}
        >
          {value}
          {hrefHint ? <span className="sr-only">, {hrefHint}</span> : null}
        </a>
      ) : (
        <span className={cn('font-display text-figure', FIGURE_TONES[tone])}>
          {value}
        </span>
      )}
      {foot ? <span className="text-body-sm text-muted">{foot}</span> : null}
    </dd>
  </div>
)
