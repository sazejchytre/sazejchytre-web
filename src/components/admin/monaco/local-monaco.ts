/**
 * The Monaco bundled with the app, and its workers as same-origin module
 * workers. Imported only by `LocalMonacoProvider`, in the browser, when an
 * editor asks for Monaco.
 *
 * Its HTML sanitiser is the installed `dompurify` (3.5.x), not the copy
 * Monaco vendors: see `patches/monaco-editor@0.56.0.patch`.
 */
import * as monaco from 'monaco-editor'

const workerFor = (label: string): Worker =>
  label === 'json'
    ? new Worker(new URL('./json.worker.ts', import.meta.url), {
        type: 'module',
        name: 'monaco-json',
      })
    : new Worker(new URL('./editor.worker.ts', import.meta.url), {
        type: 'module',
        name: 'monaco-editor',
      })

self.MonacoEnvironment = {
  getWorker: (_workerId: string, label: string) => workerFor(label),
}

/**
 * Payload's JSON field (with `jsonSchema`) still calls
 * `monaco.languages.json.jsonDefaults`. Monaco 0.56 moved that namespace to the
 * top level (`monaco.json`), and the old path is undefined at runtime: the
 * field then throws and the whole document view fails. Point the old path at
 * the new namespace. Remove together with the patches once Payload and Monaco
 * agree again (`patches/README.md`).
 */
const languages = monaco.languages as unknown as Record<string, unknown>
languages.json ??= monaco.json

export { monaco }
