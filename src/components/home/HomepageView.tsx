/**
 * The public homepage in the approved V3 design (D-005, SC-006).
 *
 * Section by section the same markup and classes as the approved preview
 * (`src/app/(preview)/nahled/homepage`), fed with real data and with real
 * links. Server-rendered; nothing in it is client code.
 *
 * It takes a `HomeState` and nothing else: either the figures built by
 * `buildHomeData`, or the fact that they could not be loaded. There is no
 * demonstration data on this path and no fallback to any
 * (`homepage.test.ts`, `isolation.test.ts`).
 */
import type { ReactNode } from 'react'

import {
  chartGeometry,
  DESKTOP_CHART,
  MOBILE_CHART,
  type ChartSize,
} from '@/app/(preview)/nahled/homepage/chart'
import { TriangleUpIcon } from '@/app/(preview)/nahled/homepage/parts'
import { Button } from '@/components/ui/Button'
import { Badge, Card } from '@/components/ui/Card'
import { cn } from '@/components/ui/cn'
import { ResultIcon, ResultIndicator } from '@/components/ui/ResultIndicator'
import { formatDate, formatDateIso } from '@/lib/format/czech'

import { HOME_COPY } from './home-copy'
import {
  SMALL_SAMPLE,
  type HomeData,
  type HomeFreeTip,
  type HomeResultRow,
  type HomeSummary,
} from './home-data'
import {
  countText,
  drawdownText,
  oddsText,
  percentText,
  profitText,
  stakedText,
  unitsText,
} from './home-format'

export type HomeState =
  { status: 'ready'; data: HomeData } | { status: 'unavailable' }

const COPY = HOME_COPY.base
const HISTORY = '/historie'
const METHODOLOGY = '/metodika'

/** Widths are data, so this is the one inline style on the page. */
const width = (part: number, whole: number): { width: string } => ({
  width: `${String((part / whole) * 100)}%`,
})

const timeText = (date: Date): string =>
  new Intl.DateTimeFormat('cs-CZ', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Prague',
  }).format(date)

const day = (date: Date): string => formatDate(date)

/** What a data section says when it has nothing to show (rules 52 and 77). */
const Notice = ({ state }: { state: HomeState }) => {
  const unavailable = state.status === 'unavailable'

  return (
    <div
      className="flex flex-col gap-2"
      data-home-state={unavailable ? 'unavailable' : 'empty'}
    >
      <p className="text-body font-semibold text-ink">
        {unavailable
          ? HOME_COPY.states.unavailableTitle
          : HOME_COPY.states.emptyTitle}
      </p>
      <p className="max-w-prose text-body text-muted">
        {unavailable
          ? HOME_COPY.states.unavailableBody
          : HOME_COPY.states.emptyBody}
      </p>
    </div>
  )
}

const orMissing = (value: string | null): ReactNode =>
  value ?? (
    <span className="text-body text-muted">
      {HOME_COPY.states.notComputable}
    </span>
  )

/* -------------------------------------------------------------------------- */
/* Hero                                                                       */
/* -------------------------------------------------------------------------- */

const Chart = ({
  series,
  size,
  label,
  className,
}: {
  series: readonly number[]
  size: ChartSize
  label: string
  className: string
}) => {
  const geometry = chartGeometry(series, size)

  return (
    <svg
      width={size.width}
      height={size.height}
      viewBox={`0 0 ${String(size.width)} ${String(size.height)}`}
      role="img"
      aria-label={label}
      className={cn('v3-chart', className)}
    >
      <path className="v3-chart__area" d={geometry.area} />
      <line
        className="v3-chart__zero"
        x1={size.pad}
        y1={geometry.zeroY}
        x2={size.width - size.pad}
        y2={geometry.zeroY}
        strokeWidth="1"
        strokeDasharray="3 5"
      />
      <path
        className="v3-chart__line"
        d={geometry.line}
        fill="none"
        strokeWidth="2.5"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle
        className="v3-chart__dot"
        cx={geometry.end.x}
        cy={geometry.end.y}
        r="5"
      />
      <circle
        className="v3-chart__dot"
        cx={geometry.end.x}
        cy={geometry.end.y}
        r="10"
        opacity="0.18"
      />
    </svg>
  )
}

const DashboardFigures = ({ summary }: { summary: HomeSummary }) => {
  const profit = unitsText(summary.profitHundredths)
  const drawdown = drawdownText(summary.drawdownHundredths)
  const since = day(summary.since)
  const chartLabel = COPY.dashboard.chartLabel(since, profit, drawdown)
  // Drawn in units: the geometry does not depend on the scale, and the
  // labels above are formatted from the integers.
  const series = summary.series.map((value) => value / 100)
  const gaining = summary.profitHundredths >= 0

  return (
    <>
      <div>
        <div className="v3-label">{COPY.dashboard.profitLabel(since)}</div>
        <div className="v3-dash__metric">
          <span
            className={cn(
              'v3-dash__figure',
              gaining ? 'v3-dash__figure--win' : 'v3-dash__figure--loss',
            )}
          >
            {profit}
          </span>
          {summary.roiBasisPoints === null ? null : (
            <Badge
              tone={summary.roiBasisPoints >= 0 ? 'win' : 'loss'}
              className="v3-roi"
            >
              {summary.roiBasisPoints >= 0 ? (
                <TriangleUpIcon size={12} />
              ) : null}
              {COPY.dashboard.roi(
                percentText(summary.roiBasisPoints, { plus: true }),
              )}
            </Badge>
          )}
        </div>
      </div>

      <Chart
        series={series}
        size={DESKTOP_CHART}
        label={chartLabel}
        className="v3-chart--desktop v3-desktop-only"
      />
      <Chart
        series={series}
        size={MOBILE_CHART}
        label={chartLabel}
        className="v3-chart--mobile v3-mobile-only"
      />

      <dl className="v3-dash__stats">
        <div>
          <dt className="v3-dash__stat-label">{COPY.dashboard.stats.tips}</dt>
          <dd className="v3-dash__stat-value">{countText(summary.settled)}</dd>
        </div>
        <div>
          <dt className="v3-dash__stat-label">
            {COPY.dashboard.stats.hitRate}
          </dt>
          <dd className="v3-dash__stat-value">
            {summary.hitRateBasisPoints === null
              ? '–'
              : percentText(summary.hitRateBasisPoints)}
          </dd>
        </div>
        <div>
          <dt className="v3-dash__stat-label">
            {COPY.dashboard.stats.drawdown}
          </dt>
          <dd className="v3-dash__stat-value v3-dash__stat-value--loss">
            {drawdown}
          </dd>
        </div>
      </dl>
    </>
  )
}

const Dashboard = ({
  state,
  summary,
}: {
  state: HomeState
  summary: HomeSummary | null
}) => (
  <Card tone="raised" radius="panel" elevation="glow" flush className="v3-dash">
    <div className="v3-dash__head">
      <h2 className="v3-dash__title">{COPY.dashboard.title}</h2>
      {summary?.updatedAt ? (
        <span className="v3-dash__asof">
          {COPY.dashboard.asOf(day(summary.updatedAt))}
        </span>
      ) : null}
    </div>

    {summary ? (
      <>
        <DashboardFigures summary={summary} />
        {summary.settled < SMALL_SAMPLE ? (
          <p className="m-0 text-body-sm text-muted">
            {HOME_COPY.smallSample(summary.settled)}
          </p>
        ) : null}
      </>
    ) : (
      <Notice state={state} />
    )}

    <div className="v3-dash__links">
      <Button href={HISTORY} variant="ghost" arrow>
        {COPY.dashboard.history}
      </Button>
      <Button href={METHODOLOGY} variant="quiet">
        {COPY.dashboard.methodology}
      </Button>
    </div>
  </Card>
)

const Pill = ({ summary }: { summary: HomeSummary }) => {
  const updated = summary.updatedAt

  if (!updated) return null

  return (
    <p className="v3-pill">
      <span className="v3-pill__dot" aria-hidden="true" />
      <span className="v3-mobile-only">
        {COPY.hero.updatedMobile(day(updated), timeText(updated))}
      </span>
      <span className="v3-desktop-only">
        {COPY.hero.updatedDesktop(day(updated), timeText(updated))}
      </span>
    </p>
  )
}

const Hero = ({
  state,
  summary,
}: {
  state: HomeState
  summary: HomeSummary | null
}) => (
  <section className="v3-hero">
    <div className="v3-hero__grid" aria-hidden="true" />
    <div className="v3-container v3-hero__inner">
      <div className="v3-hero__text">
        {summary ? <Pill summary={summary} /> : null}
        {state.status === 'ready' && !summary ? (
          <p className="v3-pill">
            <span className="v3-pill__dot" aria-hidden="true" />
            {HOME_COPY.hero.noRecord}
          </p>
        ) : null}
        <h1 className="v3-h1">
          {COPY.hero.title[0]}
          <br />
          {COPY.hero.title[1]}
          <br />
          <span className="v3-accent">{COPY.hero.title[2]}</span>
        </h1>
        <p className="v3-hero__lead">{COPY.hero.lead}</p>
        <div className="v3-hero__actions">
          <Button href={HISTORY} variant="primary" size="lg" arrow>
            {COPY.hero.primary}
          </Button>
          <Button href={METHODOLOGY} variant="secondary" size="lg">
            {COPY.hero.secondary}
          </Button>
        </div>
        <p className="v3-hero__disclaimer">{COPY.hero.disclaimer}</p>
      </div>
      <div className="v3-hero__aside">
        <Dashboard state={state} summary={summary} />
      </div>
    </div>
  </section>
)

/* -------------------------------------------------------------------------- */
/* Numbers from the public history                                            */
/* -------------------------------------------------------------------------- */

const SourceLink = ({ figure }: { figure: string }) => (
  <Button
    href={HISTORY}
    variant="ghost"
    arrow
    className="self-start"
    aria-label={`${COPY.numbers.source}: ${figure}`}
  >
    {COPY.numbers.source}
  </Button>
)

const Metric = ({
  label,
  value,
  win = false,
  note,
}: {
  label: string
  value: string | null
  win?: boolean
  note: string
}) => (
  <Card tone="accent" elevation="shadow" flush className="v3-metric">
    <div className="v3-label">{label}</div>
    <div
      className={cn(
        value !== null && 'v3-metric__figure',
        win && 'v3-metric__figure--win',
      )}
    >
      {orMissing(value)}
    </div>
    <div className="v3-metric__rule" aria-hidden="true" />
    <div className="v3-metric__note">{note}</div>
    <SourceLink figure={label} />
  </Card>
)

const Figures = ({ summary }: { summary: HomeSummary }) => {
  const { kpi, distribution, metrics } = COPY.numbers
  const since = day(summary.since)
  const legend = [
    { outcome: 'WON', text: distribution.wins(summary.won), tone: 'win' },
    { outcome: 'LOST', text: distribution.losses(summary.lost), tone: 'loss' },
    {
      outcome: 'VOID',
      text: distribution.voids(summary.returned),
      tone: 'void',
    },
  ] as const

  return (
    <>
      <div className="v3-metrics">
        <Metric
          label={metrics.hitRate}
          value={
            summary.hitRateBasisPoints === null
              ? null
              : percentText(summary.hitRateBasisPoints)
          }
          note={COPY.numbers.hitRateNote(summary.won, summary.decided, since)}
        />
        <Metric
          label={metrics.roi}
          value={
            summary.roiBasisPoints === null
              ? null
              : percentText(summary.roiBasisPoints, { plus: true })
          }
          win={summary.roiBasisPoints !== null && summary.roiBasisPoints >= 0}
          note={HOME_COPY.roiNote(
            unitsText(summary.profitHundredths),
            stakedText(summary.stakedUnits),
          )}
        />
        <Metric
          label={metrics.avgOdds}
          value={
            summary.averageOddsThousandths === null
              ? null
              : oddsText(summary.averageOddsThousandths)
          }
          note={HOME_COPY.averageOddsNote}
        />
      </div>

      <Card tone="accent" flush className="v3-dist">
        <div className="v3-dist__head">
          <div className="v3-label">{distribution.label}</div>
          <span className="v3-dist__note v3-desktop-only">
            {distribution.note}
          </span>
        </div>
        <div className="v3-dist__bar" aria-hidden="true">
          <div
            className="v3-dist__seg--win"
            style={width(summary.won, summary.settled)}
          />
          <div
            className="v3-dist__seg--loss"
            style={width(summary.lost, summary.settled)}
          />
          <div
            className="v3-dist__seg--void"
            style={width(summary.returned, summary.settled)}
          />
        </div>
        <ul className="v3-dist__legend">
          {legend.map((item) => (
            <li key={item.outcome} className="v3-dist__item">
              <span className={`v3-dist__icon v3-dist__icon--${item.tone}`}>
                <ResultIcon outcome={item.outcome} size={18} strokeWidth={2} />
              </span>
              {item.text}
            </li>
          ))}
        </ul>
      </Card>

      <dl className="v3-kpis">
        <div className="v3-kpi">
          <dt className="v3-kpi__label">{kpi.evaluated}</dt>
          <dd className="v3-kpi__value">{countText(summary.settled)}</dd>
          <dd className="v3-kpi__caption">
            {kpi.evaluatedNote(summary.won, summary.lost, summary.returned)}
          </dd>
        </div>
        <div className="v3-kpi">
          <dt className="v3-kpi__label">{kpi.profit}</dt>
          <dd
            className={cn(
              'v3-kpi__value',
              summary.profitHundredths >= 0
                ? 'v3-kpi__value--win'
                : 'v3-kpi__value--loss',
            )}
          >
            {unitsText(summary.profitHundredths)}
          </dd>
          <dd className="v3-kpi__caption">{kpi.profitNote(since)}</dd>
        </div>
        <div className="v3-kpi">
          <dt className="v3-kpi__label">
            <span className="v3-kpi__short">{kpi.drawdownMobile}</span>
            <span className="v3-kpi__long">{kpi.drawdownDesktop}</span>
          </dt>
          <dd className="v3-kpi__value v3-kpi__value--loss">
            {drawdownText(summary.drawdownHundredths)}
          </dd>
          <dd className="v3-kpi__caption">{kpi.drawdownNote}</dd>
        </div>
        {summary.longestLosingRun === null ? null : (
          <div className="v3-kpi">
            <dt className="v3-kpi__label">
              <span className="v3-kpi__short">{kpi.streakMobile}</span>
              <span className="v3-kpi__long">{kpi.streakDesktop}</span>
            </dt>
            <dd className="v3-kpi__value">
              {countText(summary.longestLosingRun)}
            </dd>
            <dd className="v3-kpi__caption">
              {kpi.streakNote(summary.longestLosingRun)}
            </dd>
          </div>
        )}
      </dl>
    </>
  )
}

const Numbers = ({
  state,
  summary,
}: {
  state: HomeState
  summary: HomeSummary | null
}) => (
  <section className="v3-band">
    <div className="v3-container v3-section">
      <div className="v3-numbers__head">
        <div>
          <p className="v3-eyebrow">{COPY.numbers.eyebrow}</p>
          <h2 className="v3-h2">
            {COPY.numbers.title[0]} <br className="v3-desktop-only" />
            {COPY.numbers.title[1]}
          </h2>
        </div>
        <p className="v3-numbers__lead">
          <span className="v3-mobile-only">{COPY.numbers.leadMobile}</span>
          <span className="v3-desktop-only">{COPY.numbers.leadDesktop}</span>
        </p>
      </div>
      {summary ? <Figures summary={summary} /> : <Notice state={state} />}
    </div>
  </section>
)

/* -------------------------------------------------------------------------- */
/* Latest results                                                             */
/* -------------------------------------------------------------------------- */

const matchText = (matches: readonly string[]): string =>
  matches[0] === undefined
    ? HOME_COPY.results.unknownMatch
    : HOME_COPY.results.multiple(matches[0], matches.length - 1)

const profitTone = (outcome: string, profitHundredths: number): string => {
  if (outcome === 'VOID') return 'v3-cell--muted'

  return profitHundredths < 0 ? 'v3-cell--loss' : 'v3-cell--win'
}

const ResultRow = ({ row }: { row: HomeResultRow }) => (
  <tr className="v3-row">
    <td className="v3-cell--date">
      {row.publishedAt ? (
        <time dateTime={formatDateIso(row.publishedAt)}>
          {day(row.publishedAt)}
        </time>
      ) : null}
    </td>
    <th scope="row" className="v3-cell--match">
      {matchText(row.matches)}
    </th>
    <td className="v3-cell--tip">
      {row.pick ? row.pick.label : HOME_COPY.results.delayed}
    </td>
    <td className="v3-cell--odds">
      {row.pick ? oddsText(row.pick.oddsThousandths) : '–'}
    </td>
    <td className="v3-cell--result">
      <ResultIndicator outcome={row.outcome} />
    </td>
    <td
      className={cn(
        'v3-cell--profit',
        profitTone(row.outcome, row.profitHundredths),
      )}
    >
      {profitText(row.profitHundredths)}
    </td>
  </tr>
)

const Results = ({
  state,
  rows,
}: {
  state: HomeState
  rows: readonly HomeResultRow[]
}) => {
  const { columns } = COPY.results

  return (
    <section className="v3-plain">
      <div className="v3-container v3-section v3-results">
        <div className="v3-results__head">
          <h2 className="v3-h2">{COPY.results.title}</h2>
          <Button
            href={HISTORY}
            variant="ghost"
            arrow
            className="v3-desktop-only"
          >
            {COPY.results.history}
          </Button>
        </div>

        {rows.length === 0 ? (
          <Notice state={state} />
        ) : (
          <>
            <Card tone="raised" flush className="v3-results__card">
              <table className="v3-table">
                <caption>{COPY.results.caption}</caption>
                <thead>
                  <tr className="v3-row v3-row--head">
                    <th scope="col">{columns.date}</th>
                    <th scope="col">{columns.match}</th>
                    <th scope="col">{columns.tip}</th>
                    <th scope="col" className="v3-cell--num">
                      {columns.odds}
                    </th>
                    <th scope="col" className="v3-cell--result-head">
                      {columns.result}
                    </th>
                    <th scope="col" className="v3-cell--num">
                      {columns.profit}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <ResultRow key={row.id} row={row} />
                  ))}
                </tbody>
              </table>
            </Card>
            <p className="v3-results__note v3-desktop-only">
              {COPY.results.note}
            </p>
          </>
        )}
        <Button
          href={HISTORY}
          variant="ghost"
          arrow
          className="v3-mobile-only self-start"
        >
          {COPY.results.history}
        </Button>
      </div>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/* Methodology                                                                */
/* -------------------------------------------------------------------------- */

const Methodology = () => (
  <section className="v3-band">
    <div className="v3-container v3-section v3-method">
      <div className="v3-method__head">
        <p className="v3-eyebrow">{COPY.methodology.eyebrow}</p>
        <h2 className="v3-h2">{COPY.methodology.title}</h2>
        <p className="v3-method__lead">{COPY.methodology.lead}</p>
        <div className="v3-method__button-wrap v3-desktop-only">
          <Button
            href={METHODOLOGY}
            variant="secondary"
            size="lg"
            className="v3-method__button"
          >
            {COPY.methodology.button}
          </Button>
        </div>
      </div>

      <ol className="v3-steps">
        {COPY.methodology.steps.map((step) => (
          <li key={step.number}>
            <Card tone="raised" flush className="v3-step">
              <div className="v3-step__number" aria-hidden="true">
                {step.number}
              </div>
              <div>
                <h3 className="v3-step__title">{step.title}</h3>
                <p className="v3-step__body">{step.body}</p>
              </div>
            </Card>
          </li>
        ))}
      </ol>

      <Button
        href={METHODOLOGY}
        variant="secondary"
        size="lg"
        className="v3-method__button v3-mobile-only"
      >
        {COPY.methodology.button}
      </Button>
    </div>
  </section>
)

/* -------------------------------------------------------------------------- */
/* The free tip                                                               */
/* -------------------------------------------------------------------------- */

const FreeTipCard = ({ tip }: { tip: HomeFreeTip }) => (
  <Card tone="raised" radius="panel" flush className="v3-free__card">
    <div className="v3-free__main">
      {tip.publishedAt ? (
        <div className="v3-label">
          {HOME_COPY.freeTip.published(
            `${day(tip.publishedAt)}, ${timeText(tip.publishedAt)}`,
          )}
        </div>
      ) : null}
      <h3 className="v3-free__match">{matchText(tip.matches)}</h3>
      <div className="v3-free__meta">
        <div className="v3-free__chips">
          {tip.picks.map((pick, index) => (
            <Badge
              key={`${String(index)}-${pick}`}
              tone="outline"
              className="v3-chip h-auto min-h-[30px] max-w-full whitespace-normal py-1.5"
            >
              {pick}
            </Badge>
          ))}
          <Badge tone="outline" className="v3-chip v3-chip--mono">
            {COPY.freeTip.odds(oddsText(tip.oddsThousandths))}
          </Badge>
        </div>
        <div className="v3-free__result">
          <ResultIndicator outcome={tip.outcome} />
          <span
            className={cn(
              'v3-free__profit',
              (tip.outcome === 'VOID' || tip.profitHundredths === null) &&
                'v3-free__profit--muted',
              tip.outcome === 'LOST' && 'v3-free__profit--loss',
            )}
          >
            {tip.profitHundredths === null
              ? HOME_COPY.freeTip.pending
              : COPY.freeTip.profit(profitText(tip.profitHundredths))}
          </span>
        </div>
      </div>
      <p className="v3-free__note">{COPY.freeTip.note}</p>
    </div>

    <div className="v3-free__side">
      <p className="v3-free__analysis">{HOME_COPY.freeTip.side}</p>
      <div>
        <Button href={`/tipy/${tip.slug}`} variant="ghost" arrow>
          {HOME_COPY.freeTip.link}
        </Button>
      </div>
    </div>
  </Card>
)

const FreeTip = ({ state }: { state: HomeState }) => {
  const tip = state.status === 'ready' ? state.data.freeTip : null

  return (
    <section className="v3-plain">
      <div className="v3-container v3-section v3-free">
        <h2 className="v3-h2">
          {tip?.fromYesterday
            ? COPY.freeTip.title
            : HOME_COPY.freeTip.latestTitle}
        </h2>
        {tip ? (
          <FreeTipCard tip={tip} />
        ) : (
          <p className="max-w-prose text-body text-muted">
            {state.status === 'unavailable'
              ? HOME_COPY.freeTip.unavailable
              : HOME_COPY.freeTip.none}
          </p>
        )}
      </div>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/* Why trust us, and the final call to action                                 */
/* -------------------------------------------------------------------------- */

const TRUST_LINKS = [HISTORY, METHODOLOGY, METHODOLOGY] as const

const Trust = () => (
  <section className="v3-band v3-band--top">
    <div className="v3-container v3-section v3-trust">
      <h2 className="v3-h2">{COPY.trust.title}</h2>
      <ol className="v3-trust__list">
        {COPY.trust.items.map((item, index) => (
          <li key={item.number} className="v3-trust__item">
            <div className="v3-trust__number" aria-hidden="true">
              {item.number}
            </div>
            <h3 className="v3-trust__title">{item.title}</h3>
            <p className="v3-trust__body">{item.body}</p>
            <Button
              href={TRUST_LINKS[index] ?? METHODOLOGY}
              variant="ghost"
              arrow
              className="self-start"
            >
              {item.link}
            </Button>
          </li>
        ))}
      </ol>
    </div>
  </section>
)

const FinalCta = ({ summary }: { summary: HomeSummary | null }) => (
  <section className="v3-final">
    <div className="v3-container v3-final__inner">
      <h2 className="v3-final__title">
        {COPY.finalCta.title[0]}
        <br />
        <span className="v3-final__accent">{COPY.finalCta.title[1]}</span>
      </h2>
      <p className="v3-final__lead">
        {summary
          ? COPY.finalCta.lead(day(summary.since))
          : HOME_COPY.finalCta.noRecord}
      </p>
      <Button
        href={HISTORY}
        variant="accent"
        size="xl"
        arrow
        className="v3-final__button"
      >
        {COPY.finalCta.button}
      </Button>
    </div>
  </section>
)

/** The page body. The header, `main` and the footer belong to the layout. */
export const HomepageView = ({ state }: { state: HomeState }) => {
  const summary = state.status === 'ready' ? state.data.summary : null
  const rows = state.status === 'ready' ? state.data.recent : []

  return (
    <div className="v3">
      <Hero state={state} summary={summary} />
      <Numbers state={state} summary={summary} />
      <Results state={state} rows={rows} />
      <Methodology />
      <FreeTip state={state} />
      <Trust />
      <FinalCta summary={summary} />
    </div>
  )
}
