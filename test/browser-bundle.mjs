import { build } from 'rolldown'
import { fileURLToPath } from 'node:url'

export function browserBundle(input) {
  return build({
    input,
    plugins: [{
      name: 'dsh-test-client',
      resolveId(id) {
        return id === '@deepseek-ai/dsh-client-ui-primitives'
          ? fileURLToPath(new URL('./host-primitives.cjs', import.meta.url))
          : null
      },
    }],
    transform: { define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' } },
    output: { format: 'iife' }, write: false,
  })
}
