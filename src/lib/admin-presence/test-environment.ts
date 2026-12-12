/**
 * The environment check for this folder's database suites
 * (`admin-presence.db-test.ts`, `admin-presence.integration.ts`).
 *
 * Both suites set NODE_ENV to "test" so the hooks apply the production rules.
 * That must never hide the environment they were started in: SC-022's guard
 * (`src/lib/testing/disposable-database.ts`) refuses NODE_ENV=production,
 * and it can only do so if it sees the original value. So each suite, before
 * anything else and before any write:
 *
 *   1. reads the ORIGINAL NODE_ENV and refuses anything but unset, empty,
 *      "test" or "development" (`assertTestEnvironment`): production and
 *      every unknown value, such as "staging", are refused explicitly;
 *   2. verifies and holds the target with `openDisposableDatabase`, which
 *      repeats its own checks against the still-original environment;
 *   3. only then sets NODE_ENV to "test".
 *
 * The same holds under the shared runner (`pnpm test:db`): the runner's own
 * guard refuses production first, and each suite checks again in its own
 * process. Dependency-free: unit-tested under Node's type stripping.
 */

export const ALLOWED_TEST_NODE_ENVS: readonly (string | undefined)[] = [
  undefined,
  '',
  'test',
  'development',
]

export const assertTestEnvironment = (nodeEnv: string | undefined): void => {
  if (!ALLOWED_TEST_NODE_ENVS.includes(nodeEnv)) {
    throw new Error(
      `Refusing to run the database suite with NODE_ENV=${JSON.stringify(nodeEnv)}: only unset, "test" or "development" is accepted.`,
    )
  }
}
