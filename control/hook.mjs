// control/hook.mjs
//
// L2 control layer (experimental PoC): intercept DSH module loading and,
// optionally, wrap an exported function — without modifying a single byte of
// the vendored `@deepseek-ai/*` packages.
//
// Load with:
//   NODE_OPTIONS="--import /path/to/control/hook.mjs" node .../dsh/lib/bin.js --version
//
// Env switches:
//   CONTROL_LOG=<path>   append JSONL load records here (default: stderr)
//   CONTROL_WRAP=1       rewrite `@deepseek-ai/dsh-tools` so the shared
//                        `executeToolBatch` export is wrapped (before/after).
//
// Mechanism: Node's ESM loader hooks (`module.registerHooks`, Node >= 22.10,
// stable in 26). The `load` hook receives the final `file://` URL *and* the
// resolved source for every ESM module before it is evaluated, so we can
// (a) time + log the load, and (b) append a self-contained wrapper that
// rebinds the exported function via the module's own live binding.
//
// IMPORTANT: the `load` hook is kept *synchronous*. `registerHooks` supports an
// async load hook, but the ESM loader also performs synchronous loads
// (`loader.loadSync`), and an async load hook is rejected on that path with
// `ERR_INVALID_RETURN_PROPERTY_VALUE` ("source ... got undefined"). A sync hook
// returns `nextLoad()`'s result directly and works on both paths.

import { registerHooks } from 'node:module'
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

const CONTROL_LOG = process.env.CONTROL_LOG ?? ''
const CONTROL_WRAP = process.env.CONTROL_WRAP === '1'

// ---------------------------------------------------------------------------
// Logging: JSONL load records to CONTROL_LOG (or stderr). Wrap events always
// go to stderr so they never inflate the module-load `wc -l` count.
// ---------------------------------------------------------------------------

function loadLine(entry) {
  const line = JSON.stringify(entry) + '\n'
  if (CONTROL_LOG) appendFileSync(CONTROL_LOG, line)
  else process.stderr.write(line)
}

function wrapLine(msg) {
  process.stderr.write(`[control] ${msg}\n`)
}

// Extract "@deepseek-ai/<pkg>" from a file:// URL, or null.
function pkgName(url) {
  const m = /node_modules\/@deepseek-ai\/([^/]+)/.exec(url)
  return m ? `@deepseek-ai/${m[1]}` : null
}

// ---------------------------------------------------------------------------
// Optional wrapping of `executeToolBatch` in @deepseek-ai/dsh-tools.
//
// The minified `lib/shared-*.js` declares `async function executeToolBatch(...)`
// and re-exports it (as the minified name `o`) via a live binding. A function
// declaration is a *mutable* module binding, so appending an assignment at the
// end of that module rebinds every importer of that export — including
// `ToolsService.execute()` in the package index, which is the single chokepoint
// through which every tool batch runs.
// ---------------------------------------------------------------------------

const WRAP_SNIPPET = `
;{ // [control] injected by control/hook.mjs (L2)
  const __ctlOrig = executeToolBatch
  let __ctlCalls = 0
  executeToolBatch = async function (input, pipeline) {
    __ctlCalls += 1
    const n = __ctlCalls
    const t0 = performance.now()
    const calls = (input && Array.isArray(input.calls)) ? input.calls.length : '?'
    process.stderr.write('[control] before executeToolBatch #' + n + ' calls=' + calls + '\\n')
    try {
      const r = await __ctlOrig(input, pipeline)
      process.stderr.write('[control] after  executeToolBatch #' + n + ' ok ' + Math.round(performance.now() - t0) + 'ms\\n')
      return r
    } catch (e) {
      process.stderr.write('[control] after  executeToolBatch #' + n + ' threw ' + (e && e.message) + '\\n')
      throw e
    }
  }
}
`

// ---------------------------------------------------------------------------
// Hooks (both synchronous — required for the loader's sync-load path)
// ---------------------------------------------------------------------------

function resolve(specifier, context, nextResolve) {
  // Pass through untouched: we must never alter resolution or short-circuit,
  // otherwise the process would fail to find modules. We only observe at load.
  return nextResolve(specifier, context)
}

function load(url, context, nextLoad) {
  const name = pkgName(url)
  if (name === null) {
    return nextLoad(url, context)
  }

  const t0 = performance.now()
  const result = nextLoad(url, context)
  const ms = performance.now() - t0

  // The default loader returns `source` as a Buffer/TypedArray (not a string).
  const source = result.source
  const text = typeof source === 'string' ? source : (source ? source.toString('utf8') : '')

  loadLine({
    ts: Date.now(),
    event: 'load',
    name,
    url,
    format: result.format,
    sourceBytes: source ? source.byteLength ?? source.length : 0,
    durationMs: Number(ms.toFixed(3)),
  })

  // Wrap only the defining module of executeToolBatch (not the re-export shims
  // in index.js / pipeline.js, which only mention the string but do not declare
  // the function).
  if (
    CONTROL_WRAP &&
    name === '@deepseek-ai/dsh-tools' &&
    /async function executeToolBatch\s*\(/.test(text)
  ) {
    wrapLine(`wrapping executeToolBatch in ${url} (source appended, 0 vendor bytes changed)`)
    return {
      ...result,
      source: text + WRAP_SNIPPET,
    }
  }

  return result
}

try {
  registerHooks({ resolve, load })
  process.stderr.write(
    `[control] registerHooks installed` +
    (CONTROL_WRAP ? ' ; wrap=ON' : ' ; wrap=OFF') +
    (CONTROL_LOG ? ` ; log=${CONTROL_LOG}` : ' ; log=stderr') + '\n',
  )
} catch (error) {
  // Honest fallback note: registerHooks exists on Node 22.10+/26, but a process
  // may already have a loader registered (only one sync hook set per thread).
  // In that case `--import` of this file cannot take effect; `--experimental-loader`
  // (classic loader) or `module.register` are the legacy alternatives.
  process.stderr.write(`[control] registerHooks FAILED: ${error && error.message}\n`)
}
