# Security

## Threat model in short

What matters most, in order:

1. Paid analysis content reaching someone who has not paid.
2. Published history being changed or deleted without trace.
3. Money and accounting errors: double invoices, wrong refunds, forged
   webhooks.
4. Account takeover (credential stuffing, weak 2FA, lockout bypass).
5. Secrets or personal data leaking (logs, repo, error pages).

## Controls that exist (keep them)

- **Access:** every Payload collection declares every access rule. Tips and
  selections are `isAdmin` for read: an anonymous `GET /api/tips`,
  `/api/tip-selections` and `/api/invoices` each answer 403 (verified
  2026-11-27 against a production build), and GraphQL is disabled.
- **Disclosure:** the tip detail and the home page read through loaders with
  `overrideAccess` and then pass data through `tipDisclosure`. Other public
  outputs (history, archive, sitemap, page metadata, `llms.txt`) derive their
  data by their own paths and do not all share that one control today.
  **One projection per viewer and point in time, driving detail, history,
  archive, metadata and machine-readable outputs alike, is a condition of the
  paid launch** (SC-024, then SC-008).
- **Immutability:** Postgres triggers (see `docs/DATABASE.md`).
- **Webhooks:** Stripe signature verified on the raw body; 400 on failure;
  claim table plus per-handler idempotency; concurrent replay tested.
- **Cron:** bearer `CRON_SECRET`, constant-time compare, unknown callers get 404.
- **Auth:** better-auth with TOTP 2FA, lockouts, rate-limit policy, common
  password list, session policy.
- **Forms:** Turnstile verified server-side, honeypot, consent written before
  calling Ecomail.
- **Uploads:** validated by bytes; SVG rejected.
- **Documents:** invoices in a separate private R2 bucket, isolation asserted
  in code.
- **Headers:** HSTS, nosniff, frame DENY, referrer policy, permissions policy.
- **Env:** validated at boot; secrets have no defaults.

## Known gaps (must be closed before the phase noted)

| Gap                                                                                                                                                                                                       | Before  | Issue           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --------------- |
| Client identity handling must be hardened for the VPS reverse-proxy setup (details tracked privately)                                                                                                     | Phase A | SC-004          |
| Operational safeguards for fixture scripts (details tracked privately)                                                                                                                                    | Phase A | SC-004          |
| No Content-Security-Policy. Needed before the Stripe Payment Element ships                                                                                                                                | Phase B | SC-012          |
| Paid-content leak paths not yet tested end to end (HTML, RSC payload, `generateMetadata`, OG, sitemap, `llms.txt`, caches) because FULL is not rendered yet. Must be tested in the same PR that adds FULL | Phase B | SC-008 + SC-011 |
| Admin surface hardening review                                                                                                                                                                            | Phase B | SC-012          |

## External e-mail is off

Nothing is sent to an e-mail provider until a reviewed change turns it on.

- The switch is a constant in `src/lib/email/availability.ts`. No environment
  variable, key, launch mode or `NODE_ENV` opens it.
- There is one production sender (`src/lib/auth/email.ts`, built from
  `src/lib/email/sender.ts`) and one production newsletter call
  (`subscribeToEcomail`). Both ask the switch first, before they build a
  message, read a key or build a request, and neither accepts a transport or
  a `fetch` from its caller. Tests that need to see what would be sent build
  their own sender or subscriber, which cannot open the production ones.
- Auth: registration, password reset and verification answer as before, the
  same for known and unknown addresses. The message does not arrive.
- Security notices (password changed, new device, 2FA) are built only after
  the switch. A completed password change or reset answers as done.
- Address change of a verified account: better-auth sends a confirmation to
  the current address (`sendChangeEmailConfirmation`), then a verification to
  the new one; the address changes only when both links are used. While
  e-mail is off neither is sent.
- Contact form: the message would be stored with `notifyError`, never as
  notified. Documents: the sweep issues them and stores the PDF, and leaves
  the delivery state alone. The direct delivery after a payment does not
  yet stop before it builds the message; that needs a change in
  `src/lib/invoicing/delivery.ts` and is tracked separately.
- `source-guard.test.ts` fails if code reaches a provider another way.

To verify on staging: block and log outgoing connections, then use
registration, reset, contact and newsletter, and run the delivery cron. The
log must show no connection to `api.resend.com` or `api2.ecomailapp.cz`.
First show that the log records an attempt, for example with `curl`. A
firewall rule on the server is a possible second layer, decided by the owner.

## Disclosure

This repository is public. Until a vulnerability is fixed and deployed:

- Its specifics (affected files, mechanism, exploit steps, proof of concept)
  are never written in issues, PR titles or descriptions, commit messages,
  code comments or docs. Public text uses neutral wording such as "harden
  client identity handling".
- Details live in the product owner's private tracker (a private repository
  or GitHub private security advisories). Agents hand findings to the owner
  directly, not through the public repo.
- After the fix is deployed, the owner decides what, if anything, is
  published.
- Removing text does not remove it from git history, issue edit history,
  PR diffs or CI logs. Treat anything once pushed as public.

## Rules for agents

- Never log secrets, tokens, full card data, passwords, session ids or full
  webhook payloads. Use `src/lib/billing/redact.ts`.
- Authorization on the server only. A hidden button is not access control.
- No new public route without stating who may call it and how that is
  enforced.
- Any change in `src/lib/billing`, `src/lib/invoicing`, `src/lib/auth`,
  `src/lib/tips/visibility.ts`, `src/app/webhooks`, migrations or access
  rules requires a Codex review before merge.
