# Decisions

Format: ID, date, status (Accepted / Proposed / Needs owner), decision,
reason. Agents add Proposed entries; only the product owner moves an entry to
Accepted when it is in the approval list of `docs/WORKFLOW.md`.

## D-001 · 2026-11-27 · Accepted (brief)

Incremental rebuild of the existing app, no rewrite. Keep backend,
migrations, auth, billing/invoicing architecture, security mechanisms and
tests; redesign the frontend.
Reason: the audit confirmed a working, well-tested backend (894 unit tests,
121 DB tests passing).

## D-002 · 2026-11-27 · Accepted (brief)

Modular monolith on the existing stack. No new infrastructure layers, no
stack changes for novelty.

## D-003 · 2026-11-27 · Accepted (brief)

Hosting moves from Vercel to a Váš Hosting VPS. Docker image built in CI,
Compose on the server, existing VPS Centrum reverse proxy and TLS. Coolify
not used (conflicts with VPS Centrum and the existing workload on the server).

## D-004 · 2026-11-27 · Accepted (owner)

**Production runs on the existing VPS, conditional on verifying its
capacity.** The server is small and already carries another workload, so the
capacity check is part of the decision, not an afterthought: SC-009 has to
measure real memory headroom under load and record it before production
traffic is pointed at it. Images are built in CI and pulled, never built on
the server. If the measurement shows the application cannot run there with
room to spare, that comes back to the owner as a new decision with numbers,
not as an assumption.

## D-005 · 2026-11-30 · Accepted (owner)

**The published V3 homepage artifact is the binding visual direction.** The
owner approved the artifact as published (design canvas
`f6342d4b-b62c-490e-98cb-b9140225a125`, version `1796020509-155e`) and
rejected the overnight frontend prototype as a visual reference. The artifact
is reproduced, not reinterpreted: no new visual elements and no restyling of
existing ones. The detailed specification (reference screenshots, measured
geometry, demonstration data and the verification tool) is held privately by
the owner; it is not published in this repository. What this file and
`docs/DESIGN.md` carry is the decision and the token set the implementation
needs.

The owner approved these parameters with it:

1. **Responsive layout.** Desktop from 1280 px, tablet 768 to 1279 px with
   adaptive layouts derived from the original components, mobile below
   768 px. Maximum content width 1240 px. The appearance at the two reference
   widths of the artifact, 1440 and 390 px, is preserved exactly. Intermediate
   widths are tested and must not scroll horizontally.
2. **Mobile navigation.** A simple expandable navigation directly below the
   header, built from the existing tokens, with keyboard access,
   `aria-expanded`, Escape handling and focus management. No decorative
   animation.
3. **Interactive states.** A visible, contrast-compliant 2 px `:focus-visible`
   outline, subtle hover states from the existing tokens, accessible disabled
   states. No new visual language.
4. **Themes.** Dark by default, a fully supported light theme, a manual toggle
   with a persisted preference, and no wrong-theme flash on first render.
5. **Typography.** The supplied fonts are self-hosted with their licences
   kept. Original typography and geometry are preserved.
6. **Demonstration data.** Only in an isolated preview that production does
   not serve, always with the demonstration banner. No demonstration data in
   production bundles, pages, statistics, feeds, history or exports, proven by
   regression tests. Production empty states stay truthful.
7. **Legal footer.** Operator details are supplied and verified separately
   under SC-015. Invented or placeholder legal information is never published.
8. **Visual acceptance.** Same-renderer equivalence, as D-024 states it. All
   four states are compared with the supplied verification tool, its
   thresholds unchanged, against the approved artifact rendered by the same
   browser in the same environment, with screenshots and a written comparison
   in the PR. The original reference screenshots are kept unchanged. They are
   not reproducible on every available renderer, and a pass against them is
   not claimed. No claim of pixel-perfect fidelity at widths the artifact does
   not contain.

Approving the artifact supersedes the taste rules in `docs/DESIGN.md` that
contradict it: rule 23 (two font families; the artifact needs three), 40
(eyebrow labels), 43 (shadows), 44 (6 px radius), 45 (gradients and glow) and
60 (two-line mobile history rows). Those rules are amended in `docs/DESIGN.md`
and the reasons they were written are kept there. No accessibility or Core Web
Vitals rule is superseded: rule 10 in particular still applies, so the results
table keeps real table semantics while looking exactly as the artifact draws
it.

Still open after this approval, and not to be invented by an agent: the
contents of the mobile navigation panel, the destinations of every link, and
the tablet band's exact arrangement, which is derived rather than designed and
is reviewed from screenshots at 768, 1024 and 1279 px.

## D-006 · 2026-12-01 · Accepted (owner)

**One subscription, two monthly prices.** Confirmed by the client and the
owner on 2026-12-01. It replaces the entry of 2026-11-27 and the seeded Start,
Pro and Insider plans with their yearly prices, which are obsolete.

1. **Product.**
   - One subscription product with one entitlement level.
   - **Standard price: 399 CZK a month. Founding-member price: 299 CZK a
     month**, for at most **100 founding members**. Both give identical
     access.
   - Monthly recurring billing.
   - Cancellation at any time, with access until the paid billing period ends.
   - **An existing subscriber keeps the original price while the subscription
     stays uninterrupted.**
2. **Not in the MVP:** annual subscriptions, free trials, further tiers,
   coupons and gift subscriptions.
3. **Stripe.** One product with two recurring monthly prices in CZK. A price
   object is never edited. A later change of the standard price is a new price,
   and existing subscriptions keep theirs.
4. **Entitlement.** The single level unlocks exactly what the paid zone (SC-008)
   renders. A feature key without an implementation is never granted or
   advertised. That was the reason for the original D-006, and it still holds.
5. **Binding requirements for the billing implementation:**
   - **Price selection on the server.** The customer asks to subscribe. The
     server decides which price applies from the eligibility rules and creates
     the checkout itself. A price id, an amount or a product id sent by the
     client is never used. The allowed price ids come from server-side
     configuration only.
   - **Eligibility.** Only a new customer buying a first subscription
     qualifies: a customer account that has never had a subscription of any
     kind, in any state. The server checks this before reserving.
   - **The limit of 100 cannot be exceeded,** concurrent checkouts included:
     - a place is reserved atomically, under a database constraint or lock,
       before a checkout session is created;
     - **an allocation that was paid for is consumed permanently.** It is
       never released, not after a cancellation, not after a failed payment
       and not after the subscription ends;
     - **an abandoned or expired unpaid reservation is released safely.** The
       reservation outlives its checkout session, and it is released only once
       the provider has reported the session as expired or failed, or once its
       own expiry has passed beyond the session's. A release is idempotent;
     - provider events are checked against the allocation. A founding-price
       payment without a valid reservation, or one arriving after its release,
       is reported to the owner and never counted silently beyond the limit.
   - **The agreed price is retained.**
     - A subscription keeps its price for its whole life and is never migrated.
     - Subscription management, the provider's customer portal included, cannot
       switch between the two prices.
     - A new subscription after the old one has ended is not a first
       subscription, so it is at the standard price.
   - **Cancellation.** It takes effect at the end of the period and can be
     revoked until then. Access lasts to the end of the period. An immediate
     termination, by refund or by the operator, has its own documented effect
     on access and invoicing.
   - **Failed payments, retries and recovery. Zero-day grace period.** Access
     ends exactly when the paid period ends. Each state has documented
     behaviour:
     - while a payment is past due, the provider may keep retrying, and **no
       unpaid access is granted**;
     - a payment recovered within the retries restores access from that
       moment, the subscription stays uninterrupted and its price is retained;
     - once the retries are exhausted the subscription ends, the retained price
       lapses, and the founding allocation stays consumed.
   - **Entitlement and invoicing follow the actual paid subscription.**
     - Access is derived from our own database, from confirmed payment events.
     - Each paid period produces exactly one accounting document with the amount
       actually paid, 299 or 399 CZK, under the operator's VAT status.
     - Replays and recovery never duplicate a document (SC-025, SC-027).
   - **Recovery.** After a restore, the consumed allocations and the open
     reservations are reconciled against the provider (SC-027 stage 3). New
     founding-member checkouts stay closed until that is done.
   - **Presentation.** The founding offer is stated factually. No countdown and
     no "places left" urgency (DESIGN rule 74). The price shown is the price
     charged.
6. **Stripe approval: owner-reported.** The owner reports that Stripe support
   has approved the business model (2026-12-01). It is recorded as an
   owner-reported approval. Before live payments, the original written
   confirmation and any conditions it carries must be verified and kept in
   private documentation. Test-mode work does not wait for that.
7. **Decided by the owner on 2026-12-01:**
   - the limit of 100 founding members;
   - eligibility for first subscriptions only;
   - permanently consumed allocations and safely released unpaid reservations;
   - the zero-day grace period.
8. **Ownership, without a cycle:**
   - **SC-025** owns the reservation and allocation schema and the billing
     backend contract: eligibility, price selection, reservation, checkout
     creation with the server-chosen price, and consumption and release from
     provider events. It is verified with database tests and the fake provider
     adapter.
   - **SC-014** owns the checkout and account UI, and uses that contract only.
   - **SC-010** verifies both end to end in the provider's test mode.

   The order is SC-025, then SC-014, then SC-010. SC-025 no longer waits for
   SC-010.

9. **Still open, for legal review:** the presentation of the founding price
   and the withdrawal-right consent for digital content.

## D-007 · 2026-11-27 · Proposed

Monitoring with free tiers first (external uptime check on `/healthz`,
container logs with rotation). Paid error tracking only if needed.

## D-008 · 2026-11-27 · Accepted (owner, confirmed by D-012)

Launch in two phases: Phase A public site without payments on 2026-11-30 if
its checklist passes, and with the real track record (D-012); Phase B paid
service after Stripe written approval and SC-008/SC-010/SC-014 are done. (Stripe approval: owner-reported on 2026-12-01, verification pending, D-006 point 6.) Reason: checkout, paid zone and cancellation
UI do not exist; Stripe's restricted list names sports forecasting with a
prize, so acceptance must be confirmed in writing rather than assumed.

## D-009 · 2026-11-27 · Proposed

Git workflow: `main` frozen, `rebuild/v2` integration branch, one branch and
PR per issue, Codex reviews, owner merges. Replaces the earlier
"commit straight to main" practice for this repository.

## D-010 · 2026-11-27 · Accepted (owner)

GitHub Issues are the primary source of task state. `docs/STATUS.md`,
`docs/TASKS.md` and `docs/DECISIONS.md` are maintained by Cowork only, to
avoid merge conflicts between parallel agent branches.

## D-011 · 2026-11-27 · Accepted (owner)

Details of unfixed security vulnerabilities are kept out of the public
repository and its issues; they are tracked privately by the product owner.
Removing text after publication is not treated as removing it from history.

## D-012 · 2026-11-27 · Accepted (owner)

**Target: public launch on Monday 2026-11-30, including the real track
record.** The date is a target, not permission to bypass a blocker. If the
A1 conditions in `docs/TASKS.md` are not met by then, **the site stays
private** and the launch moves; it does not go public with an open blocker.

Consequences for the plan: SC-023 and SC-024 move into the A1 critical path,
because publishing the record requires them. SC-017 therefore also has to
provide a mode that keeps the whole site private, so the fallback is an
enforced state and not an intention.

## D-013 · 2026-11-27 · Accepted (owner)

**Both routes to a second factor for the administration area stay on the
table, and SC-019 produces the comparison.** Application-side and identity
gateway are each acceptable to evaluate; the owner picks the technology once
the comparison exists, which is recorded as D-015. SC-026 implements the
chosen route and carries its own acceptance criteria.

## D-014 · 2026-11-27 · Proposed

Sprint 2 assigns database and invariant work (SC-022, SC-023, SC-025) to
Codex and application, routing and interface work to Claude Code, with the
other agent reviewing. This inverts the default reviewer role for those three
packages, because the reviewer that produced the findings already holds the
context, and it keeps two tracks running without shared files.

## D-015 · 2026-11-28 · Accepted (owner)

**The administrator second factor is application-native, with an
authenticator-app code (TOTP).** This is the route named under D-013. SC-026
implements it. The owner approved these requirements:

- TOTP is mandatory for every administrator.
- A vetted, maintained cryptographic library implements it. No hand-written
  primitives.
- Backup codes are single-use and stored hashed.
- The TOTP secret is stored encrypted.
- A code that was accepted once cannot be accepted again (replay protection).
- Verification is rate limited and protected against brute force.
- Activating or resetting the factor invalidates every existing session of
  that administrator.
- Access recovery is a documented procedure that needs shell access to the
  server. It never turns the factor off.
- No full administration session is issued before both factors have been
  verified.
- Every authentication path the framework exposes is verified, including
  password recovery and session refresh.
- A gateway-level control (Cloudflare Access) is kept as a possible second
  layer later. It is not part of SC-026 and is not bought now.

Added by the owner on 2026-11-28:

- Activation is not complete until a valid TOTP code, generated from the new
  secret, has been verified. Until then the new secret has no effect.
- Enrolment and recovery are safe when interrupted at any step and never leave
  the last administrator in a state that cannot be recovered with shell access.

SC-026 stays a condition for the public launch (D-012, launch checklist).
Reason: the administration area exposes every customer and accounting record,
and a password alone is not an acceptable barrier. An application-native
factor works the same on every environment, costs nothing, and covers the
framework's own API routes as well as the panel.

## D-016 · 2026-11-28 · Accepted (owner)

**SC-022 is partly complete. Its scope was extended once, and the
public-output exclusion belongs to SC-024.** The independent review of PR #32
(verdict: approve with non-blocking notes) found that the target check has to
wrap every entry point, which reaches files the issue did not list:
`package.json` (the `test:db` script), `README.md`, the fixture seed module
and script, and the guard import in each of the five database suites.

**The `package.json` permission was a one-time exception.** It applied only to
integrating the safe `test:db` command in PR #32. It is not a general lifting
of the file-ownership rule: any change to a file that another open branch
owns still needs the owner's explicit approval, each time.

PR #32 was merged into `rebuild/v2` as `d356c72` on 2026-11-28. SC-022 (#27)
stays open: excluding fixture records from every public output, statistic,
history and export is a binding acceptance criterion and public-launch
blocker of SC-024 (#29), and #27 closes only when it is verified there.

Non-blocking notes carried forward, none of them blocked the merge:

1. The interruption and marker-refusal proofs run only by hand. Wiring them
   into a script and CI is tracked under SC-011 (#11).
2. A nit: the retirement command prints its "Retiring" line before the commit,
   so it also appears on a rolled-back run.
3. The reviewer saw one direct refusal run that did not finish in 6 minutes
   and did not reproduce it. If it recurs, open an issue.

## D-017 · 2026-11-28 · Accepted (owner)

> Updated by D-026 (2026-12-02): the rule that the author never approves
> stands; the approval is a recorded independent verdict, not a GitHub
> approving review.

**SC-023 moves from Codex to Claude Code, and its independent reviewer
changes from Claude Code to Codex.** Codex is taking the independent review of
SC-019 (PR #33). For SC-023 this replaces the role inversion that D-014
proposed. The rule behind every assignment does not change: **the author of a
change never approves it.** The other agent reviews, and the owner merges.

Consequences:

- SC-023 and SC-024 both have Claude Code as implementer and Codex as
  reviewer. They share the loader and settlement modules, so they stay
  strictly sequential: SC-024 starts after SC-023 is merged.
- SC-025 keeps its D-014 assignment (Codex implements, Claude Code reviews).
  **Superseded by the owner on 2026-12-02:** Claude Code implements SC-025
  and Codex reviews it (D-026, security-critical); the owner merges after
  APPROVE and green CI.
- Claude Code now carries SC-017 follow-up, SC-023, then SC-018, SC-026 and
  SC-024 in sequence. This is a launch-date risk and is tracked in
  `docs/STATUS.md`.

## D-018 · 2026-11-30 · Accepted (owner), conditional

**Corrections of a published result are append-only records made through the
administration panel.** Approved by the owner on 2026-11-30, conditional on the
blocking findings of the PR #35 review being resolved before the PR is merged.
The model stands; the implementation does not yet. A correction is a record
in a new collection (`tip-corrections`, "Opravy výsledků" in the panel). The
database writes the true previous value, the author, the reason, the database
role, the transaction and the time, and applies the change in the same
statement. A correction cannot be replayed, updated, deleted or truncated, and
a rollback removes both the record and the change. Any other change to a
settled result is refused.
Reason: the public promise is a record that does not change silently. A
legitimate correction must stay visible and attributable instead of being an
edit.

The condition is not a formality. Attribution has to be worth the name: the
author recorded with a correction must come from the authenticated session and
from nothing else, and the rules in D-022 below are part of what "approved"
means here. Until those are satisfied in the implementation, the decision
stands but the PR does not merge.

## D-019 · 2026-11-30 · Accepted (owner)

**A published record keeps its meaning through an immutable snapshot taken at
publication, not by locking shared reference data for good.** Approved by the
owner on 2026-11-30, replacing the blanket locking that PR #35 implements
today. The project already works this way for the number that matters most:
`oddsAtPublication` is captured at publication and frozen. This extends the
same pattern to the rest of what the public page shows.

1. **The snapshot is written in the same transaction as the publication**,
   under the row locks that publication already takes, and is frozen from that
   moment exactly as the odds are.
2. **What it preserves**: the odds as published, the identity of the event,
   the two team names, the competition, the sport and the scheduled start.
3. **Live reference data stays editable** within narrow integrity guards: a row
   a published record depends on cannot be deleted and its parent reference
   cannot be re-pointed. Everything else, a renamed league, a corrected typo, a
   postponed kick-off, is ordinary work again. The blanket freeze on sports,
   competitions and events goes away with this decision.
4. **Reconstructed history is marked as reconstructed.** Values at publication
   were never recorded for rows published before this exists, so a snapshot
   built during the migration is today's value wearing yesterday's label. Each
   such row carries an explicit marker.
5. **A reconstructed value is never presented as a verified original.** The
   public page either labels it or omits it; it never passes as the value at
   publication.
6. **Every relevant public projection moves to the snapshot** and stops joining
   the live rows. A snapshot that nothing reads protects nothing, so the write
   and the projection ship together.
7. **Additional file ownership**, beyond D-021. Approved by the owner on
   2026-11-30 as listed here and no wider: `src/lib/tips/loader.ts` and
   `src/lib/tips/settlement.ts`, which the status file already records as
   shared with SC-024 and which SC-023 takes first; `src/lib/tips/constants.ts`
   for the status transition table; and `src/seed/tips.ts`, because the seed
   publishes with a back-dated timestamp through direct SQL and would
   otherwise stop working the moment publication integrity is enforced.
   `src/app/llms.txt/route.ts` and `docs/DEPLOYMENT.md` are deliberately not
   included: the first is a handoff to SC-024, the second is the owner's
   deployment step.
8. **Migration and script ownership, clarified before implementation.** New
   migration files and `src/migrations/index.ts` are already D-021's. The
   read-only diagnostic command of D-020 is one new file under `src/scripts/`,
   owned by SC-023, touching no existing file in that directory. It is not
   added to `package.json`: that file belongs to SC-005, which is open, so the
   command is invoked directly and the exact invocation is written into
   `docs/DATABASE.md`. A script entry can be added later by whoever owns
   `package.json` then. The owner approved this diagnostic-script ownership
   exception on 2026-11-30.

Reason: locking froze shared rows. One published tip froze a competition's
name for every event that will ever sit under it and a sport's name for the
whole site, and a postponed match could not record its new kick-off because
the start was frozen while only the status stayed writable. The snapshot is
also the stronger guarantee: a locked row is only as immutable as the triggers
guarding it, while a snapshot carries its own meaning and cannot be rewritten
by an edit somewhere else.

Cost, recorded honestly: this discards part of PR #35, adds a migration, a
trigger and a projection change to a PR that already has blocking findings,
and makes the backfill the delicate step. Point 4 is what keeps that honest.

## D-020 · 2026-11-30 · Accepted (owner)

**The diagnostic counts must be evaluated before the SC-023 migration runs on
production.** Approved by the owner on 2026-11-30. The migration logs three counts of existing rows the
new rules cannot vouch for: published tips without a leg, settled tips with a
pending leg, and events edited after a dependent tip was published. On an
empty database all three were 0, but production data has not been measured.
Before the production migration the three counts are obtained from the
production data (or a restored copy) without writing to it, and any non-zero
count is decided by the owner and recorded here. The migration itself never
runs on production without the owner's approval (`AGENTS.md`, rule 7).
The open question is settled with the approval: a **read-only command is
required**, not optional. It produces the three counts against production or a
restored copy without writing anything, it is runnable before the migration and
independently of it, it opens no transaction that writes, and its output is
what the owner decides from. Logging the counts only from inside the migration
would mean learning them at the moment it is too late to act on them.

## D-021 · 2026-11-30 · Accepted (owner)

**SC-023's scope is extended to the files its design requires.** Approved by
the owner on 2026-11-30 as a narrowly scoped, one-time exception. The issue
named migrations, the tip collections, the immutability module, the
tests and `docs/DATABASE.md`. PR #35 also changes:

- `src/payload.config.ts`: one line registering the new collection (the PR
  states the owner approved this line).
- `src/payload-types.ts`: generated.
- `src/lib/billing/schema.ts`: integer columns for the two odds fields of
  `tip_corrections`, following the existing rule for the tips columns. This
  file belongs to the payment area that SC-025 owns, so the exception is
  limited to those columns.
- `src/migrations/index.ts` and `src/lib/testing/trigger-state.ts`: the
  registration of the new migrations and the list of required triggers.

Like D-016, this is a one-time exception for PR #35 and does not lift the
file-ownership rule. `src/payload.config.ts` and `src/payload-types.ts` stay
shared hotspots: SC-026 will also change them and rebases after SC-023.

## D-022 · 2026-11-30 · Accepted (owner) with amendments

**The rules the published record has to satisfy, beyond the correction
model.** Approved by the owner on 2026-11-30 with the amendments below folded
in. They are requirements on SC-023, not a new package, and each is enforced
in the database, because the administration panel is one of several ways a row
can change.

### 1. Cancellation integrity

- `CANCELLED` stays distinct from `VOIDED`. `VOIDED` is a result, a returned
  stake. `CANCELLED` is withdrawing a claim that should not have been
  published. Neither ever silently becomes the other.
- Cancellation is allowed **only before the earliest event of the analysis
  starts**, judged by the authoritative database clock. After that moment it is
  refused, even while the analysis is still technically `PUBLISHED`.
- Every cancellation requires an immutable audit record in the same
  transaction: the authenticated administrator's identity, the reason and a
  database-generated timestamp. Append-only, like a correction.
- Cancelled analyses stay publicly visible, labelled, with their reason.
- **A separate cancellation count is published next to the performance
  figures.** It is not folded into any other number.
- **Statistical treatment, exactly.** A cancelled analysis is excluded from
  every performance figure: tips counted, wins, losses, voids, staked units,
  profit, ROI, hit rate, average odds, drawdown and longest losing run. It
  appears only in the public history and in its own count. This exclusion is
  honest **because** of the deadline above: a cancellation can only happen
  before the event starts, so a cancelled analysis can never have a known
  result and cancelling can never remove a loss from the record.
- **`VOIDED` needs the same discipline.** Approved by the owner on
  2026-11-30. The review of PR #35 found that `PUBLISHED → VOIDED` is today
  unconditioned and unrecorded, which makes it a way to drop a losing analysis
  out of the figures without leaving a trace; a strict `CANCELLED` beside an
  unguarded `VOIDED` would change nothing. So `VOIDED` is permitted only when
  no leg has been decided as won or lost, and it requires the same immutable
  audit record with actor, reason and database timestamp.
- **A void needs a legitimate, auditable reason, and pending legs are not
  one.** Undecided legs are a precondition, never a justification. The reason
  is chosen from a defined set and is checked against observable state rather
  than merely typed: a void because the event was postponed or called off
  must match that event's status, and a void because the bookmaker voided the
  market must match a leg recorded as void. A reason that nothing corroborates
  is refused.
- **Rescheduling never reopens cancellation.** Once the earliest event has
  started, eligibility is closed for good. Moving a start time later cannot
  bring it back, so the deadline is judged against the earliest of the start
  recorded in the publication snapshot and the current start, and an event
  that has ever been observed as started or finished closes eligibility
  whatever its start time later says.
- **Refined by D-025:** a cancellation is now a request from the application
  that an independent database observer accepts or rejects; the deadline is
  proven by that observation, not by the requesting transaction.

### 2. Publication integrity

- A tip cannot be published once its earliest event has started.
- The deadline is judged by the **actual database wall clock, read after the
  row locks are taken**. PostgreSQL's `now()` is the transaction start time and
  must not be the sole authority for a deadline: a transaction that opened
  before kick-off and commits after it would otherwise pass. `clock_timestamp()`
  after locking is what decides.
- **The publication timestamp is generated by the database, never accepted
  from the caller.** The single exception is a fixture database, where the seed
  legitimately publishes back-dated rows; that path is recognised by the
  fixture markers SC-022 already uses and can never apply in production.
- **One clock reading after locking is not enough.** A transaction can take
  its locks before kick-off, pass the check, and then delay its commit until
  after kick-off, so the published row becomes visible only once the result is
  known. The defence is layered and its limits are stated rather than implied:
  a deferred constraint trigger re-evaluates the deadline at commit; the
  restricted runtime role carries transaction and idle-in-transaction
  timeouts, so a session cannot simply be parked; the publication is refused
  when the commit-time clock is further from the database-set publication time
  than a defined tolerance; and the diagnostics list rows whose timing looks
  implausible. What this does not cover is a role that owns the tables, which
  can disable triggers outright. That is why the roles are separated below,
  and it is written down rather than assumed.
- **Superseded as the guarantee by D-025.** These layers stay as the first
  line on the honest path. Whether a publication beat the deadline is decided
  by the independent observer of D-025.
- An event rescheduled concurrently is read under the same lock, so the check
  cannot race it; and an event already carrying a started, finished, postponed
  or cancelled status is refused regardless of the clock.
- Publication also requires that no leg is already decided and that
  `settled_at` is empty, so a draft cannot be settled first and published
  afterwards.
- Regression tests cover a transaction that takes its locks before the start
  and commits after it, a transaction held open past the tolerance without
  crossing the start, and the ordinary cases either side of kick-off.

### 3. Attribution

- The author comes from a **verified, authorised administrator session** and
  from nothing else. A caller-supplied `actor` is ignored, never used as a
  default; a write without such a session is refused rather than attributed.
- Two identities are recorded and they are not the same thing: a **stable
  administrator identifier** that does not change when a display name does, and
  a **display identity for the audit trail**. **Private administrator email
  addresses are never used as the public display identity** and never reach a
  public projection.
- The PostgreSQL `session_user` is recorded separately as the database's own
  witness. It is not the application identity and is never shown as the author.
- The **trust boundary is written down and tested**: which writes can be
  attributed at all, what happens on a direct SQL write, how an automated
  process identifies itself through its own named role, and the fact that a
  role owning the tables can disable the triggers. `docs/DATABASE.md` states
  this plainly rather than implying it.

### 4. Public history

- Every published analysis stays publicly reachable for its whole life.
- Corrections and cancellations are **disclosed on the record they belong to**.
  A corrected result that changes with no visible trace is the failure this
  whole package exists to prevent.
- Ordinary pagination and filters the reader chooses are fine. What is not
  fine is a **default view that drops records for having an unfavourable
  outcome**.
- The existing restrictions on unpublished drafts and on delayed premium
  content are unchanged by any of this.

### 5. Database and concurrency

- **Three database roles, least privilege.** An **owner** role that owns the
  schema and can change it; a **migration** role that runs migrations; and a
  **restricted runtime** role that the application uses, which can read and
  write rows but cannot create, alter or drop objects, cannot disable or
  replace triggers, and cannot set the database-level fixture marker. Grants
  are explicit and default privileges are set, so a table created by a later
  migration is usable without a manual grant. The runtime role also carries
  transaction and idle-in-transaction timeouts, which is what bounds the
  commit-delay case in rule 2. `docs/DATABASE.md` describes the three roles
  and what each can do; the deployment step itself is the owner's. The owner
  approved this three-role model on 2026-11-30.
- **Additional acceptance tests, added by the owner.** The implementation is
  not accepted without tests for: the transaction and idle-in-transaction
  timeouts being **configurable** and actually applied to the runtime role;
  **deadline enforcement** at publication and at commit, including the
  commit-delay case; and the **complete migration rollback chain**, every down
  migration in order, with the audit records preserved or the rollback
  refused at each step.
- **Rollback preserves the audit trail or refuses.** Two readings, both
  binding. A transaction that rolls back removes the change and its audit
  record together, never the change alone. A schema rollback, a down
  migration, refuses to run while any correction, cancellation or void record
  exists, rather than deleting the trail and leaving the corrected results
  behind.
- **The fixture exception is a property of the database, not of a row.** Rule
  6 forbids publishing fixture-marked data, while the seed legitimately
  publishes fixture tips in a disposable database; both hold because the
  exception is keyed on the database itself. SC-022 already marks a disposable
  database by its name and by a database-level comment, and setting that
  comment requires the owning role. The restricted runtime role therefore
  cannot mint the exception, production never carries the marker, and the
  check runs on every publication rather than once at start-up. The deployment
  procedure asserts that the production database carries no such marker.
- Atomicity, the append-only guarantees and one consistent lock order are
  preserved across publication, correction, cancellation, voiding and
  settlement.
- Tested: concurrent writers, rollback, migration up and down and up again,
  database privileges in an environment whose grants predate the new table,
  and the direct SQL path.
- **SC-022's fixture isolation is not weakened**, and its legitimate
  disposable-database tests keep working. Fixture recognition is the mechanism
  that lets the seed publish back-dated rows without opening that door in
  production.
- **SC-024's public projection and fixture-exclusion requirements are
  preserved** in full.
- The read-only diagnostics of D-020 run before the production migration.

### 6. Demonstration data

- A tip whose selections refer to fixture-marked data cannot be published, and
  no fixture row reaches a public projection, statistic, feed, export or the
  history. Enforced where the data lives, not only where it is displayed. This
  is the criterion D-016 already set and D-005 repeats for the design preview.

Rules 1 and 2 widen SC-023 beyond the issue as written; the owner approved
that widening with this decision. The file ownership it needs is listed in
D-019, point 7, and nowhere else.

## D-023 · 2026-11-30 · Accepted (owner)

> Updated by D-026 (2026-12-02): no longer temporary. Points 1, 2, 5 and 6
> apply permanently; points 3, 4 and 7 are replaced by D-026.

**A temporary reviewer while Codex is unavailable.** Codex has exhausted its
usage limit until 2026-12-04 19:53. D-017's rule, that the author of a change
never approves it, is not up for discussion and nothing here touches it. What
is proposed is who performs the independent review in the meantime, and what
that review is worth.

Accepted by the owner on 2026-11-30 as proposed, without trimming:

1. **The substitute is a fresh agent instance that took no part in writing the
   change**, works from the PR and the issue rather than from the author's
   reasoning, and records its own verdict. It is never the implementing
   instance, and never an instance that has been given the author's working
   notes.
2. **A substitute review is not a weaker review.** It carries every acceptance
   requirement of the issue and must produce **full runtime evidence**: the
   database suite actually run with its real output, the build actually
   completed, and the migration exercised, rather than the author's numbers
   repeated back. A review that cannot produce the evidence reports that it
   could not, and the verdict stays incomplete.
3. **Security verification is not waived because Codex is away.** For the
   security packages, SC-017, SC-018, SC-019, SC-023 and SC-026, a substitute
   review is **preparatory**: it may find and close problems, but it does not
   replace the Codex review, and none of those PRs merges on a substitute
   verdict alone. They wait for Codex, or for a human reviewer the owner
   names.
4. For packages that are not security-relevant, a substitute review with full
   runtime evidence may stand as the independent review, and the owner merges
   on it.
5. **The family limitation is recorded, not glossed over.** The implementer
   and the substitute are both Claude-family models. That is a weaker form of
   independence than two different vendors, which is exactly why point 3
   exists. The private review of PR #35 raised this about itself, correctly.
6. **A preparatory review never authorizes a security-sensitive merge on
   its own.** The owner confirmed this requirement explicitly. A substitute
   verdict on SC-017, SC-018, SC-019, SC-023 or SC-026 is input to the
   decision, not the decision, and is never cited as the independent review
   that D-017 requires.
7. The arrangement **ends when Codex returns** on 2026-12-04 or when the owner
   says so, whichever is first. It is not a precedent for ordinary weeks.

Cost accepted with this decision: the security PRs still wait for Codex or a
named human reviewer, so the substitute shortens preparation, not the wait for
the merge-grade review.

## D-024 · 2026-11-30 · Accepted (owner)

**SC-005 final acceptance: two tokens, two budgets, the visual method, and
result terminology.** Approved by the owner on 2026-11-30 at the end of the
SC-005 corrections. This decision refines D-005 and D-022; it does not reopen
either.

1. **Two light-theme tokens.** `input` becomes `#88918B` and `pend` becomes
   `#865C00`. Measured: the control outline on `bg` goes from 2.94:1 to 3.02:1
   (3.25:1 on `surface`), against the 3:1 non-text rule; the pending badge on
   its tint over the hovered table row goes from 4.34:1 to 4.56:1, against
   4.5:1. They are the smallest steps that pass. Nothing else in the palette
   moved, `pendbg` keeps its value, and the artifact's own values remain the
   record of what was approved. These are the only colours that depart from the
   artifact, and the departure is for WCAG AA, not for taste.
2. **Two JavaScript budgets, both gzip.** At most **150 kB** of JavaScript in
   total at first load, and at most **100 kB specific to the route**. The
   unit is gzip, level 9, over the JavaScript chunks Next lists for the
   route's first load; route-specific means the chunks that are not shared by
   every public route. The two figures look like a contradiction and are not:
   they measure different things. Measured at the SC-005 head `36826b2`, the
   shared base (framework, React and the application runtime, 8 chunks) is
   140.3 kB on its own, so no route can fit the first-load number under 100 kB,
   and the 150 kB total leaves about 10 kB above that base. The preview route
   loads 145.7 kB in total, of which 5.4 kB is its own. Rule 30 of
   `docs/DESIGN.md` is replaced by these two numbers. Recorded, not decided
   here: routes that existed before SC-005 are above 150 kB in total (the
   current homepage 193.0 kB, the pricing and history pages 157.8 and 159.4
   kB) because the shared base is already 140.3 kB; they are not SC-005's and
   are measured again by the task that changes them. Anything that grows the
   shared base needs its own justification.
3. **Visual verification method: same-renderer equivalence.** The
   implementation is compared with **the approved artifact rendered by the
   same browser, in the same environment**, not with the original reference
   screenshots. A reviewer who did not write the change:
   - renders the artifact's standalone source to create the baseline for that
     renderer;
   - renders the implementation with the artifact's demonstration dataset;
   - compares the two with the supplied verification tool, its thresholds
     unchanged, at 1440 and 390 px in both themes.

   The tool is not weakened. The original reference screenshots are kept
   unchanged as the record of what was approved.

   **Recorded as a fact:** a comparison against those screenshots depends on
   the renderer and did not all pass:
   - on the author's Windows and Linux machines all four states failed the
     thresholds, and so did the artifact's own source, by the same margin;
   - one Linux Chromium 158 environment reproduced them;
   - with the public synthetic fixture, the implementation never matches the
     screenshots, because the figures differ, not the layout.

   The dataset and the tool stay private. No claim of fidelity is made at
   widths the artifact does not contain.

4. **Result terminology, site-wide.** The labels are **Výhra**, **Prohra**,
   **Vráceno** and **Čeká**, identical on badges and in the message catalogue.
   - **"Vráceno"** ("vrácené tipy", the stem "vrácen-") means a returned
     stake. It covers a tip in state `VOIDED` and a settled tip with result
     `VOID`, counted once (D-025 section 7). A returned tip counts in the tip
     count and in its own returned count. It is outside staked units, profit,
     ROI, hit rate and average odds, adds nothing to drawdown, and neither
     extends nor breaks a losing run.
   - **A void leg** of an accumulator ("vrácená část složeného tipu") is not a
     returned tip: the tip settles as won or lost at its adjusted odds and
     counts in full.
   - **"Zrušeno"** ("zrušené tipy", the stem "zrušen-") is reserved for
     `CANCELLED` under D-022 and D-025 and nothing else. "Void" never means
     cancelled.
   - Account cancellation ("zrušení účtu", "zrušíte kdykoli") is a different
     subject and stays as it is.
   - **The rule covers every public surface:** badges, tables, filters,
     metrics, methodology, FAQ, page descriptions, the `llms.txt` summary,
     feeds and exports.
   - **SC-005 aligned** the badges and the Czech message catalogue, and a test
     keeps void wording on "vrácen-".
   - **Still on the old wording, outside SC-005's files,** each changed by the
     task that owns it, with no ownership widened:
     - `src/app/llms.txt/route.ts` and `src/lib/tips/presentation.ts` (SC-024,
       the public outputs);
     - `src/seed/tips.ts`: SC-023 corrects its void wording, as a narrow
       extension of D-019 point 7 (owner, 2026-11-30);
     - `src/seed/content.ts`, the methodology FAQ, and the methodology
       description in `src/lib/seo/routes.ts`: SC-024 receives **narrow
       ownership of these two files, limited to result terminology and
       methodology consistency** (owner, 2026-11-30). The preview-route entry
       that PR #21 adds to `routes.ts` stays SC-005's, and whichever merges
       second carries an ordinary merge.
5. **Compatibility with the SC-005 branch (F2).** The token test on PR #21 at
   `a723ada` accepts `docs/DESIGN.md` both before and after this decision
   writes the two light values. It still rejects every other difference and
   any third adjustment. Cowork verified this against this documentation
   before the merge, so the two PRs can merge in either order. Once both are
   merged, the temporary adjustment list in `tokens.ts` can be removed by
   whoever owns that file then. Until then it is harmless.

## D-025 · 2026-11-30 · Accepted (owner)

**Publication and cancellation deadlines are proven by an independent
database observer, not by the transaction that publishes.** Approved by the
owner on 2026-11-30 with the owner decisions and binding clarifications below.
It refines D-022 rules 1, 2 and 5 and keeps every other requirement of SC-022,
SC-023 and SC-024 as it is.

Reason: PostgreSQL does not expose a transaction's commit time inside that
transaction. Any check the transaction makes runs before a commit that the
client decides on. So a time written inside the transaction is a lower bound
on the commit, never an upper bound. `track_commit_timestamp` is not available
on Neon. A `SECURITY DEFINER` routine cannot control transactions and runs
inside its caller's transaction. The proof therefore has to come from a party
that sees the row only after it has been committed.

### 1. Owner decisions

1. **The primary observer is `pg_cron` on Neon.**
2. **Scale to zero is disabled on the production compute.** On Neon this
   needs a paid plan. Nothing is purchased or activated by this decision. Until
   the owner does it, it is an open launch prerequisite.
3. **A late postponement does not move the deadline.** A postponement observed
   less than 60 minutes before the original kick-off leaves that original
   kick-off as the deadline (section 4).
4. **Returned tips are counted once.** A tip in state `VOIDED` and a settled
   tip with result `VOID` both count as returned (Czech "Vráceno", D-024). No
   tip is ever both. Each metric is defined in section 7.
5. **Production is recovered by Neon branching, instant restore or a verified
   backup, never by a destructive migration rollback** (section 9).
6. **The stricter `VOIDED` rule is approved.** Every leg must be void, or must
   belong to an event that is postponed or cancelled.

### 2. Evidence

The observer is a database function. It runs only from the scheduled job, under
the observer role, as one top-level statement in its own short transaction, at
READ COMMITTED, on the primary compute. Each run is **atomic**: either it
commits all it found and its run row together, or it leaves nothing.

- **Observer runs** are the heartbeat. A run row exists only for a run that
  committed, and **only such a run is evidence**.
  - `scan_started_at` is `clock_timestamp()` read before the run's single
    scanning statement begins.
  - That statement has no limit, no skipped rows and no time window. It sees
    every committed subject that has no observation yet.
- **Observations**, one per subject: a publication, a cancellation request or an
  event schedule or status change. Each is written by the scanning statement
  together with its verdict, so no observation ever exists without one.
  - `observed_at` is `clock_timestamp()` evaluated within that statement.
  - `not_before` is the `scan_started_at` of the latest earlier completed run.
- **Proof of absence comes only from a completed run.** A subject that a
  completed run did not observe was committed after that run's
  `scan_started_at`. A run that failed, timed out, was rolled back or did
  nothing while writes were frozen leaves no row, so it proves nothing and
  counts as a gap.

Observations, observer runs and the event history are **append-only without
exception**. Their times, roles and verdicts are set by the database and never
taken from a caller.

### 3. Observation is not availability

**What the observer proves.** A record observed at `observed_at` was committed,
and its content fixed, before `observed_at`. It was committed after
`not_before`. Nothing in its content could be chosen after `observed_at`.

**What it does not prove.** When any customer could actually see the record.
That depends on when the observer's own transaction committed, on the
application and on delivery, and none of these is observed. D-025 does not add a
chain of confirmations to try.

Instead:

- tip content, premium content included, is shown **only once a committed
  `VALID` verdict exists**;
- `VALID` demands that the observation came at least one **observer run bound**
  before the deadline (section 5), so in normal operation the verdict commits
  before the deadline;
- that margin is a design bound, not a proof, and is monitored through the
  recorded run durations.

Publicly, the time shown is `observed_at` as "saved no later than". No
availability time is claimed.

The 24-hour delay for free content counts from `observed_at` plus the run bound.

### 4. Deadline

The deadline of a tip is the earliest of the deadlines of its events. The
deadline of an event, evaluated by the observer, is the earliest of:

- its start in the publication snapshot;
- its current start;
- every start it ever had in its schedule history, except an original start
  replaced by a postponement observed at least 60 minutes before that original
  start;
- the recorded time of any change of its status to started or finished.

Every change of an event's start time or status is kept in an append-only
**event history**, written by the database, attributed and observed. It is
shown publicly with any tipped event. **Event times are supplied by the
operator. They are not independent proof of the actual kick-off.** The system
guarantees that they cannot change without a trace, not that they are true.

A verdict, once recorded, is final. A later reschedule, a later status change
or a later correction of a start time never re-evaluates it. A finished event
cannot move to postponed or cancelled. A change to postponed or cancelled after
an event's deadline is allowed only with a recorded reason, and is disclosed
with every tip it affects.

### 5. Verdicts

Let `D` be the deadline and `B` the observer run bound (section 9). For a
publication:

- **`VALID`:** `observed_at` + `B` < `D`. The record was proven committed at
  least one run bound before the deadline.
- **`LATE`:** not valid, and no two consecutive completed runs between
  `not_before` and the observing run are further apart than the gap tolerance. It is stored with one of two findings:
  - `PROVEN_AFTER_DEADLINE`, when a completed run whose `scan_started_at` is at
    or after `D` did not observe the record;
  - `NOT_DETERMINED`, otherwise.

  Only the first may be described as published after the start.

- **`OBSERVER_GAP`:** not valid, and two consecutive completed runs between
  `not_before` and the observing run are further apart than the gap tolerance,
  or there is no earlier completed run. Precedence: proven LATE first, then
  OBSERVER_GAP, then LATE `NOT_DETERMINED`. **A gap proves nothing about when
  the original transaction committed** and is never described as lateness.
- **`PRE_VERIFICATION`:** published before this decision's migration. It is
  recorded by the migration, carries no claim about time and is never presented
  as verified.

A record without an observation is pending, and nothing of it is shown. A record
with any verdict other than `VALID` never becomes a tip. It appears only as an
audit entry (section 7).

### 6. Cancellation, contention and settlement

- **At most one cancellation request per tip, ever.** The application writes an
  attributed request with a reason from the defined set. Repeating it is
  idempotent and never creates a second request. A request is possible only on a
  published tip that is not settled, and the honest-path refusals of section 9
  apply. The tip stays published.
- **The decision is terminal.** In the run that observes the request, the
  observer accepts it if the tip is `VALID`, the request was observed before the
  deadline, no leg is decided and the tip is not settled. Otherwise it rejects
  it. Neither outcome can be reversed, and after it no further request is
  possible.
- **Applying an accepted request** moves the tip to `CANCELLED`. It needs the
  row lock, so the observer skips a locked row and retries on its next runs.
  Lock contention can delay applying it, never the decision. The application can
  never set `CANCELLED` itself.
- **Settlement waits only for that single request**, while it is unobserved or
  accepted and not yet applied. With the observer running, that is at most one
  run interval, plus any time the application itself holds the row lock. Once
  the request is rejected, the tip settles normally. If the observer is down,
  settlement waits, which is fail closed, and the health check alerts.
- **A slow or failed observer run** produces no evidence at all. It can only
  make later evidence later, so it can turn a record from valid to unverified,
  never the reverse. The observer reads without waiting on locks the application
  holds, and it depends on no lock the application can take.

### 7. Metrics

All performance figures are computed over **`VALID` tips only**. Within them:
`W` won, `L` lost, `R` returned (status `VOIDED`, or settled with result
`VOID`; disjoint by construction), `P` pending.

| Figure             | Definition                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| Tips               | W + L + R. Pending tips are not counted.                                                                  |
| Wins, losses       | W, L.                                                                                                     |
| Returned           | R, counted once per tip.                                                                                  |
| Decided            | W + L.                                                                                                    |
| Hit rate           | W / (W + L).                                                                                              |
| Staked             | The sum of stakes over W and L. R is excluded because its stake came back.                                |
| Profit             | The sum over W of stake × (settlement odds − 1), minus the sum of stakes over L. R contributes 0.         |
| ROI                | Profit / staked.                                                                                          |
| Average odds       | The mean settlement odds over W and L.                                                                    |
| Drawdown           | The largest fall from a running peak of cumulative profit, over W, L and R in settlement order. R adds 0. |
| Longest losing run | The most consecutive L in that order. R neither extends nor breaks a run.                                 |

An accumulator with some void legs settles as won or lost at its adjusted odds
and counts in full.

Separate counts are published next to the figures: cancelled (an applied
cancellation of a `VALID` tip), `LATE`, `OBSERVER_GAP`, `PRE_VERIFICATION`, and
pending. **No unverified record enters any performance figure.**

Non-valid records stay **publicly auditable**. Their history entry shows:

- the event and its schedule history;
- the verdict and its evidence times;
- the attributed administrator's display identity;
- once the deadline has passed, the claim (selection and odds).

**They never show the analysis body or any premium-only field.**

### 8. Privileges

- **The runtime role cannot:**
  - write, change or delete observations or observer runs, the heartbeat
    included;
  - execute the observer function;
  - become or be granted the observer role;
  - use the `pg_cron` schema to see, schedule, alter or remove jobs.
- **Observation in the same transaction is refused.** The observer function
  refuses to observe a row written by its own transaction.
- **No observer credential is in the application's environment.**
- **What stays outside the boundary:** the owner and migration roles can
  bypass all of this, as today.
- **The trust boundary is:**
  - trusted: the database clock and engine, the owner, migration and observer
    roles, the job definition and the deployment step;
  - not trusted for timing: the runtime role, the application, administrator
    sessions and any client.

### 9. Monitoring and recovery

- **The run bound `B` is enforced and checked, not assumed.**
  - A `SET` clause on the function does not bound the statement that is already
    running. Neither does a `SET` inside the transaction. Both are deliberately
    unused for that purpose.
  - The bound is the observer role's own default `statement_timeout`, and on
    PostgreSQL 17 also `transaction_timeout`. Each takes effect when the session
    receives the job's single statement.
  - The function refuses to run, and so writes no run row, unless the prevailing
    `statement_timeout` equals `B` and is not zero, the transaction is READ
    COMMITTED and the compute is not in recovery.
  - A run that exceeds `B` is cancelled and leaves nothing.
  - The bound covers execution, not commit latency, which is why section 3
    claims no availability time.
- **Monitoring.** A read-only health check reports, each with its own exit code
  and a runbook entry:
  - a stale heartbeat (older than 60 seconds);
  - failed or missing job runs;
  - unobserved publications or cancellation requests, and accepted cancellations
    not yet applied, beyond two observer intervals;
  - a recovery in progress.

  The owner's deployment step turns a failure into an alert, without a new paid
  service.

- **Fail closed on the honest path.** Publication and cancellation requests are
  refused while the heartbeat is stale, and within the publication margin before
  the deadline.
  - The margin is 2 minutes with the 15-second schedule, and 3 minutes with a
    one-minute schedule.
  - In production it is never less than twice the sum of the observer interval
    and `B`, plus 30 seconds.
  - The production values are fixed and asserted by the diagnostics.
- **Fixture-only exceptions.** A database carrying **both** SC-022 markers, its
  name pattern and its database comment, both read live on every use and never
  from an environment variable, may:
  1. publish back-dated, as D-022 already allows;
  2. hold back-dated observations of fixture basis for the seed;
  3. use short timing settings, with the margin no less than twice the interval
     plus `B`, without the 30-second slack;
  4. inject a delay into an observer run to test the bound.

  Anywhere else each of these is refused, and their presence fails the
  diagnostics.

- **Recovery is fail closed until everything is reconciled.**
  - Before a restore the application is stopped.
  - Immediately after it, before anything else connects:
    - the runtime role is barred from connecting and its sessions are ended;
    - record writes are frozen;
    - the observer stops writing evidence;
    - the projection refuses to serve.
  - The freeze can be lifted only when the restoration log records, for this
    restore, a clean comparison of publication evidence and published records,
    and reconciliation of accounts, subscriptions, payments and invoices.
  - The runtime role connects again only after that.
  - The pre-restore state is kept until sign-off. Neon creates a backup branch
    on restore.
  - A read-only comparison lists every published record and every piece of
    evidence present before and missing after. The owner re-applies each item
    verbatim, with its original identifiers, times and verdicts, and logs it.
  - The public history carries a notice of the restore.
  - **Accounts** are re-applied from the backup branch, and their sessions are
    invalidated. **The newer security state is preserved** (owner,
    2026-11-30): lockouts and rate-limit state, consumed backup codes, used
    one-time-code steps, revoked or rotated credentials and disabled accounts
    never move back to an older, more permissive state. **A consumed or
    revoked MFA credential is never reactivated.**
  - **Subscriptions and payments** are reconciled against Stripe by replaying
    its events from the restore point, idempotently by event id. Stripe retries
    the webhooks it could not deliver while the application was stopped. **A
    replay must be proven unable to create a duplicate invoice, send an
    unintended email or cause any other inappropriate external side effect**
    (owner, 2026-11-30).
  - **Absence of provider activity is proven, not assumed**, and an
    unconfigured provider is reported as such, with its evidence (SC-027).
  - **Invoices** are reconciled against Fakturoid by external id. A number is
    never issued twice.
  - The billing part is its own task, and a restore cannot be completed before
    it exists.

### 10. Verification before launch

- **On a Neon staging branch, never production:**
  - `pg_cron` enabled through `cron.database_name`;
  - the job scheduled under the observer role, running every 15 seconds, with
    its effective timeouts recorded on every run row;
  - a run beyond the bound cancelled;
  - role isolation demonstrated, including the runtime role's lack of access to
    jobs;
  - fail-closed behaviour shown by stopping the job and after a compute suspend
    and resume;
  - the alert path shown working;
  - a restore rehearsed end to end, including the barred runtime role and the
    freeze that cannot be lifted early.
- **Always-on behaviour** is verified when the production plan allows it.
- **On PostgreSQL 16 and 17,** the full database suite, including the hold
  scenarios for publication and cancellation. They run with the fixture settings
  and explicit observer runs.
- **Authenticated HTTP REST attribution** with a real session. The variant that
  requires multi-factor authentication is added to SC-026's acceptance when that
  exists, and is not claimed before.

### 11. Scope

- The work stays in PR #35 under SC-023's existing ownership (D-019 points 7
  and 8, D-021). The new tables are SQL-only, and no new ownership exception
  is needed.
- **SC-024** routes every public and subscriber read through the gated
  projection, with a static test, renders the verdicts and the history, and
  keeps its fixture-exclusion criterion.
- **Outside SC-023:**
  - the billing reconciliation after a restore is a separate task;
  - the Neon configuration and the deployment step are the owner's.

## D-026 · 2026-12-02 · Accepted (owner)

**Solo-maintainer workflow.** The project has a single technical maintainer
and no other developers are expected. A GitHub approving review can therefore
not express independence, because there is no second person to give it.
This decision replaces the technical approval requirement with a recorded
independent verdict. It updates D-017 and D-023 as stated below; everything
else in them stands.

1. **The author of a change never approves it** (D-017, unchanged). No agent
   instance and no account records its own work as independently reviewed.
2. **Merge condition.** A new push to a PR voids any verdict given for an
   earlier head. A PR merges only when all of the following hold for its
   exact head commit:
   - the required CI check passes on a branch that is up to date with its
     base;
   - an independent review verdict of **APPROVE** is recorded for that head
     (a PR comment or the private review record, naming the reviewer class
     and the head SHA);
   - every review conversation is resolved;
   - the owner merges.
3. **Who reviews.**
   - **Security-critical changes** need a strict independent review by Codex
     or a qualified human reviewer named by the owner. A review by another
     Claude instance is preparatory only and never authorizes the merge
     (D-023 point 6, now permanent). Security-critical means any
     change to: authentication and sessions (customer and administration),
     access control, payments, billing and invoicing, database invariants,
     migrations and triggers of the published record, recovery, and
     production deployment and infrastructure, including production storage
     credentials. Today this covers SC-009, SC-017, SC-018, SC-019, SC-021,
     SC-023, SC-025, SC-026, SC-027 and SC-030.
   - **All other changes** may be reviewed by a fresh Claude instance that
     took no part in the change, under D-023 points 1, 2 and 5, with full
     runtime evidence. That verdict stands as the independent review.
4. **D-023 is no longer temporary** (its point 7 is replaced). Its points 1,
   2, 5 and 6 apply permanently; point 3 is replaced by point 3 above;
   point 4 by the second bullet of point 3 above.
5. **Repository settings.** The `rebuild/v2` ruleset requires a pull request,
   the CI check on an up-to-date branch, linear history, resolved
   conversations, and forbids force pushes and deletion, with an empty bypass
   list. It requires **no approving review**, because the process above
   carries that requirement. The protection of `main` is unchanged.
6. **Applied first to SC-028.** The owner accepts the substitute technical
   review APPROVE of PR #42 at `ba5a700` as its independent review. SC-028 is
   a narrow lockfile hotfix and not security-critical under point 3.

Cost accepted with this decision: GitHub no longer blocks a merge without a
review, so the merge condition depends on the maintainer following point 2.

## D-027 · 2026-12-03 · Proposed (approved by the owner)

**Homepage scope and the result filter of the public history.** Approved by
the owner on 2026-12-03 for SC-006 and SC-007. The owner sets the status to
Accepted.

1. **Homepage (SC-006).** The approved V3 homepage stays as it is. A pricing
   section and an FAQ section are no longer required on it. The price list
   stays on its own page, `/cenik`.
2. **Performance limits (SC-006), unchanged.** LCP at most 2.5 s, JavaScript at
   most 150 kB in total and 100 kB per route (D-024 method).
3. **Result filter (SC-007).** A reader may list only wins, only losses or only
   returned tips (DESIGN.md rule 58). This replaces the earlier rule in
   `src/lib/tips/archive.ts` that allowed no result filter.
   - The default lists every eligible public record, losses included.
   - The filter chooses rows. It never changes the published figures or the
     chart, which always cover the whole record.
   - Publication and access rules are unchanged: the filter only narrows what
     a reader may already see.

Reason: rule 58 asked for the filter while the code refused it, and the issue
asked for homepage sections that the approved design does not have.
