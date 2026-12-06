# Patches of installed packages

pnpm applies these on every install (`patchedDependencies` in
`pnpm-workspace.yaml`). Both exist for one reason: the admin code editor
(Payload's `json` and `code` fields, Monaco) must run code from this origin
only, under the enforced admin Content-Security-Policy (SC-012), with a
DOMPurify at or above the 3.5.0 floor (owner decision R26).

| Patch                          | Package and version     | What it changes                                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@payloadcms__ui@3.90.2.patch` | `@payloadcms/ui` 3.90.2 | `dist/exports/client/chunk-2GZJJKQF.js` bundles a private copy of `@monaco-editor/loader`. Its default path (`cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/vs`) becomes `/_monaco-remote-copy-disabled`, and the branch that injects `loader.js` from that path calls `window.__sazejchytreLocalMonaco()` instead, or rejects. |
| `monaco-editor@0.56.0.patch`   | `monaco-editor` 0.56.0  | `esm/vs/base/browser/domSanitize.js` imports `dompurify` (Monaco's own declared dependency, held at `^3.5.0` by the override in `pnpm-workspace.yaml`) instead of `./dompurify/dompurify.js`, and that vendored copy (DOMPurify 3.4.8) is deleted.                                                                              |

The app side is `src/components/admin/monaco/`: `LocalMonacoProvider`
registers `window.__sazejchytreLocalMonaco` in the admin layout, and
`local-monaco.ts` loads the bundled Monaco and its two workers from this
origin. There is no remote fallback: without the provider the editor shows
its error state.

## What guards them

- **Install.** Each patch is keyed to an exact version. If `@payloadcms/ui` or
  `monaco-editor` moves to another version, `pnpm install` stops with an
  unused-patch error; if the patched file changed within the same version, the
  patch does not apply and the install stops. `pnpm-lock.yaml` records a hash
  of each patch: a patch file edited without running `pnpm install` makes the
  frozen install in CI stop (`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`).
- **CI.** `src/components/admin/monaco/monaco-patches.test.ts` runs in
  `pnpm test` after the frozen install and checks the installed files, not the
  patch files: the pinned versions, no CDN address anywhere in
  `@payloadcms/ui/dist`, the fail-closed loader, Monaco's sanitiser import and
  the missing vendored copy, and the behaviour of the sanitiser Monaco
  really imports on the case fixed in DOMPurify 3.5.0 (GHSA-hrxw-jjj6-2g2j).

## A local install that says "Already up to date"

pnpm 11 skips the install when it thinks nothing changed (optimistic repeat
install). Right after creating or editing a patch with `pnpm patch-commit`,
`pnpm install` can report "Already up to date" and leave the old files in
`node_modules`. Over an existing `node_modules` this also happens with
`--frozen-lockfile`, which then does not compare the patch hashes either.
Force a full check once:

```bash
pnpm install --config.optimistic-repeat-install=false
```

A fresh clone and CI install from an empty `node_modules`
and always apply the patches. If in doubt, run the test above: it fails on an
unpatched `node_modules`.

## Upgrading Payload or Monaco

1. Do not bump either package without redoing its patch.
2. `pnpm patch @payloadcms/ui@<new>` and find the bundled loader (search
   `dist/exports/client/` for `You are using deprecated way of configuration.`;
   the chunk name changes between releases). Apply the same two edits, then
   `pnpm patch-commit <dir>` and rename the `patchedDependencies` key.
3. For Monaco, check whether the new release still vendors DOMPurify
   (`esm/vs/base/browser/dompurify/`) and which version. Patch it the same way
   if it is below the floor.
4. Update the versions in `monaco-patches.test.ts`, install with the command
   above, run `pnpm test` and `pnpm build`, and repeat the browser check from
   the PR (editor mounts, workers from this origin, no request elsewhere, CSP
   without violations).

## Removing them

- **`@payloadcms/ui` patch:** remove it once Payload lets the app hand its
  code editor a locally bundled Monaco (or no longer loads one from a CDN by
  default). Then delete the patch, its `patchedDependencies` entry, the
  provider entry in `payload.config.ts` and `LocalMonacoProvider.tsx`, and
  configure Payload the supported way instead.
- **`monaco-editor` patch:** remove it once a Monaco release vendors DOMPurify
  3.5.0 or later (or imports it as a normal dependency). Then upgrade to that
  release under the steps above and drop the `dompurify` override's Monaco
  remark if nothing else needs it.
- **The `languages.json` shim in `local-monaco.ts`:** remove it once
  Payload's JSON field uses Monaco's current `monaco.json` namespace, or once
  Payload and Monaco are on matching versions again.

When both patches are gone, also delete this file and the test.
