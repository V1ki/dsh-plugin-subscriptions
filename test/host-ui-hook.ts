import { registerHooks } from 'node:module'

// In the compiled test tree, use the same client factories as the browser fixtures.
registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier === '@deepseek-ai/dsh-client-ui-primitives'
    ? { url: new URL('../../test/host-primitives.cjs', import.meta.url).href, shortCircuit: true }
    : nextResolve(specifier, context)
} })
