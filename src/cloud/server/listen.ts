import { once } from 'node:events'
import type { Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'

// https://fetch.spec.whatwg.org/#port-blocking — local browser origins also require ports >= 1024.
const blockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

/** Choose a usable loopback origin before publishing it, without probing or replaying requests. */
export async function listenHttp(server: HttpServer | HttpsServer, host: string, port: number): Promise<AddressInfo> {
  const automatic = port === 0 && ['127.0.0.1', '::1', 'localhost'].includes(host)
  for (let attempt = 0; attempt < (automatic ? 8 : 1); attempt++) {
    server.listen(port, host)
    await once(server, 'listening')
    const address = server.address()
    if (address && typeof address !== 'string' &&
        (!automatic || (address.port >= 1024 && !blockedPorts.has(address.port)))) return address
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
  throw new Error('本机服务没有可用端口')
}
