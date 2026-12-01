# Product specification

## Product in one paragraph

sazejchytre.cz sells access to 1 to 3 written sports analyses per day. Each
analysis states the event, market, selection, odds at publication, minimum
acceptable odds, recommended stake in units, a written rationale and its
sources. The service never takes, brokers or advertises bets, has no
bookmaker affiliate links and no gambling. Its differentiator is a public,
complete, unfiltered history of every published analysis, losses included,
readable without an account.

Operator: Adam Veverka, OSVČ, IČO 23302828 (must be confirmed against the
register before it goes into `src/lib/legal/operator.ts`, see SC-015).
Market: Czech Republic. Language: Czech.

## Users

| User             | Needs                                                                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Visitor          | Understand in 10 seconds what this is and why the record is believable; inspect the full history without signing up                           |
| Free account     | Same as visitor plus newsletter and account; no paid content                                                                                  |
| Subscriber       | Today's analyses in full, as early as possible, on a phone; manage or cancel the subscription and download invoices without contacting anyone |
| Admin (operator) | Publish analyses, settle results, see subscribers, refunds, invoices                                                                          |

## Visibility rules (implemented in `src/lib/tips/visibility.ts`)

- **Result is always public.** Settled outcome, odds and profit/loss of every
  published tip are visible to everyone, in every state.
- **LOCKED**: pending tip, viewer without entitlement. Event and kick-off are
  visible; selection, odds, stake and rationale are not.
- **DELAYED**: `PUBLIC_DELAY_HOURS = 24` after publication, the selection
  becomes public, the rationale does not.
- **FULL**: viewer with a matching entitlement sees selection, odds, minimum
  odds, stake, rationale, sources. **Not rendered anywhere yet (SC-008).**

## Subscription (D-006, decided 2026-12-01)

One subscription, one entitlement level, two monthly prices.

| Price           | Amount         | Access    |
| --------------- | -------------- | --------- |
| Standard        | 399 Kč a month | full paid |
| Founding member | 299 Kč a month | identical |

- Recurring monthly billing.
- Cancel at any time; access until the end of the paid period.
- A subscriber keeps the original price while the subscription stays
  uninterrupted.
- **Not in the MVP:** annual billing, trials, further tiers, coupons and gift
  subscriptions.
- **Stripe:** one product with two recurring monthly prices.
- **Founding members:** at most 100, and only a new customer's first
  subscription. A paid allocation is never released, while an abandoned
  unpaid checkout releases its reservation.
- **Zero-day grace period:** no unpaid access while payments are retried.
- **Obsolete:** the seeded plans Start, Pro and Insider and their yearly prices
  in `src/seed/billing.ts`. They are replaced in SC-014 and are never sold.

Only features the paid zone actually renders are part of the entitlement. The
unimplemented keys (push notifications, archive export, API access, early
access) are never granted or advertised.

## MVP scope

Launch is split in two phases because the paid path is not built (see
`docs/STATUS.md`).

**Phase A, public site (target: Monday 2026-11-30, conditional):**
homepage, public history, methodology, pricing as information without a buy
button, legal pages, contact, newsletter, admin for publishing analyses,
monitoring, backups, VPS deployment. Registration only if transactional email
(Resend domain) is verified end to end.

**Phase B, paid service** (Stripe approval owner-reported on 2026-12-01, original pending verification, D-006):
paid zone (SC-008), checkout, cancellation and payment-method UI (SC-014),
live verification of Stripe webhooks and Fakturoid invoicing (SC-010),
security and readiness review (SC-004, SC-012).

## Out of scope for the first release

PWA, mobile app, community chat, Discord, gamification, personalization,
other languages, decorative animation, any feature not required above.

## Content rules

- Never: invented statistics, testimonials, sample results shown as real,
  "guaranteed profit", "sure tips", countdown timers or false scarcity.
- Every published number is computed from the database. With no data, the
  page says so.
- Methodology page explains units, stake sizing, how odds are recorded, when
  a tip is settled and what void/push means.
- Responsible-gambling notice wording is pending legal review (README).
