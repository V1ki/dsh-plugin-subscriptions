import { Server } from 'node:http'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'

/** Exercise the loopback HTTP handler on hosts that sandbox socket creation. */
export function mockGoogleLoopback(t: TestContext) {
  let server: Server | undefined
  let port = 8122
  t.mock.method(Server.prototype, 'listen', function (this: Server, requested: number, host: string, onReady: () => void) {
    assert.equal(requested, 0)
    assert.equal(host, '127.0.0.1')
    server = this
    port++
    queueMicrotask(onReady)
    return this
  })
  t.mock.method(Server.prototype, 'address', () => ({ address: '127.0.0.1', family: 'IPv4', port }))
  return (url: URL) => {
    assert.ok(server)
    let status = 0
    server.emit('request', { url: url.pathname + url.search }, {
      writeHead(code: number) { status = code },
      end() {},
    })
    return status
  }
}
