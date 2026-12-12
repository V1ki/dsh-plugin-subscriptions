import { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'

/** Exercise the OAuth loopback HTTP handler without opening sockets. */
export function mockOAuthLoopback(t: TestContext) {
  const addresses = new Map<Server, AddressInfo>()
  const servers = new Map<number, Server>()
  let nextPort = 8122
  t.mock.method(Server.prototype, 'listen', function (this: Server, requested: number, host: string, onReady: () => void) {
    assert.ok(host === '127.0.0.1' || host === '::1')
    const port = requested || ++nextPort
    addresses.set(this, { address: host, family: host === '::1' ? 'IPv6' : 'IPv4', port })
    servers.set(port, this)
    queueMicrotask(onReady)
    return this
  })
  t.mock.method(Server.prototype, 'address', function (this: Server) { return addresses.get(this) ?? null })
  return (url: URL) => {
    const server = servers.get(Number(url.port))
    assert.ok(server)
    let status = 0
    server.emit('request', { url: url.pathname + url.search }, {
      writeHead(code: number) { status = code },
      end() {},
    })
    return status
  }
}
