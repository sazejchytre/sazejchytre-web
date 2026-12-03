# Tasks

Milestone: **Launch MVP**. GitHub Issues are the source of truth once
created; this index and `.github/issue-seed/` are the seed they were created
from. Full issue bodies: `.github/issue-seed/SC-*.md`.

Specifics of findings that are not fixed and deployed yet are never in this
file; see `docs/SECURITY.md`, "Disclosure".

## Launch phases

| Phase | Contents |
| ----- | -------- |
| **A1** | Public site with the real track record: home, public history, methodology, pricing as information, legal pages, contact and newsletter, administration for publishing, deployment, backups, monitoring. No customer accounts, no payments. Target date 2026-11-30 (D-012). |
| **A2** | Customer accounts: registration, sign-in, the account area. |
| **B** | Paid service: paid zone, checkout, cancellation, live payments and invoicing. |

The `Phase` column below uses A for anything in A1 or A2 and B for the paid
service; the split is in "Order of work".

| ID | Title | Prio | Phase | Agent | Depends on |
| -- | ----- | ---- | ----- | ----- | ---------- |
| SC-001 | Repository audit and backup | P0 | A | Cowork (PM) + owner | - |
| SC-002 | Project documentation and agent instructions | P1 | A | Cowork (PM) | SC-001 |
| SC-003 | Fix CI build and dependency audit | P0 | A | Claude Code | SC-001 |
| SC-004 | Backend security and authorization audit | P0 | A | Codex | SC-001 |
| SC-005 | Establish visual design system and homepage prototype | P1 | A | Claude Code | SC-003 |
| SC-006 | Redesign homepage | P1 | A | Claude Code | SC-005 |
| SC-007 | Redesign public track record | P2 | A | Claude Code | SC-005 |
| SC-008 | Paid zone: analysis detail and subscriber area | P1 | B | Claude Code | SC-005, SC-004 |
| SC-009 | VPS deployment configuration | P0 | A | Claude Code (build) + Codex (review) | SC-003 |
| SC-010 | Payment and invoicing verification (Stripe test mode, Fakturoid sandbox) | P1 | B | Codex + owner | SC-014, SC-025 |
| SC-011 | Database integration tests in CI and Playwright end-to-end suite | P1 | A | Codex | SC-003 |
| SC-012 | Production readiness review | P1 | A | Codex | SC-004, SC-009, SC-011 |
| SC-013 | Launch approval and deployment | P1 | A | Owner (with PM) | SC-012, SC-015, SC-016 |
| SC-014 | Checkout, cancellation and payment-method UI | P1 | B | Claude Code | SC-025 (backend contract), SC-008 |
| SC-015 | Operator identity and legal data | P0 | A | Owner + Claude Code | - |
| SC-016 | Production services provisioning | P0 | A | Owner (PM prepares runbook) | - |
| SC-017 | Phase A surface gate: serve only what the launch scope includes | P0 | A | Claude Code | SC-003 |
| SC-018 | One contract for client address and country | P0 | A | Claude Code | SC-003 |
| SC-019 | First administrator and administration access control | P0 | A | Claude Code | SC-003 |
| SC-026 | Administrator second factor (D-015: application-native TOTP) | P1 | A | Claude Code | SC-017, SC-018, SC-019, SC-022 |
| SC-020 | Public form resilience and consent evidence | P2 | A | Claude Code | SC-018 |
| SC-021 | Customer authentication hardening | P0 | A | Claude Code | SC-017, SC-018 |
| SC-022 | Fixture and test-data isolation (PR #32 merged; open until SC-024's exclusion criterion) | P1 | A | Codex | SC-003 |
| SC-023 | Complete the published-record invariants | P1 | A | Claude Code (review: Codex, D-017) | SC-022 |
| SC-024 | One public projection for analyses | P1 | A | Claude Code (review: Codex) | SC-022, SC-023 |
| SC-025 | Billing and accounting integrity, plus the D-006 reservation and allocation schema and backend contract | P1 | B | Claude Code (review: Codex, D-026) | D-006 |
| SC-027 | Recovery reconciliation of accounts and billing (D-025; stage 1 A1, stage 2 A2, stage 3 B) | P1 | A | Claude Code (review: Codex) | SC-023, SC-019, SC-026, SC-016 |
| SC-028 | Dependency hotfix: cross-spawn 7.1.2 and ws 8.23.1 (PR #42, merged as `2d6ebaf`; done under D-026) | P0 | A | Claude Code | SC-003 |
| SC-029 | Dependency maintenance: cross-spawn and ws protection, fast-uri, minimatch, Next.js bundled copies | P2 | A | Claude Code | SC-028, SC-005, SC-026 (lockfile) |

## Order of work

**A1, required before a public launch**

SC-003 landed in `rebuild/v2` on 2026-11-27 (PR #18), so every package below
starts from a green CI baseline. D-012 sets the target at 2026-11-30 **with
the real track record**, which puts SC-023 and SC-024 on the critical path.
The date does not waive any item here: if one is open, the site stays private
(SC-017's private mode) and the launch moves.

```
owner: operator identity (SC-015) ─┐
owner: services (SC-016) ──────────┤
D-004 server, capacity to verify ──┼─ SC-009 deployment ─┐
                                   │                     │
SC-005 design ─────────────────────┤                     ├─ SC-012 go/no-go ─ SC-013 launch
SC-017 gate ─ SC-018 client address┤                     │
SC-019 administrator ─ SC-026 MFA ─┤                     │
SC-022 fixtures ─ SC-023 invariants ─ SC-024 projection ─┘
SC-023 invariants ─ SC-027 recovery reconciliation, stage 1 ─┘ (D-025: a restore must be completable)
```

SC-017 comes before SC-018 because both add a setting to the same module.
SC-017 also carries the private mode that D-012's fallback depends on, which
makes it the first thing to land after the design branch is running.

**A2, before customer accounts are opened**

```
SC-018 ─ SC-021 authentication (3 PRs) ─ accounts
SC-018 ─ SC-020 forms
SC-021 ─ SC-027 stage 2 (customer accounts in recovery) ─ accounts
SC-005 (approved in D-005) ─ SC-006 homepage ─ SC-007 history redesign
```

**B, paid service**

```
Stripe approval (owner-reported, original pending) ─ D-006 decided ─ SC-008 paid zone ∥ SC-025 backend contract ─ SC-014 checkout UI ─ SC-010 provider verification ─ SC-027 stage 3 (Stripe and Fakturoid in recovery) ─ SC-011 leak tests ─ SC-012 (B) ─ owner enables payments
```

## What can run in parallel

Parallel work is limited by shared files, not by topic. The hotspot table in
`docs/STATUS.md` is the authority. Safe concurrent sets:

| Set | Packages | Why they do not collide |
| --- | -------- | ----------------------- |
| 1 | SC-005, SC-017, SC-022 | the design system, the routing gate and the fixture scripts touch three disjoint file sets |
| 2 | SC-005, SC-018, SC-019 | the client-address contract, the administration collection and the design system do not overlap |
| 3 | SC-005, SC-020, SC-023 | forms, database invariants and design, once SC-018 has landed |
| 4 | SC-021, SC-024 | the authentication module and the public projections share no file |
| 5 | SC-024, SC-025 | public projections and the payment path share no file |

Never concurrent:

- **SC-017 with SC-018**, and either with SC-005's preview gate: all three
  would add a setting to `src/lib/env.ts`. Order: SC-017, then SC-018.
  SC-005's preview route must therefore gate itself on the existing
  `NODE_ENV` and add no setting of its own.
- SC-018 with SC-021, and SC-018 with SC-020: shared authentication
  configuration and shared form modules.
- SC-019 with SC-026: both change the administrator collection, the
  administrator-presence policy and the initialisation script. SC-026 starts
  only after SC-019 is merged.
- SC-017 with SC-026: both touch the framework API route handler, the proxy
  and `src/lib/env.ts`. SC-026 starts after SC-017 is merged and keeps the
  second-factor enforcement inside the authentication layer, not in the proxy.
- SC-022 with SC-026: merged (`d356c72`). SC-026's database tests must use
  SC-022's disposable database check, and `package.json` conflicts are
  resolved by rebasing.
- SC-023 with SC-024: shared loader and settlement modules. Both are now
  Claude Code's (D-017), so they run strictly in sequence.
- SC-024 with SC-007: shared history components.
- SC-022 with SC-024: shared fixture module. SC-022 is merged; SC-024 owns
  `src/seed/tips.ts` from here on.
- Anything with SC-025 inside the payment path.

Design work (SC-005) is parallel to everything in this plan as long as it
stays inside the design system, the shared primitives and its own preview
route, and does not touch the history or analysis pages. Those are SC-007 and
SC-024.

## Launch scope (decided, D-012)

**Target: public launch on Monday 2026-11-30, including the real track
record.** The date is a target, not permission to bypass a blocker.

| If, by the target date | Then |
| ---------------------- | ---- |
| every A1 item above is met | the site goes public with the record |
| any A1 item is open | the site **stays private** through SC-017's private mode, and the launch moves. It does not go public with an open blocker |

The independent review's position stands: this revision should not be opened
to the public while its three P0 items are open. Those are inside SC-017,
SC-018 and SC-019, all on the A1 path above.

Honest read of the schedule, for planning rather than for re-opening the
decision: the A1 set is nine packages plus three owner items, and two of them
(SC-023, SC-024) carry migrations and new database tests. Hitting 2026-11-30
needs three branches running from Saturday morning and same-day reviews and
merges. The fallback exists precisely because that may not land, and using it
is a normal outcome, not a failure.

## Deferred, unchanged

PWA, mobile app, community chat, Discord, gamification, personalization,
other languages, decorative animation, and anything else not required for the
first release.
