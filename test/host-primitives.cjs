// DSH 0.3 publishes the browser components as a set of module factories.
// Collect those factories before materializing them with the test renderer's React.
const modules = new Map([
  ['react', require('react')],
  ['react/jsx-runtime', require('react/jsx-runtime')],
  ['react-dom', require('react-dom')],
  ['@deepseek-ai/dsh-client-store', require('@deepseek-ai/dsh-client-store')],
])
const registrations = []
const browser = typeof window !== 'undefined'
if (!browser) globalThis.window = {}
const previous = window.__ModuleLoader__
try {
  window.__ModuleLoader__ = { load: row => registrations.push(row) }
  require('@deepseek-ai/dsh-client-ui-primitives/client')
} finally {
  if (previous === undefined) delete window.__ModuleLoader__
  else window.__ModuleLoader__ = previous
  if (!browser) delete globalThis.window
}

// The bundled Markdown decoder allocates a scratch element at import time.
// Server-render tests do not use the decoder or render into this document.
if (!browser) globalThis.document = { compatMode: 'CSS1Compat', createElement: () => ({}) }
try {
  for (const { id, chunk, factory } of registrations) {
    modules.set(chunk ? './' + chunk : id, factory(name => {
      if (!modules.has(name)) throw new Error('Missing DSH client module: ' + name)
      return modules.get(name)
    }))
  }
} finally {
  if (!browser) delete globalThis.document
}
const ui = modules.get('@deepseek-ai/dsh-client-ui-primitives')
// Explicit assignments make named exports available to Node's ESM importer.
exports.Button = ui.Button
exports.Menu = ui.Menu
exports.Switch = ui.Switch
exports.Tooltip = ui.Tooltip
exports.useDismissOnOutsidePointer = ui.useDismissOnOutsidePointer
exports.IconDataOutlineRegular = ui.IconDataOutlineRegular
exports.IconChevronDownOutlineRegular = ui.IconChevronDownOutlineRegular
exports.IconLoadingOutlineRegular = ui.IconLoadingOutlineRegular
exports.IconWarningOutlineRegular = ui.IconWarningOutlineRegular
exports.IconSparkleRegular = ui.IconSparkleRegular
