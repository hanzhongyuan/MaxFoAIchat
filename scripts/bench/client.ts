import { randomUUID } from 'node:crypto'
import { Agent, request } from 'node:http'
import type { Socket } from 'node:net'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createCloud, listenCloud, type Cloud, type CloudListener, type Input, type Session } from '../../src/cloud/index.ts'
import type { ConversationView } from '../../src/cloud/chat/index.ts'
import { Metrics, now, parallel, TimedStore, verify } from './metrics.ts'
import type { Options } from './plan.ts'
import type { BenchProcess } from './process.ts'

export interface Device extends Session {
  token: string
  challenge?: string
}
export interface Actor {
  a: Device
  b: Device
  privateRoom: ConversationView
  domain: ConversationView
}
export interface Group {
  room: ConversationView
  actors: Actor[]
}

/** No external URL, environment proxy, redirect, user account or saved token. */
export class Client {
  readonly signal?: AbortSignal
  readonly #cloud?: Cloud
  readonly #store: TimedStore | BenchProcess
  readonly #http: Agent
  readonly #idle = new WeakMap<Socket, number>()
  readonly #sockets = new Map<string, WebSocket>()
  readonly #devices = new Set<string>()
  readonly #options: Options
  #listener?: CloudListener
  #unsubscribe?: () => void
  #port?: number

  constructor(store: TimedStore | BenchProcess, opts: Options, objectRoot: string) {
    this.#store = store
    const cloudOptions = { files: { objectRoot }, allowTestMessages: true }
    if (store instanceof TimedStore) this.#cloud = createCloud(store, cloudOptions)
    else {
      verify(opts.loopback, 'LOOPBACK_REQUIRED')
      this.#port = store.ready.port
      this.signal = store.signal
      this.signal.addEventListener('abort', this.#stopSockets, { once: true })
    }
    this.#options = opts
    // Retire idle sockets before the loopback server's five-second keepalive.
    // Active request deadlines still use AbortSignal below. Never retry writes.
    this.#http = new Agent({ keepAlive: true, maxSockets: opts.concurrency, timeout: 4_000 })
    this.#http.on('free', (socket: Socket) => this.#idle.set(socket, now()))
  }
  get metrics() { return this.#store.metrics }
  stats() { return this.#store instanceof TimedStore ? this.#listener?.stats() : this.#store.stats() }
  get devices() { return this.#devices.size }

  async open() {
    if (!this.#cloud) return
    if (this.#options.loopback === true) {
      this.#listener = await listenCloud(this.#cloud, { host: '127.0.0.1', port: 0 })
      const url = new URL(this.#listener.url)
      verify(url.hostname === '127.0.0.1', 'LOOPBACK_REQUIRED')
      this.#port = Number(url.port)
    } else {
      this.#unsubscribe = this.#cloud.subscribe(ids => this.metrics.add('notifiedAccounts', ids.length))
    }
  }

  async connect(device: Device) {
    this.signal?.throwIfAborted()
    const started = now()
    if (!this.#port) {
      const session = await this.#cloud!.authenticate(device.token)
      verify(session.trusted && device.accountId === session.accountId, 'DEVICE_TRUST')
    } else {
      const socket = new WebSocket('ws://127.0.0.1:' + this.#port + '/api/events', {
        followRedirects: false, perMessageDeflate: false, maxPayload: 1024, handshakeTimeout: 15000,
      })
      this.#sockets.set(device.token, socket)
      await new Promise<void>((resolve, reject) => {
        let ready = false
        const timeout = setTimeout(() => {
          socket.terminate()
          reject(new Error('BENCH_SOCKET_TIMEOUT'))
        }, 20000)
        socket.on('error', () => socket.terminate())
        socket.once('open', () => socket.send(JSON.stringify({ token: device.token })))
        socket.on('message', raw => {
          const msg = raw.toString()
          if (msg === '{"type":"ready"}') {
            clearTimeout(timeout)
            ready = true
            resolve()
          } else if (msg === '{"type":"changed"}') this.metrics.add('socketWakeups')
          else this.metrics.fail('socket', new Error('BENCH_UNEXPECTED_FRAME'))
        })
        socket.on('close', () => {
          clearTimeout(timeout)
          if (this.#sockets.get(device.token) !== socket) return
          this.#sockets.delete(device.token)
          this.#devices.delete(device.token)
          if (!ready) reject(new Error('BENCH_SOCKET_NOT_READY'))
          else this.metrics.fail('socket', new Error('BENCH_SOCKET_LOST'))
        })
      })
    }
    this.#devices.add(device.token)
    this.metrics.sample('connect', now() - started)
  }

  disconnect(device: Device) {
    this.#devices.delete(device.token)
    const active = this.#sockets.get(device.token)
    this.#sockets.delete(device.token)
    active?.terminate()
  }

  readonly #stopSockets = () => {
    for (const socket of this.#sockets.values()) socket.terminate()
  }

  async close() {
    this.signal?.removeEventListener('abort', this.#stopSockets)
    this.#unsubscribe?.()
    const sockets = [...this.#sockets.values()]
    this.#sockets.clear()
    this.#devices.clear()
    for (const socket of sockets) socket.terminate()
    this.#http.destroy()
    await this.#listener?.close()
  }

  #post(action: string, body: string, token?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let idleMs: number | undefined
      let reported = false
      const onTransportError = (error: Error) => {
        if (!reported) this.metrics.transport(action, req.reusedSocket, idleMs)
        reported = true
        reject(error)
      }
      const deadline = AbortSignal.timeout(60_000)
      const req = request({
        hostname: '127.0.0.1', port: this.#port, path: '/api/cloud', method: 'POST', agent: this.#http,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        signal: this.signal ? AbortSignal.any([this.signal, deadline]) : deadline,
      }, res => {
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > 16 * 1024 ** 2) res.destroy(new Error('BENCH_RESPONSE_TOO_LARGE'))
          else chunks.push(chunk)
        })
        res.on('error', onTransportError)
        res.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            this.metrics.transfer(0, bytes)
            if (res.statusCode !== 200) return reject(new Error(data.error))
            resolve(data.data)
          } catch (error) { reject(error) }
        })
      })
      req.once('socket', socket => {
        const last = this.#idle.get(socket)
        if (last !== undefined && req.reusedSocket) idleMs = now() - last
        this.#idle.delete(socket)
      })
      req.on('error', onTransportError)
      req.end(body)
    })
  }

  async call<T>(action: string, input: Input, actor?: Device): Promise<T> {
    const m = this.metrics
    return m.rpc(() => m.time(action, async () => {
      this.signal?.throwIfAborted()
      const body = JSON.stringify({ action, input })
      m.transfer(Buffer.byteLength(body), 0)
      try {
        if (this.#port) return await this.#post(action, body, actor?.token) as T
        // Direct cloud methods can settle synchronously. Give the other HTTP-
        // equivalent calls, reconnect timer and slow receiver a turn as well.
        await nextTurn()
        const data = await this.#cloud!.call(action, input, actor?.token)
        m.transfer(0, Buffer.byteLength(JSON.stringify({ data: data ?? null })))
        return data as T
      } catch (error) {
        m.reject(action, error)
        throw error
      }
    }))
  }
}

export async function provision(c: Client, opts: Options) {
  const users = await parallel(opts.accounts, Math.min(4, opts.concurrency), async i => {
    const user = { username: 'bench' + i, password: randomUUID() }
    const a = await c.call<Device>('auth.register', { ...user, deviceId: randomUUID() })
    const b = await c.call<Device>('auth.login', { ...user, deviceId: randomUUID() })
    await c.call('auth.trustDevice', { deviceId: b.deviceId, challenge: b.challenge }, a)
    const status = await c.call<Session>('auth.me', {}, b)
    verify(status.trusted && status.deviceId !== a.deviceId && status.accountId === a.accountId, 'DEVICE_TRUST')
    const privateRoom = await c.call<ConversationView>('chat.private', {}, a)
    const domain = await c.call<ConversationView>('chat.create', { kind: 'project', title: 'D' + i }, a)
    return { a, b, privateRoom, domain }
  })
  const pairs = new Set<string>()
  async function group(actors: Actor[], title: string): Promise<Group> {
    const owner = actors[0].a
    await parallel(actors.length - 1, opts.concurrency, async i => {
      const peer = actors[i + 1].a
      const key = owner.accountId + peer.accountId
      if (pairs.has(key)) return
      const row = await c.call<{ id: string }>('chat.request', { username: peer.username }, owner)
      await c.call('chat.respond', { requestId: row.id, accept: true }, peer)
      pairs.add(key)
    })
    const room = await c.call<ConversationView>('chat.create', {
      kind: 'project', title, memberIds: actors.map(a => a.a.accountId),
    }, owner)
    return { room, actors }
  }
  const groups = await parallel(Math.ceil(users.length / 10), opts.concurrency,
    i => group(users.slice(i * 10, i * 10 + 10), 'Group' + i))
  const everyone = await group(users, 'All')
  const devices = users.flatMap(u => [u.a, u.b])
  await parallel(devices.length, opts.concurrency, i => c.connect(devices[i]))
  return { users, groups, everyone }
}
