/**
 * The V3 homepage (D-005), reproduced section by section from the approved
 * artifact. Server-rendered; the only client code is the header's theme
 * toggle and mobile panel.
 *
 * It takes a demonstration dataset and nothing else, and it always renders
 * the demonstration banner first (`banner.test.ts`): there is no way to
 * draw these figures without saying they are invented (handoff section 8).
 *
 * Every link is inert (`InertLink`, `Button inertLink`): the destinations
 * are not designed yet and are not invented here. The one real link is the
 * skip link, whose target is on this page.
 */
import { Badge, Card } from '@/components/ui/Card'
import { Button } from '@/components/ui/Button'
import {
  ResultIcon,
  ResultIndicator,
  type TipOutcome,
} from '@/components/ui/ResultIndicator'
import { cn } from '@/components/ui/cn'
import type { DemoDataset, DemoResultRow } from '@/lib/design/demo/types'

import {
  chartGeometry,
  DESKTOP_CHART,
  MOBILE_CHART,
  type ChartSize,
} from './chart'
import { COPY } from './copy'
import { odds, percent, share, signed, units } from './format'
import { InertLink, LogoMark, TriangleUpIcon } from './parts'
import { SiteHeader } from './SiteHeader'

/* -------------------------------------------------------------------------- */
/* 0  Demonstration banner                                                    */
/* -------------------------------------------------------------------------- */

export const DemoBanner = () => (
  // A labelled landmark, so the warning is not loose text outside every
  // region (axe `region`), and a screen reader can jump to it.
  <aside
    className="v3-banner"
    aria-label={COPY.banner.label}
    data-demo-banner=""
  >
    <span className="v3-mobile-only">{COPY.banner.mobile}</span>
    <span className="v3-desktop-only">{COPY.banner.desktop}</span>
  </aside>
)

/* -------------------------------------------------------------------------- */
/* 2  Hero and dashboard                                                      */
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
      viewBox={`0 0 ${size.width} ${size.height}`}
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

const Dashboard = ({ data }: { data: DemoDataset }) => {
  const { summary } = data
  const profit = units(summary.profitUnits)
  const drawdown = units(summary.maxDrawdownUnits)
  const chartLabel = COPY.dashboard.chartLabel(data.since, profit, drawdown)
  const gaining = summary.profitUnits >= 0

  return (
    <Card
      tone="raised"
      radius="panel"
      elevation="glow"
      flush
      className="v3-dash"
    >
      <div className="v3-dash__head">
        <span className="v3-dash__title">{COPY.dashboard.title}</span>
        <span className="v3-dash__asof">
          {COPY.dashboard.asOf(data.asOf.date)}
        </span>
      </div>

      <div>
        <div className="v3-label">{COPY.dashboard.profitLabel(data.since)}</div>
        <div className="v3-dash__metric">
          <span
            className={cn(
              'v3-dash__figure',
              gaining ? 'v3-dash__figure--win' : 'v3-dash__figure--loss',
            )}
          >
            {profit}
          </span>
          <Badge
            tone={summary.roiPercent >= 0 ? 'win' : 'loss'}
            className="v3-roi"
          >
            {summary.roiPercent >= 0 ? <TriangleUpIcon size={12} /> : null}
            {COPY.dashboard.roi(percent(summary.roiPercent, { sign: true }))}
          </Badge>
        </div>
      </div>

      <Chart
        series={data.cumulative}
        size={DESKTOP_CHART}
        label={chartLabel}
        className="v3-chart--desktop v3-desktop-only"
      />
      <Chart
        series={data.cumulative}
        size={MOBILE_CHART}
        label={chartLabel}
        className="v3-chart--mobile v3-mobile-only"
      />

      <dl className="v3-dash__stats">
        <div>
          <dt className="v3-dash__stat-label">{COPY.dashboard.stats.tips}</dt>
          <dd className="v3-dash__stat-value">{summary.tips}</dd>
        </div>
        <div>
          <dt className="v3-dash__stat-label">
            {COPY.dashboard.stats.hitRate}
          </dt>
          <dd className="v3-dash__stat-value">
            {percent(summary.hitRatePercent)}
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

      <div className="v3-dash__links">
        <Button inertLink variant="ghost" arrow>
          {COPY.dashboard.history}
        </Button>
        <Button inertLink variant="quiet">
          {COPY.dashboard.methodology}
        </Button>
      </div>
    </Card>
  )
}

const Hero = ({ data }: { data: DemoDataset }) => (
  <section className="v3-hero">
    <div className="v3-hero__grid" aria-hidden="true" />
    <div className="v3-container v3-hero__inner">
      <div className="v3-hero__text">
        <p className="v3-pill">
          <span className="v3-pill__dot" aria-hidden="true" />
          <span className="v3-mobile-only">
            {COPY.hero.updatedMobile(data.asOf.date, data.asOf.time)}
          </span>
          <span className="v3-desktop-only">
            {COPY.hero.updatedDesktop(data.asOf.date, data.asOf.time)}
          </span>
        </p>
        <h1 className="v3-h1">
          {COPY.hero.title[0]}
          <br />
          {COPY.hero.title[1]}
          <br />
          <span className="v3-accent">{COPY.hero.title[2]}</span>
        </h1>
        <p className="v3-hero__lead">{COPY.hero.lead}</p>
        <div className="v3-hero__actions">
          <Button inertLink variant="primary" size="lg" arrow>
            {COPY.hero.primary}
          </Button>
          <Button inertLink variant="secondary" size="lg">
            {COPY.hero.secondary}
          </Button>
        </div>
        <p className="v3-hero__disclaimer">{COPY.hero.disclaimer}</p>
      </div>
      <div className="v3-hero__aside">
        <Dashboard data={data} />
      </div>
    </div>
  </section>
)

/* -------------------------------------------------------------------------- */
/* 3  Numbers from the public history                                         */
/* -------------------------------------------------------------------------- */

const SourceLink = () => (
  <Button inertLink variant="ghost" arrow className="self-start">
    {COPY.numbers.source}
  </Button>
)

const Numbers = ({ data }: { data: DemoDataset }) => {
  const { summary } = data
  const { kpi, distribution } = COPY.numbers

  const legend: { outcome: TipOutcome; text: string; tone: string }[] = [
    { outcome: 'WON', text: distribution.wins(summary.wins), tone: 'win' },
    {
      outcome: 'LOST',
      text: distribution.losses(summary.losses),
      tone: 'loss',
    },
    { outcome: 'VOID', text: distribution.voids(summary.voids), tone: 'void' },
  ]

  return (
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

        <div className="v3-metrics">
          <Card tone="accent" elevation="shadow" flush className="v3-metric">
            <div className="v3-label">{COPY.numbers.metrics.hitRate}</div>
            <div className="v3-metric__figure">
              {percent(summary.hitRatePercent)}
            </div>
            <div className="v3-metric__rule" aria-hidden="true" />
            <div className="v3-metric__note">
              {COPY.numbers.hitRateNote(
                summary.wins,
                summary.decided,
                data.since,
              )}
            </div>
            <SourceLink />
          </Card>
          <Card tone="accent" elevation="shadow" flush className="v3-metric">
            <div className="v3-label">{COPY.numbers.metrics.roi}</div>
            <div
              className={cn(
                'v3-metric__figure',
                summary.roiPercent >= 0 && 'v3-metric__figure--win',
              )}
            >
              {percent(summary.roiPercent, { sign: true })}
            </div>
            <div className="v3-metric__rule" aria-hidden="true" />
            <div className="v3-metric__note">
              {COPY.numbers.roiNote(
                units(summary.profitUnits),
                units(summary.staked, { sign: false }),
              )}
            </div>
            <SourceLink />
          </Card>
          <Card tone="accent" elevation="shadow" flush className="v3-metric">
            <div className="v3-label">{COPY.numbers.metrics.avgOdds}</div>
            <div className="v3-metric__figure">{odds(summary.avgOdds)}</div>
            <div className="v3-metric__rule" aria-hidden="true" />
            <div className="v3-metric__note">{COPY.numbers.avgOddsNote}</div>
            <SourceLink />
          </Card>
        </div>

        <Card tone="accent" flush className="v3-dist">
          <div className="v3-dist__head">
            <div className="v3-label">{distribution.label}</div>
            <span className="v3-dist__note v3-desktop-only">
              {distribution.note}
            </span>
          </div>
          <div className="v3-dist__bar" aria-hidden="true">
            {/* Data-driven widths, the only inline style on the page. */}
            <div
              className="v3-dist__seg--win"
              style={{ width: share(summary.wins, summary.tips) }}
            />
            <div
              className="v3-dist__seg--loss"
              style={{ width: share(summary.losses, summary.tips) }}
            />
            <div
              className="v3-dist__seg--void"
              style={{ width: share(summary.voids, summary.tips) }}
            />
          </div>
          <ul className="v3-dist__legend">
            {legend.map((item) => (
              <li key={item.outcome} className="v3-dist__item">
                <span className={`v3-dist__icon v3-dist__icon--${item.tone}`}>
                  <ResultIcon
                    outcome={item.outcome}
                    size={18}
                    strokeWidth={2}
                  />
                </span>
                {item.text}
              </li>
            ))}
          </ul>
        </Card>

        <dl className="v3-kpis">
          <div className="v3-kpi">
            <dt className="v3-kpi__label">{kpi.evaluated}</dt>
            <dd className="v3-kpi__value">{summary.tips}</dd>
            <dd className="v3-kpi__caption">
              {kpi.evaluatedNote(summary.wins, summary.losses, summary.voids)}
            </dd>
          </div>
          <div className="v3-kpi">
            <dt className="v3-kpi__label">{kpi.profit}</dt>
            <dd
              className={cn(
                'v3-kpi__value',
                summary.profitUnits >= 0
                  ? 'v3-kpi__value--win'
                  : 'v3-kpi__value--loss',
              )}
            >
              {units(summary.profitUnits)}
            </dd>
            <dd className="v3-kpi__caption">{kpi.profitNote(data.since)}</dd>
          </div>
          <div className="v3-kpi">
            <dt className="v3-kpi__label">
              <span className="v3-kpi__short">{kpi.drawdownMobile}</span>
              <span className="v3-kpi__long">{kpi.drawdownDesktop}</span>
            </dt>
            <dd className="v3-kpi__value v3-kpi__value--loss">
              {units(summary.maxDrawdownUnits)}
            </dd>
            <dd className="v3-kpi__caption">{kpi.drawdownNote}</dd>
          </div>
          <div className="v3-kpi">
            <dt className="v3-kpi__label">
              <span className="v3-kpi__short">{kpi.streakMobile}</span>
              <span className="v3-kpi__long">{kpi.streakDesktop}</span>
            </dt>
            <dd className="v3-kpi__value">{summary.longestLosingStreak}</dd>
            <dd className="v3-kpi__caption">
              {kpi.streakNote(summary.longestLosingStreak)}
            </dd>
          </div>
        </dl>
      </div>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/* 4  Latest results                                                          */
/* -------------------------------------------------------------------------- */

const profitCell = (row: DemoResultRow): { text: string; tone: string } => {
  if (row.outcome === 'PENDING' || row.profit === null) {
    return { text: COPY.results.pending, tone: 'v3-cell--muted' }
  }

  if (row.outcome === 'VOID') {
    return { text: signed(row.profit, 2), tone: 'v3-cell--muted' }
  }

  return {
    text: signed(row.profit, 2),
    tone: row.profit < 0 ? 'v3-cell--loss' : 'v3-cell--win',
  }
}

const Results = ({ data }: { data: DemoDataset }) => {
  const { columns } = COPY.results

  return (
    <section className="v3-plain">
      <div className="v3-container v3-section v3-results">
        <div className="v3-results__head">
          <h2 className="v3-h2">{COPY.results.title}</h2>
          <Button inertLink variant="ghost" arrow className="v3-desktop-only">
            {COPY.results.history}
          </Button>
        </div>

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
              {data.recent.map((row) => {
                const profit = profitCell(row)

                return (
                  <tr key={`${row.date}-${row.match}`} className="v3-row">
                    <td className="v3-cell--date">{row.date}</td>
                    <th scope="row" className="v3-cell--match">
                      {row.match}
                    </th>
                    <td className="v3-cell--tip">{row.tip}</td>
                    <td className="v3-cell--odds">{odds(row.odds)}</td>
                    <td className="v3-cell--result">
                      <ResultIndicator outcome={row.outcome} />
                    </td>
                    <td className={cn('v3-cell--profit', profit.tone)}>
                      {profit.text}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Card>

        <p className="v3-results__note v3-desktop-only">{COPY.results.note}</p>
        <Button
          inertLink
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
/* 5  Methodology                                                             */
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
            inertLink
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
        inertLink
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
/* 6  Yesterday's free tip                                                    */
/* -------------------------------------------------------------------------- */

const FreeTip = ({ data }: { data: DemoDataset }) => {
  const tip = data.freeTip
  const profitTone =
    tip.outcome === 'VOID'
      ? 'v3-free__profit--muted'
      : tip.profit < 0
        ? 'v3-free__profit--loss'
        : ''

  return (
    <section className="v3-plain">
      <div className="v3-container v3-section v3-free">
        <h2 className="v3-h2">{COPY.freeTip.title}</h2>

        <Card tone="raised" radius="panel" flush className="v3-free__card">
          <div className="v3-free__main">
            <div className="v3-label">{tip.when}</div>
            <h3 className="v3-free__match">{tip.match}</h3>
            <div className="v3-free__meta">
              <div className="v3-free__chips">
                <Badge tone="outline" className="v3-chip">
                  {tip.tip}
                </Badge>
                <Badge tone="outline" className="v3-chip v3-chip--mono">
                  {COPY.freeTip.odds(odds(tip.odds))}
                </Badge>
              </div>
              <div className="v3-free__result">
                <ResultIndicator outcome={tip.outcome} />
                <span className={cn('v3-free__profit', profitTone)}>
                  {COPY.freeTip.profit(signed(tip.profit, 2))}
                </span>
              </div>
            </div>
            <p className="v3-free__note">{COPY.freeTip.note}</p>
          </div>

          <div className="v3-free__side">
            <p className="v3-free__analysis">{tip.analysis}</p>
            <div>
              <Button inertLink variant="ghost" arrow>
                {COPY.freeTip.analysis}
              </Button>
            </div>
          </div>
        </Card>
      </div>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/* 7  Why trust us                                                            */
/* -------------------------------------------------------------------------- */

const Trust = () => (
  <section className="v3-band v3-band--top">
    <div className="v3-container v3-section v3-trust">
      <h2 className="v3-h2">{COPY.trust.title}</h2>
      <ol className="v3-trust__list">
        {COPY.trust.items.map((item) => (
          <li key={item.number} className="v3-trust__item">
            <div className="v3-trust__number" aria-hidden="true">
              {item.number}
            </div>
            <h3 className="v3-trust__title">{item.title}</h3>
            <p className="v3-trust__body">{item.body}</p>
            <Button inertLink variant="ghost" arrow className="self-start">
              {item.link}
            </Button>
          </li>
        ))}
      </ol>
    </div>
  </section>
)

/* -------------------------------------------------------------------------- */
/* 8  Final call to action                                                    */
/* -------------------------------------------------------------------------- */

const FinalCta = ({ data }: { data: DemoDataset }) => (
  <section className="v3-final">
    <div className="v3-container v3-final__inner">
      <h2 className="v3-final__title">
        {COPY.finalCta.title[0]}
        <br />
        <span className="v3-final__accent">{COPY.finalCta.title[1]}</span>
      </h2>
      <p className="v3-final__lead">{COPY.finalCta.lead(data.since)}</p>
      <Button
        inertLink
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

/* -------------------------------------------------------------------------- */
/* 9  Footer                                                                  */
/* -------------------------------------------------------------------------- */

const Footer = () => (
  <footer className="v3-footer">
    <div className="v3-container v3-footer__inner">
      <div className="v3-footer__top">
        <div className="v3-footer__about">
          <div className="v3-footer__brand">
            <LogoMark className="v3-footer__mark" />
            <span className="v3-wordmark">{COPY.brand}</span>
          </div>
          <p className="v3-footer__disclaimer">{COPY.footer.disclaimer}</p>
        </div>
        <nav aria-label={COPY.footer.navLabel} className="v3-footer__nav">
          {COPY.footer.nav.map((label) => (
            <InertLink key={label} className="v3-footer__link">
              {label}
            </InertLink>
          ))}
        </nav>
      </div>
      <div className="v3-footer__bottom">
        {/* The artifact's visible placeholder, never operator data (SC-015). */}
        <span data-unresolved="operator">
          {COPY.footer.operatorPlaceholder}
        </span>
        <span>{COPY.footer.copyright}</span>
      </div>
    </div>
  </footer>
)

/* -------------------------------------------------------------------------- */
/* The page                                                                   */
/* -------------------------------------------------------------------------- */

export const MAIN_ID = 'obsah'

export const HomepageV3 = ({ data }: { data: DemoDataset }) => (
  <div className="v3">
    <a href={`#${MAIN_ID}`} className="sr-only-focusable">
      {COPY.skipLink}
    </a>
    <DemoBanner />
    <SiteHeader />
    <main id={MAIN_ID}>
      <Hero data={data} />
      <Numbers data={data} />
      <Results data={data} />
      <Methodology />
      <FreeTip data={data} />
      <Trust />
      <FinalCta data={data} />
    </main>
    <Footer />
  </div>
)
