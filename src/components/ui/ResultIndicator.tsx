/**
 * The win / loss / void / pending badge of the V3 design (D-005, handoff 6.7).
 *
 * ──────────────────────────────────────────────────────────────────────────
 * COLOUR IS NEVER THE ONLY SIGNAL
 *
 * Win and loss are a red-green pair, the common form of colour blindness.
 * So every badge carries three signals (DESIGN.md rule 3): the state colour
 * on its own tint, an icon whose SHAPE differs (check, cross, dash, clock),
 * and the word. The word is never optional.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * GEOMETRY, FROM THE ARTIFACT
 *
 * 28px high, padding 0 10 0 8, radius 6, gap 6, Geist 600 13/13, 16px icon
 * (stroke 2.2), text and icon in `currentColor`. Background `--winbg`,
 * `--lossbg`, `--voidbg` or `--pendbg`; text `--win`, `--loss`, `--void` or
 * `--pend`. Every pair reaches AA in both themes on every surface a badge
 * sits on (`contrast.test.ts`, BADGE_PAIRS).
 *
 * The artifact has one badge. `compact` and `filled` are kept so existing
 * callers compile; both now render that badge.
 */
import type { ReactNode } from 'react'

import { cn } from './cn'

/** Matches `tipResult` in `src/lib/tips/settlement.ts`. */
export type TipOutcome = 'WON' | 'LOST' | 'VOID' | 'PENDING'

/** The artifact's icon paths, drawn inside a 24-unit viewBox. */
const ICONS: Readonly<Record<TipOutcome, ReactNode>> = {
  WON: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12.5l2.7 2.7L16 9.5" />
    </>
  ),
  LOST: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9 9l6 6M15 9l-6 6" />
    </>
  ),
  VOID: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12h7" />
    </>
  ),
  PENDING: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
}

/** Label and colours per state. The labels are the artifact's. */
export const RESULT_PRESENTATION: Readonly<
  Record<TipOutcome, { label: string; classes: string }>
> = {
  WON: { label: 'Výhra', classes: 'bg-winbg text-win' },
  LOST: { label: 'Prohra', classes: 'bg-lossbg text-loss' },
  VOID: { label: 'Vráceno', classes: 'bg-voidbg text-void' },
  PENDING: { label: 'Čeká', classes: 'bg-pendbg text-pend' },
}

/**
 * The state icon alone, for the result legend (18px there, 16px in the
 * badge). Decorative: the word next to it is the accessible name.
 */
export const ResultIcon = ({
  outcome,
  size = 16,
  strokeWidth = 2.2,
}: {
  outcome: TipOutcome
  size?: number
  strokeWidth?: number
}) => (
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
    className="block flex-none"
  >
    {ICONS[outcome]}
  </svg>
)

export type ResultIndicatorProps = {
  outcome: TipOutcome
  /** Kept for existing callers; the design has one badge size. */
  compact?: boolean
  /** Kept for existing callers; the design has one badge style. */
  filled?: boolean
  className?: string
}

export const ResultIndicator = ({
  outcome,
  className,
}: ResultIndicatorProps) => {
  const presentation = RESULT_PRESENTATION[outcome]

  return (
    <span
      className={cn(
        'inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-badge pr-2.5 pl-2',
        'text-[0.8125rem] leading-none font-semibold',
        presentation.classes,
        className,
      )}
    >
      <ResultIcon outcome={outcome} />
      {presentation.label}
    </span>
  )
}

/**
 * The void rule, as a one-line note beside a void row.
 *
 * Void tips stay fully visible in the history but leave the ROI, and a reader
 * doing the arithmetic by hand will notice the stake column not summing to
 * the denominator. This is what answers that before they conclude the numbers
 * are wrong.
 */
export const VoidRoiNote = ({ className }: { className?: string }) => (
  <span className={cn('text-body-sm text-muted', className)}>
    Do ROI nevstupuje — sázka se vrátila.
  </span>
)
