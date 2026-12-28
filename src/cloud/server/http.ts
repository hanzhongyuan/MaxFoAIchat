import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { once } from 'node:events'
import { isIP, type AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import {
  errorCode, errorStatus, isRecord, parseRequest, validToken, type Cloud,
} from './protocol.ts'

export interface ListenOptions {
  host?: string
  port?: number
  /** Non-loopback requires either TLS here or explicit private reverse proxy mode. */
  tls?: { key: Buffer, cert: Buffer }
  behindProxy?: boolean
  maxBodyBytes?: number
  maxConnections?: number
  heartbeatMs?: number
  /** Deadline for receiving the first frame and completing session lookup. */
  watchAuthTimeoutMs?: number
  maxPendingRequests?: number
}

export interface CloudListener {
  url: string
  close: () => Promise<void>
  stats: () => {
    connections: number, pending: number, requests: number, failures: number,
    receivedBytes: number, sentBytes: number,
  }
}

function tokenOf(req: IncomingMessage) {
  const header = req.headers.authorization
  if (!header) return
  const token = /^Bearer (.+)$/i.exec(header)?.[1]
  if (!validToken(token)) throw new Error('CLOUD_UNAUTHORIZED')
  return token
}

/** A bounded per-listener limit complements the persistent destination and
 * challenge limits. Trust only the nearest hop from the configured private
 * proxy, never a client-supplied address on a directly exposed listener. */
function emailLimits(behindProxy: boolean) {
  const clients = new Map<string, {send: number, verify: number}>()
  let until = 0
  return (req: IncomingMessage, action: string) => {
    const send = action === 'auth.emailRequest'
    if (!send && action !== 'auth.emailConfirm' && action !== 'auth.resetByEmail' && action !== 'auth.bindEmail') return
    const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const privatePeer = /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|f[cd][0-9a-f]{2}:)/i.test(peer)
    const chain = req.headers['x-forwarded-for']
    const nearest = behindProxy && privatePeer && typeof chain === 'string' ? chain.split(',').at(-1)?.trim() : ''
    const key = nearest && isIP(nearest) ? nearest : peer
    const now = Date.now()
    if (now >= until) { clients.clear(); until = now + 60_000 }
    let count = clients.get(key)
    if (!count) {
      if (clients.size >= 4096) throw new Error('AUTH_RATE_LIMITED')
      count = {send: 0, verify: 0}
      clients.set(key, count)
    }
    if (send ? ++count.send > 30 : ++count.verify > 90) throw new Error('AUTH_RATE_LIMITED')
  }
}

async function readBody(req: IncomingMessage, max: number) {
  const mime = req.headers['content-type']?.split(';')[0].trim().toLowerCase()
  if (mime !== 'application/json' || req.headers['content-encoding']) throw new Error('CLOUD_CONTENT_TYPE')
  if (Number(req.headers['content-length']) > max) throw new Error('CLOUD_TOO_LARGE')
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > max) throw new Error('CLOUD_TOO_LARGE')
    chunks.push(chunk)
  }
  try {
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    return { ...parseRequest(JSON.parse(body)), bytes }
  } catch {
    throw new Error('CLOUD_INVALID_REQUEST')
  }
}

interface Peer {
  socket: WebSocket
  token: string
  accountId: string
  deviceId: string
  pending: boolean
  changed: boolean
}

/** A socket can only request wake-ups for its own authenticated account. */
function attachEvents(cloud: Cloud, sockets: WebSocketServer, heartbeatMs: number, authTimeoutMs: number) {
  const byAccount = new Map<string, Set<Peer>>()
  const outstanding = new WeakSet<WebSocket>()
  const queued = new Set<Peer>()
  const checkingByAccount = new Map<string, number>()
  let rechecking = 0
  async function refresh(peer: Peer) {
    peer.pending = true
    try {
      const session = await cloud.authenticate(peer.token)
      if (session.accountId !== peer.accountId || session.deviceId !== peer.deviceId) {
        throw new Error('CLOUD_UNAUTHORIZED')
      }
      if (stopped || recheckRequired.has(peer)) return
      if (session.trusted === false) { peer.changed = false; return }
      if (peer.socket.readyState !== WebSocket.OPEN) return
      if (peer.changed) {
        if (peer.socket.bufferedAmount > 32768) return peer.socket.close(1013)
        peer.changed = false
        peer.socket.send('{"type":"changed"}')
      }
    } catch (error) {
      peer.socket.close(errorCode(error).startsWith('AUTH_') || errorCode(error) === 'CLOUD_UNAUTHORIZED' ? 1008 : 1013)
    } finally {
      peer.pending = false
      if (recheckRequired.delete(peer) && !stopped && peer.socket.readyState === WebSocket.OPEN) queued.add(peer)
    }
  }

  const recheckRequired = new WeakSet<Peer>()
  let scheduled: ReturnType<typeof setImmediate> | undefined
  let stopped = false

  // Even a full-account heartbeat must leave room for revocation, receipt and
  // delivery requests. Multiple wake-ups for the same peer collapse to one.
  function pump() {
    if (stopped || scheduled) return
    for (const peer of queued) {
      if (rechecking >= 8) break
      // Leave two slots available when one account has many slow devices.
      const active = checkingByAccount.get(peer.accountId) ?? 0
      if (active >= 6) continue
      queued.delete(peer)
      if (peer.socket.readyState !== WebSocket.OPEN) continue
      rechecking++
      checkingByAccount.set(peer.accountId, active + 1)
      void refresh(peer).finally(() => {
        const left = checkingByAccount.get(peer.accountId)! - 1
        if (left) checkingByAccount.set(peer.accountId, left)
        else checkingByAccount.delete(peer.accountId)
        rechecking--
        pump()
      })
    }
  }

  const stopListening = cloud.subscribe((ids, kind) => {
    if (stopped) return
    for (const id of ids) {
      for (const peer of byAccount.get(id) ?? []) {
        // Only append to an existing wake. A heartbeat may have read the
        // session before the first change, and untyped events can revoke it.
        if (!peer.pending) queued.add(peer)
        else if (!peer.changed || kind !== 'message') recheckRequired.add(peer)
        peer.changed = true
      }
    }
    if (queued.size && !scheduled) {
      scheduled = setImmediate(() => {
        scheduled = undefined
        pump()
      })
    }
  })
  const unsubscribe = () => {
    stopped = true
    if (scheduled) clearImmediate(scheduled)
    stopListening()
  }
  sockets.on('connection', socket => {
    let started = false
    let peer: Peer | undefined
    // A delayed first frame or session lookup is not proof of revocation.
    const timeout = setTimeout(() => socket.close(1013), authTimeoutMs)
    timeout.unref()
    socket.on('pong', () => outstanding.delete(socket))
    socket.on('error', () => socket.terminate())
    socket.on('close', () => {
      clearTimeout(timeout)
      if (!peer) return
      queued.delete(peer)
      const group = byAccount.get(peer.accountId)
      group?.delete(peer)
      if (!group?.size) byAccount.delete(peer.accountId)
    })
    socket.on('message', async (raw, binary) => {
      if (started || binary) return socket.close(1008)
      started = true
      try {
        const auth: unknown = JSON.parse(raw.toString())
        if (!isRecord(auth) || !validToken(auth.token) || Object.keys(auth).length !== 1) return socket.close(1008)
        const {accountId, deviceId} = await cloud.authenticate(auth.token)
        if (socket.readyState !== WebSocket.OPEN) return
        clearTimeout(timeout)
        peer = { socket, token: auth.token, accountId, deviceId, pending: false, changed: false }
        const group = byAccount.get(accountId) ?? new Set<Peer>()
        group.add(peer)
        byAccount.set(accountId, group)
        socket.send('{"type":"ready"}')
      } catch (error) {
        const code = errorCode(error)
        socket.close(error instanceof SyntaxError || code.startsWith('AUTH_') || code === 'CLOUD_UNAUTHORIZED' ? 1008 : 1013)
      }
    })
  })
  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      if (outstanding.has(socket)) { socket.terminate(); continue }
      if (socket.readyState === WebSocket.OPEN) {
        outstanding.add(socket)
        socket.ping()
      }
    }
    for (const group of byAccount.values()) for (const peer of group) if (!peer.pending) queued.add(peer)
    pump()
  }, heartbeatMs)
  heartbeat.unref()
  return () => {
    clearInterval(heartbeat)
    unsubscribe()
    queued.clear()
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
  }
}

export async function listenCloud(cloud: Cloud & { isPaused?: () => boolean },
  options: ListenOptions = {}): Promise<CloudListener> {
  const { host = '127.0.0.1', port = 3788, maxConnections = 2048,
    maxBodyBytes = 8 << 20, maxPendingRequests = 128 } = options
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !options.tls && !options.behindProxy) {
    throw new Error('CLOUD_TLS_REQUIRED')
  }
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false })
  const checkEmailRate = emailLimits(options.behindProxy === true)
  const stopEvents = attachEvents(cloud, sockets, options.heartbeatMs ?? 30_000, options.watchAuthTimeoutMs ?? 15_000)
  const counts = {pending: 0, requests: 0, failures: 0, receivedBytes: 0, sentBytes: 0}
  let closing = false
  function reply(res: ServerResponse, status: number, payload: unknown) {
    if (res.destroyed || res.headersSent) return
    const json = JSON.stringify(payload)
    counts.sentBytes += Buffer.byteLength(json)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    })
    res.end(json)
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    counts.requests++
    counts.pending++
    try {
      if (closing || counts.pending > maxPendingRequests) throw new Error('CLOUD_BUSY')
      if (req.headers.origin !== undefined) throw new Error('CLOUD_FORBIDDEN')
      if (req.method === 'GET' && req.url === '/healthz') {
        if (cloud.isPaused?.()) throw new Error('CLOUD_UNAVAILABLE')
        return reply(res, 200, {ok: true})
      }
      if (req.method !== 'POST' || req.url !== '/api/cloud') throw new Error('CLOUD_NOT_FOUND')
      const token = tokenOf(req)
      const body = await readBody(req, maxBodyBytes)
      counts.receivedBytes += body.bytes
      checkEmailRate(req, body.action)
      const data = await cloud.call(body.action, body.input, token)
      reply(res, 200, {data: data ?? null})
    } catch (error) {
      counts.failures++
      if (!req.complete) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      const code = errorCode(error)
      reply(res, errorStatus(code), {error: code})
    } finally { counts.pending-- }
  }

  const server = options.tls ? createTlsServer(options.tls, handle) : createServer(handle)
  server.requestTimeout = 30_000
  server.headersTimeout = 10_000
  server.maxConnections = maxConnections
  server.on('upgrade', (req, socket, head) => {
    if (closing || req.headers.origin !== undefined || req.url !== '/api/events' ||
      req.headers.authorization || req.headers['sec-websocket-protocol'] || sockets.clients.size >= maxConnections) {
      return socket.destroy()
    }
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws, req))
  })
  try {
    server.listen(port, host)
    await once(server, 'listening')
  } catch (error) {
    stopEvents()
    throw error
  }
  const address = server.address() as AddressInfo
  const name = address.family === 'IPv6' ? '[' + address.address + ']' : address.address
  const url = (options.tls ? 'https://' : 'http://') + name + ':' + address.port
  let stopped: Promise<void> | undefined
  return {
    url,
    stats: () => ({ ...counts, connections: sockets.clients.size }),
    close() {
      return stopped ??= new Promise<void>(resolve => {
        closing = true
        stopEvents()
        server.close(() => resolve())
        server.closeIdleConnections()
      })
    },
  }
}
