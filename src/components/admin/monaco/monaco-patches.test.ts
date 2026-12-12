/**
 * The two patches behind the admin code editor (R26) are installed, and do
 * what they are for. Runs in CI after `pnpm install --frozen-lockfile`, so it
 * checks the files that install really produced, not the patch files.
 *
 *   - `@payloadcms/ui`: its private Monaco loader has no CDN address and asks
 *     the app's LocalMonacoProvider, with no remote fallback.
 *   - `monaco-editor`: its HTML sanitiser is the installed DOMPurify, and the
 *     copy Monaco vendors is gone.
 *
 * The last test exercises the sanitiser Monaco really imports, found by
 * following Monaco's own import line, on the reassembly case fixed in
 * DOMPurify 3.5.0 (GHSA-hrxw-jjj6-2g2j). With the vendored 3.4.8 it fails.
 *
 * Nothing here needs the network or a database. Maintenance: patches/README.md.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../../../', import.meta.url))

/** The real directory of a package the app depends on directly. */
const installed = (name: string): string =>
  fs.realpathSync(path.join(root, 'node_modules', ...name.split('/')))

const manifest = (dir: string): { version: string } =>
  JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
    version: string
  }

const filesUnder = (dir: string, extension: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => path.join(entry.parentPath, entry.name))

const read = (file: string): string => fs.readFileSync(file, 'utf8')

const PAYLOAD_UI_VERSION = '3.90.2'
const MONACO_VERSION = '0.56.0'

describe('the versions the patches were written for', () => {
  it('are the installed ones', () => {
    assert.equal(
      manifest(installed('@payloadcms/ui')).version,
      PAYLOAD_UI_VERSION,
    )
    assert.equal(manifest(installed('monaco-editor')).version, MONACO_VERSION)
  })

  it('are the ones the manifest and the workspace name', () => {
    const app = JSON.parse(read(path.join(root, 'package.json'))) as {
      dependencies: Record<string, string>
    }
    const workspace = read(path.join(root, 'pnpm-workspace.yaml'))

    assert.equal(app.dependencies['@payloadcms/ui'], PAYLOAD_UI_VERSION)
    assert.equal(app.dependencies['monaco-editor'], MONACO_VERSION)
    assert.match(
      workspace,
      /^ {2}'@payloadcms\/ui@3\.90\.2': patches\/@payloadcms__ui@3\.90\.2\.patch$/mu,
    )
    assert.match(
      workspace,
      /^ {2}monaco-editor@0\.56\.0: patches\/monaco-editor@0\.56\.0\.patch$/mu,
    )
  })
})

describe("Payload's Monaco loader", () => {
  const dist = path.join(installed('@payloadcms/ui'), 'dist')

  it('holds no CDN address anywhere', () => {
    const withCdn = filesUnder(dist, '.js').filter((file) =>
      /cdn\.jsdelivr\.net|monaco-editor@\d/u.test(read(file)),
    )

    assert.deepEqual(withCdn, [])
  })

  it('asks the app for Monaco and fails closed without it', () => {
    // The loader's own deprecation notice marks the file that bundles it.
    const loaders = filesUnder(dist, '.js').filter((file) =>
      read(file).includes('You are using deprecated way of configuration.'),
    )

    assert.equal(loaders.length, 1, 'expected one bundled copy of the loader')

    const source = read(loaders[0] ?? '')

    assert.ok(source.includes('paths:{vs:"/_monaco-remote-copy-disabled"}'))
    assert.ok(
      source.includes(
        '(typeof window.__sazejchytreLocalMonaco=="function"?window.__sazejchytreLocalMonaco():Promise.reject(new Error("Monaco: no local copy, no remote fallback")))',
      ),
    )
  })
})

describe("Monaco's HTML sanitiser", () => {
  const monaco = installed('monaco-editor')
  const domSanitize = path.join(monaco, 'esm/vs/base/browser/domSanitize.js')

  /** The module Monaco's sanitiser really imports, resolved as a bundler would. */
  const sanitiserModule = (): string => {
    const specifier = /^import purify from '([^']+)';$/mu.exec(
      read(domSanitize),
    )?.[1]

    assert.ok(specifier, 'domSanitize.js no longer imports purify')

    if (specifier.startsWith('.')) {
      return path.resolve(path.dirname(domSanitize), specifier)
    }

    const entry = createRequire(domSanitize).resolve(specifier)
    const packageDir = entry.slice(
      0,
      entry.lastIndexOf(`${path.sep}dist${path.sep}`),
    )
    const exports = (
      JSON.parse(read(path.join(packageDir, 'package.json'))) as {
        exports: { '.': { import: { default: string } } }
      }
    ).exports['.'].import.default

    return path.join(packageDir, exports)
  }

  it('is the installed dompurify, and the vendored copy is gone', () => {
    assert.match(read(domSanitize), /^import purify from 'dompurify';$/mu)
    assert.equal(
      fs.existsSync(
        path.join(monaco, 'esm/vs/base/browser/dompurify/dompurify.js'),
      ),
      false,
    )

    const resolved = sanitiserModule()
    const packageDir = resolved.slice(
      0,
      resolved.lastIndexOf(`${path.sep}dist${path.sep}`),
    )
    const [major = 0, minor = 0] = manifest(packageDir)
      .version.split('.')
      .map(Number)

    assert.ok(major > 3 || (major === 3 && minor >= 5), 'DOMPurify below 3.5.0')
  })

  it('is the only DOMPurify in Monaco', () => {
    const copies = filesUnder(path.join(monaco, 'esm'), '.js').filter((file) =>
      read(file).includes('createDOMPurify'),
    )

    assert.deepEqual(copies, [])
  })

  it('keeps a split template expression from reassembling (GHSA-hrxw-jjj6-2g2j)', async () => {
    // A DOM for DOMPurify, from a package already installed for Lexical, so
    // this check adds no dependency: @payloadcms/richtext-lexical ->
    // @lexical/headless -> happy-dom (pinned by the override in
    // pnpm-workspace.yaml). Its parser is not a browser's, so the browser
    // check of the same case is part of the runtime evidence (R26).
    const fromLexical = createRequire(
      createRequire(path.join(root, 'package.json')).resolve(
        '@payloadcms/richtext-lexical',
      ),
    )
    const happyDom = createRequire(
      fromLexical.resolve('@lexical/headless'),
    ).resolve('happy-dom')
    const { Window } = (await import(pathToFileURL(happyDom).href)) as {
      Window: new () => { document: Document; close: () => Promise<void> }
    }
    const window = new Window()
    const purify = (
      (await import(pathToFileURL(sanitiserModule()).href)) as {
        default: (window: unknown) => {
          sanitize: (dirty: string, config?: Record<string, unknown>) => string
        }
      }
    ).default(window)

    const reparsed = (html: string): string => {
      const element = window.document.createElement('div')

      element.innerHTML = html

      return element.textContent ?? ''
    }

    try {
      // The shape from the advisory, with a harmless expression.
      const clean = purify.sanitize('<form><div>{</form><form>{1+1}</form>}', {
        SAFE_FOR_TEMPLATES: true,
      })

      assert.doesNotMatch(reparsed(clean), /\{\{|\}\}/u)

      // And the sanitiser still does its everyday work.
      assert.doesNotMatch(
        purify.sanitize('<img src="x" onerror="alert(1)">'),
        /onerror/u,
      )
      assert.doesNotMatch(
        purify.sanitize('<a href="javascript:alert(1)">x</a>'),
        /javascript:/u,
      )
    } finally {
      await window.close()
    }
  })
})
