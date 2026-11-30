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
8. **Visual acceptance.** All four reference states are compared with the
   supplied verification tool against its geometry and pixel-difference
   thresholds, with screenshots and a written comparison in the PR. No claim
   of pixel-perfect fidelity at widths the artifact does not contain.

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

## D-006 · 2026-11-27 · Needs owner

Plan features. Seeded plans list PUSH_NOTIFICATIONS, ARCHIVE_EXPORT,
API_ACCESS, EARLY_ACCESS which do not exist. Recommendation: sell only what
exists at Phase B launch (likely one or two plans), add the rest later.

## D-007 · 2026-11-27 · Proposed

Monitoring with free tiers first (external uptime check on `/healthz`,
container logs with rotation). Paid error tracking only if needed.

## D-008 · 2026-11-27 · Accepted (owner, confirmed by D-012)

Launch in two phases: Phase A public site without payments on 2026-11-30 if
its checklist passes, and with the real track record (D-012); Phase B paid
service after Stripe written approval and SC-008/SC-010/SC-014 are done. Reason: checkout, paid zone and cancellation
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

## D-019 · 2026-11-30 · Proposed, not approved

**How a published record keeps its meaning: locking the source rows, or
snapshotting the values at publication.** The owner did not approve the
locking model on 2026-11-30 and asked for the snapshot alternative to be
evaluated first. PR #35 implements locking today; it stays unapproved until
this is settled.

**What PR #35 does now.** When a tip is published, the sporting event, the
competition and the sport it refers to are stamped with `record_locked_at` and
every column except a short allow-list is frozen for good, and the rows can
never be deleted. Writable after the stamp: the event's status, final score
and provider references; a competition's provider references; a sport's active
flag and sort order. Everything else, including the two team names, the
scheduled start, the competition name and the sport name, is frozen by the
first published tip that touches it.

**Why that is a problem.** Sports and competitions are shared reference data.
One published tip freezes a competition's name for every event that will ever
sit under it, and a sport's name for the whole site. A misspelled team name
can never be corrected; a league that changes its sponsor name can never be
renamed; a postponed match can never record its new kick-off time, because
`starts_at` is frozen while only `status` stays writable. The workaround in
each case is to create a duplicate row, which damages the data model more than
the edit would have.

**The alternative.** Copy the values the public record displays onto the
published record at the moment of publication, freeze the copy, and let the
live reference rows stay editable. The project already does exactly this for
the number that matters most: `oddsAtPublication` on a selection is captured at
publication and frozen. Extending that to the event and competition labels is
the same idea applied to the rest of what the public page shows, not a new
pattern.

**Recommendation, for the owner to accept or replace.** Snapshot the display
values, keep narrow guards on the live rows:

1. At publication, write onto the selection the sport name, the competition
   name, the two team names and the scheduled start as they stood at that
   moment, in the same transaction and under the same row locks the current
   implementation already takes. Freeze them exactly as `oddsAtPublication` is
   frozen.
2. Replace the blanket freeze on sports, competitions and events with two
   narrow guards: a row a published record depends on cannot be deleted, and
   its parent reference cannot be re-pointed. Everything else stays editable,
   so typos, renames and postponements are ordinary work again.
3. The public history renders from the snapshot and never joins the live rows.
4. Backfill for records published before this exists is marked as
   reconstructed, not captured. The values at publication were never recorded,
   so a snapshot built at migration time is today's value wearing yesterday's
   label. It is stored with a source marker and the public page never presents
   a reconstructed value as the published one.

**Against the four criteria the owner named.**

- _Migration complexity._ Higher than locking, and honestly so. Locking needs
  one stamp column per table and is already written. Snapshots need columns on
  the selection, a write at publication, a freeze trigger, and the backfill in
  point 4. The backfill is where the real cost sits, and it is the same
  epistemic gap either way: neither model can reconstruct what was published.
  Locking leaves the gap visible by stamping the migration time; snapshots
  would hide it unless the source marker in point 4 is mandatory. It is.
- _Public projection._ Locking needs no change, which is its strongest
  argument. Snapshots move the public pages onto snapshot columns, which
  touches `src/lib/tips/loader.ts`. Until that switch lands the snapshot
  protects nothing, so the write and the projection ship together.
- _Historical integrity._ Snapshots are stronger. A locked row is only as
  immutable as the triggers guarding it: drop them in a migration, restore a
  dump, run as a superuser or read from a replica built without them and the
  published history silently changes under the reader. A snapshot carries its
  own meaning and cannot be rewritten by an edit somewhere else.
- _SC-024 dependencies._ `src/lib/tips/loader.ts` and
  `src/lib/tips/settlement.ts` are already recorded as shared between SC-023
  and SC-024, and SC-023 is ahead in the queue, so SC-023 takes them and SC-024
  rebases. No new ownership is created. SC-024 then verifies the fixture
  exclusion against the snapshot columns rather than against the live rows,
  which is the easier check of the two.

**The cost of the recommendation, stated plainly.** It adds a migration, a
trigger and a projection change to a PR that is already large and already has
blocking findings, and it discards part of what is written. The cheaper path is
to keep locking and accept that reference data is frozen for good. That is a
real option and the owner may take it; this decision stays Proposed until he
does.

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

## D-022 · 2026-11-30 · Proposed

**Six rules the published record has to satisfy, beyond the correction
model.** Drafted at the owner's request on 2026-11-30 after the PR #35 review.
They are requirements on SC-023, not a new package. Each is enforced in the
database, because the admin panel is one of several ways a row can change.

1. **A published analysis can be cancelled, and the cancellation is
   auditable.** Cancellation is withdrawing a claim that should not have been
   published. It is not `VOIDED`, which is a result: a returned stake. The two
   must never be conflated, because one is about the match and the other is
   about us. A cancellation is a terminal state reachable only from
   `PUBLISHED`, written together with an append-only record carrying the
   author, the reason and the database time, in the same transaction and by
   the same rules as a correction. The analysis stays in the public history,
   labelled as cancelled with its reason, and it is excluded from the staked,
   profit, hit-rate and ROI figures. It is never deleted, never hidden and
   never silently converted into a void.
2. **Nothing is published retrospectively.** A tip cannot move to `PUBLISHED`
   when the earliest event it refers to has already started. The comparison
   uses the database clock, not the application's, and the event's start is
   read under the row lock the publication already takes. There is no in-play
   product today; if one is ever wanted, it is a decision recorded here and a
   visible label on the record, never a silent allowance.
3. **Correction attribution is derived, never supplied.** The author of a
   correction or a cancellation comes from the authenticated session and from
   nothing else. A value sent by the caller is ignored, and a write with no
   authenticated user is refused rather than attributed to a fallback. The
   database records its own witness, the session role, alongside it, so a
   write made outside the panel is visible as such. An attribution that can be
   chosen by the writer is worse than none, because it looks like evidence.
4. **The public history stays complete.** Every published analysis remains
   publicly reachable for its whole life: corrected, cancelled, won or lost.
   Nothing is removed, hidden, collapsed, paginated away or filtered out of
   the default view, and corrections and cancellations are shown on the record
   they belong to. Deletion and truncation stay blocked in the database.
5. **Publication, correction, cancellation and settlement are atomic and
   concurrency-safe.** Each is one transaction that either completes or leaves
   nothing behind. Rows are locked in one global order so concurrent writers
   queue instead of deadlocking, every path that touches a published record
   takes the same locks in that same order, and the isolation level each path
   depends on is asserted rather than assumed. Two writers acting on the same
   record at the same time must not be able to produce a result that neither
   of them intended.
6. **Demonstration data never becomes part of the record.** A tip that refers
   to fixture-marked data cannot be published, and no fixture row can reach a
   public projection, a statistic, a feed, an export or the history. This is
   the same criterion SC-022 and SC-024 carry (D-016) and the same one D-005
   sets for the design preview; here it is enforced where the data lives
   rather than where it is displayed.

These rules are written as requirements, not as an implementation. Rule 1
needs a new terminal state and rule 2 a new check, so both widen SC-023
slightly; the owner approves or trims them before the work starts.
