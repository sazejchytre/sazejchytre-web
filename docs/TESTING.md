# Testing

## Suites

| Command               | Files                 | Needs                                                                               | In CI today                             |
| --------------------- | --------------------- | ----------------------------------------------------------------------------------- | --------------------------------------- |
| `pnpm test`           | `src/**/*.test.ts`    | Node type stripping and a Chromium-based browser (see below)                        | yes                                     |
| `pnpm test:db`        | `src/**/*.db-test.ts` | marked local PostgreSQL database with migrations and billing seed                   | **no** (SC-011)                         |
| `pnpm test:stripe`    | `*.stripe-test.ts`    | Stripe **test** keys                                                                | no, manual                              |
| `pnpm test:fakturoid` | `*.fakturoid-test.ts` | `FAKTUROID_LIVE_TEST=1`, `.env.fakturoid-test` and the owner's confirmation (below) | no, manual. **See the safeguard below** |
| Playwright e2e        | none yet              | running app + test DB                                                               | no (SC-011)                             |

**`pnpm test:fakturoid` creates real, permanently numbered accounting
documents.** There is no Fakturoid sandbox, so it may only ever run against the
owner's dedicated test account. `src/lib/accounting/fakturoid/test-account-guard.ts`
refuses every other target. All of this must hold before the contract suite is
even registered:

1. **Opt-in:** `FAKTUROID_LIVE_TEST=1`, which only the script sets.
2. **Dedicated file:** credentials are read only from `.env.fakturoid-test` in
   the repository root (git-ignored), with `util.parseEnv` (Node.js 20.12 or
   later). `FAKTUROID_*` in the environment, and so in `.env` or `app.env`, is
   ignored. Never put test credentials into `.env` or `app.env`.
3. **Declared twice:** that file sets `FAKTUROID_TEST_ACCOUNT_SLUG` equal to its
   `FAKTUROID_SLUG`. When the environment has `ACCOUNTING_PROVIDER=FAKTUROID`,
   the file's slug must differ from the environment's `FAKTUROID_SLUG`.
4. **The owner's confirmation:** `~/.sazejchytre/fakturoid-test-account.confirmed`
   (on Windows `%USERPROFILE%\.sazejchytre\`), outside every checkout, holding
   exactly one line `FAKTUROID_TEST_ACCOUNT_SLUG=<slug>` equal to the slug in
   the dedicated file, and nothing else. Only the owner creates it, after
   checking the test account in Fakturoid. An agent or a script never creates
   or edits it.
5. **The account itself:** one read-only `GET /account.json` first. Its name,
   compared without diacritics or case, must contain `TESTOVACI UCET` as whole
   words, and the account must be a non-VAT payer in CZK.

Any failure is a single failing test listing the reasons (never a credential,
a token or a file's contents), exit code 1, and no request that could create a
document; checks 1 to 4 make no network request at all. On success the suite
first prints the verified slug and account name. The owner creates the test
account, its OAuth application and the confirmation. Running the suite against
it needs the owner's separate authorisation, and every document number it
prints is filed. For ordinary QA keep `ACCOUNTING_PROVIDER=FAKE` (the default)
or the HTTP stub.

## Browser needed by `pnpm test`

The layout tests of the preview route render it in a headless browser and
measure the rendered text: `reflow.test.ts` (reflow from 320px) and
`text-spacing.test.ts` (WCAG 1.4.12). `src/lib/design/browser-harness.ts`
drives the browser. It must be **Google Chrome, Chromium or Microsoft Edge**
(other engines are not supported). No package is added and nothing is
downloaded.

Discovery:

1. `CHROME_BIN`, then `CHROME_PATH`: the full path to the executable. A set
   variable is used as it is; if the file does not exist the tests fail rather
   than fall back to another browser.
2. Otherwise, on Windows, under `%PROGRAMFILES%`, then
   `%PROGRAMFILES(X86)%`, then `%LOCALAPPDATA%`:
   `Google\Chrome\Application\chrome.exe`, then
   `Microsoft\Edge\Application\msedge.exe`.
3. On Linux: `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`,
   `/usr/bin/chromium`, `/usr/bin/chromium-browser`.
4. On macOS: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`.

Without a browser the tests **fail**; they never skip. The GitHub
`ubuntu-latest` runner already has Chrome. For example:

```bash
CHROME_BIN="/usr/bin/chromium" pnpm test
```

On Linux the browser is started with `--no-sandbox`, because CI containers
restrict the namespaces its sandbox needs; the only document it loads is the
one the test builds in memory.

## Running DB tests locally

Use a dedicated PostgreSQL 16 instance bound to loopback. Before provisioning,
check its container ID and published port with `docker inspect` and `docker port`.
Connect over that port and check `current_database()`, `current_user`,
`inet_server_addr()` and `inet_server_port()` against the expected instance.
Docker reports the published host port; SQL reports the container's internal port.
Provision a fresh fixture database and its two roles as described in [DATABASE.md](DATABASE.md#local-fixture-database).

Load the nonfunctional integration values from the CI workflow, use
`NODE_ENV=development` and `ACCOUNTING_PROVIDER=FAKE`. Set `DATABASE_URL` to
the **application** login on the fixture database. In a shell with those values:

```bash
pnpm seed                  # plans and prices required by the DB suites
pnpm test:db
pnpm seed:tips             # optional, for a local sample history
```

The runner checks and holds the target before starting any test worker.
Each DB suite also verifies the target when run individually. Sample tips
keep their `seedMarker` for SC-024's public projection work. Keep fixture
databases and their dumps local.

### Checking and retiring a fixture database

Stop processes using this fixture database. For the owner-run lifecycle test,
keep the application URL in `DATABASE_URL`, set `DISPOSABLE_OWNER_URL` to the
migration owner's URL for the same database, `DISPOSABLE_DROP_DATABASE` to
its exact name, and `DISPOSABLE_MAINTENANCE_DATABASE` to a separate local
control database on the same server. Use an exclusively assigned fixture DB.

```bash
node --import tsx --test src/lib/testing/disposal.integration.ts
```

The check exercises an absent marker and kills a dedicated cleanup process
before commit, then reconnects and compares all trigger states. To discard
the entire database and all fixtures after testing, use the same confirmation
and control database in a one-command owner session:

```bash
DATABASE_URL="$DISPOSABLE_OWNER_URL" pnpm seed:tips:purge
```

Use the same retirement procedure to discard a partially seeded run.
Active connections prevent retirement. Close them and retry. An interruption
before the rename commits leaves the original name intact. After commit, a
surviving database has a unique `sc_retired_` name. The owner can locate it
in `pg_database` by its original, name-bound database comment, verify its
OID and owner, then drop that exact retired database. Start the next run
with a fresh fixture database.

## What must be added before the paid launch (SC-011)

1. CI job `db` with a `postgres:16` service running migrate, auth:migrate,
   seed, `test:db`.
2. Playwright smoke suite against a production build with a seeded test DB:
   - public history renders for an anonymous visitor, losses included;
   - pending tip as anonymous: no selection, odds, stake or rationale in
     HTML **or** in the RSC payload (`?_rsc` / flight data) **or** in
     metadata;
   - same tip as entitled subscriber: FULL rendered;
   - expired subscription: back to LOCKED;
   - sign-up, verify email (captured), sign-in, 2FA enrol, sign-out;
   - newsletter and contact forms with Turnstile test keys;
   - mobile viewport 375 px for the above.
3. Stripe test-mode checklist (SC-010) run by hand and recorded.

## Reporting

Paste the real summary lines (`# tests`, `# pass`, `# fail`, build route
table or error). A check that was not run is reported as "not run" with the
reason.
