/**
 * The informational price list: one planned subscription, nothing to buy.
 *
 * It reads no plan from the database, so an obsolete plan (Start, Pro,
 * Insider) cannot appear here whatever the database holds.
 */
import { Button } from '../ui/Button'
import { Badge, Card, Section } from '../ui/Card'
import { PRICING_COPY } from './pricing-copy'

const Price = ({
  label,
  price,
  note,
}: {
  label: string
  price: string
  note?: string
}) => (
  <div className="flex min-w-0 flex-col gap-1">
    <dt className="text-body text-ink-muted">{label}</dt>
    <dd className="flex flex-col gap-1">
      <span>
        <span className="text-display-lg whitespace-nowrap text-ink">
          {price}
        </span>{' '}
        <span className="whitespace-nowrap text-body text-ink-muted">
          {PRICING_COPY.perMonth}
        </span>
      </span>
      {note ? (
        <span className="text-body-sm text-ink-muted">{note}</span>
      ) : null}
    </dd>
  </div>
)

export const PricingInfo = ({
  heading,
  vatNote,
}: {
  heading: string
  vatNote: string
}) => (
  <>
    <header className="flex flex-col items-start gap-4">
      <Badge>{PRICING_COPY.status}</Badge>
      <h1 className="text-display-lg text-ink">{heading}</h1>
      <p className="max-w-prose text-body text-ink-muted">
        {PRICING_COPY.lead}
      </p>
    </header>

    <Section
      title={PRICING_COPY.productHeading}
      as="h2"
      lead={PRICING_COPY.productBody}
    >
      <Card className="flex flex-col gap-6">
        <dl className="grid gap-6 sm:grid-cols-2">
          <Price {...PRICING_COPY.standard} />
          <Price {...PRICING_COPY.founding} />
        </dl>
        <p className="text-body-sm text-ink-muted">{vatNote}</p>
      </Card>
    </Section>

    <Section title={PRICING_COPY.termsHeading} as="h2">
      <ul className="flex max-w-prose list-disc flex-col gap-2 ps-5 text-body text-ink">
        {PRICING_COPY.terms.map((term) => (
          <li key={term}>{term}</li>
        ))}
      </ul>
      <div>
        <Button href="/historie" variant="secondary">
          {PRICING_COPY.historyCta}
        </Button>
      </div>
    </Section>
  </>
)
