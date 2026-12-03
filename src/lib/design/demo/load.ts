/**
 * The one door to the demonstration dataset, and it is locked in production.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * HOW THE LOCK WORKS
 *
 * `process.env.NODE_ENV` is written out in full on purpose: Next replaces
 * that exact member expression with a string literal when it compiles, so in
 * a production build the condition below reads `"production" ===
 * "development"`. The bundler evaluates it, drops the branch, and never
 * follows the `import()` inside it, so the fixture module is not compiled
 * into the build at all. That is a property of the build output, which is
 * why it is proven on the build output: `artifact.build-test.ts` runs after
 * `next build` and searches every emitted file for the fixture's strings.
 *
 * The preview route is also gated to development (`preview-gate.ts`), so a
 * production request never reaches this function; this lock is the second,
 * independent layer, and the one that keeps the data out of the bundle.
 *
 * Only the preview route may import this module (`isolation.test.ts`).
 */
import type { DemoDataset } from './types.ts'

export const loadDemoDataset = async (): Promise<DemoDataset | null> => {
  if (process.env.NODE_ENV === 'development') {
    const { DEMO_DATASET } = await import('./fixture.ts')

    return DEMO_DATASET
  }

  return null
}
