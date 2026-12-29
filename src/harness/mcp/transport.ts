import { harnessClass } from '../parts/index.ts'
import { randomUUID } from 'node:crypto'
import { openStdio, type StdioFrames } from './stdio.ts'
import type { ToolArgs, ToolContext } from '../tools/types.ts'
import { encoded, prepareHeaders, type HeaderField } from './headers.ts'
import { McpError, record, valid, type McpIdentity, type McpOptions, type McpService } from './types.ts'

type Outgoing = { jsonrpc: '2.0', id?: string, method: string, params: ToolArgs }
type Pending = { resolve: (value: ToolArgs) => void, reject: (err: McpError) => void }
const clientInfo = { name: 'MaxFoAIchat', version: '0.1.1' }

export function identity(service: McpService): McpIdentity {
  const t = service.transport
  if (t.type === 'stdio') {
    if (!valid(t.launcherId)) throw new McpError('INVALID_LAUNCHER')
    return Object.freeze({ id: service.id, bindingRef: service.bindingRef, endpoint: 'stdio:' + t.launcherId })
  }
  if (t.type !== 'http' || !URL.canParse(t.url)) throw new McpError('INVALID_ENDPOINT')
  const url = new URL(t.url)
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.username || url.password || url.hash || url.search ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new McpError('INVALID_ENDPOINT')
  }
  return Object.freeze({ id: service.id, bindingRef: service.bindingRef, endpoint: url.href })
}

function parse(data: string): ToolArgs {
  try {
    const body: unknown = JSON.parse(data)
    if (record(body) && body.jsonrpc === '2.0') return body
  } catch { /* Don't put untrusted response text in exceptions. */ }
  throw new McpError('INVALID_RESPONSE')
}

function unwrap(message: ToolArgs, id: string): ToolArgs {
  if (message.id !== id || 'method' in message) throw new McpError('MISMATCHED_RESPONSE')
  if (record(message.error)) throw new McpError('RPC_ERROR')
  if ('error' in message || !record(message.result)) throw new McpError('INVALID_RESPONSE')
  return message.result
}

function delay(header: string | null, now: number) {
  if (!header) return
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now
  if (Number.isFinite(ms)) return Math.max(0, ms)
}

/** A connection belongs to a single authenticated scope. Network operations never retry here. */
class BuiltinConnection {
  readonly id: McpIdentity
  readonly #service: McpService
  readonly #options: McpOptions
  readonly #protocol: string
  readonly #limit: number
  readonly #notify: () => void
  readonly #lifetime = new AbortController()
  readonly #pending = new Map<string, Pending>()
  #frames?: StdioFrames
  #session?: string
  #caps: ToolArgs = {}
  #server = ''
  #ready = false

  constructor(service: McpService, options: McpOptions, notify: () => void) {
    this.id = identity(service)
    this.#service = service
    this.#options = options
    this.#protocol = service.protocol ?? '2025-11-25'
    this.#notify = notify
    this.#limit = options.maxBytes ?? 4 * 1024 * 1024
  }

  get active() { return this.#ready && !this.#lifetime.signal.aborted }
  get version() { return this.#server }
  get modern() { return this.#protocol === '2026-07-28' }
  supports(name: string) { return record(this.#caps[name]) }

  async start(ctx: ToolContext, guard: () => void) {
    guard()
    const config = this.#service.transport
    if (config.type === 'stdio') {
      this.#frames = openStdio(this.#options, ctx, this.id, config.launcherId, config.processCount ?? 1,
        line => this.#onFrame(parse(line)), () => this.close())
    }
    const result = this.modern
      ? await this.request(ctx, 'server/discover', {}, guard)
      : await this.request(ctx, 'initialize', { protocolVersion: this.#protocol, capabilities: {}, clientInfo }, guard)
    const info = this.modern && record(result._meta) ? result._meta['io.modelcontextprotocol/serverInfo'] : result.serverInfo
    const supported = this.modern
      ? Array.isArray(result.supportedVersions) && result.supportedVersions.includes(this.#protocol)
      : result.protocolVersion === this.#protocol
    if (!supported || !record(result.capabilities) || !record(info) ||
        !valid(info.name) || !valid(info.version)) throw new McpError('INCOMPATIBLE_MCP')
    if (this.#service.expectedServer && info.name !== this.#service.expectedServer) {
      throw new McpError('SERVER_MISMATCH')
    }
    this.#caps = result.capabilities
    this.#server = JSON.stringify([this.#protocol, info.name, info.version])
    guard()
    if (!this.modern) await this.#notice(ctx, 'notifications/initialized', {}, guard)
    this.#ready = true
  }

  close() {
    if (this.#lifetime.signal.aborted) return
    this.#lifetime.abort()
    for (const p of this.#pending.values()) p.reject(new McpError('CONNECTION_RESET'))
    this.#pending.clear()
    this.#frames?.close()
  }

  #event(message: ToolArgs) {
    if (message.method === 'notifications/tools/list_changed') this.#notify()
    // No sampling, elicitation, roots, or other client capabilities are offered.
    if ('id' in message) {
      const frames = this.#frames
      if (this.modern || !frames) throw new McpError('UNSUPPORTED_SERVER_REQUEST')
      const reply = message.method === 'ping'
        ? { result: {} } : { error: { code: -32601, message: 'Method not available' } }
      frames.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }))
    }
  }

  #onFrame(msg: ToolArgs) {
    if (this.#lifetime.signal.aborted) return
    if ('method' in msg) return this.#event(msg)
    if (typeof msg.id !== 'string') throw new McpError('INVALID_RESPONSE')
    const pending = this.#pending.get(msg.id)
    if (!pending) return // Late transport frames never complete a different RPC.
    this.#pending.delete(msg.id)
    try { pending.resolve(unwrap(msg, msg.id)) }
    catch (error) { pending.reject(error as McpError) }
  }

  async #readHttp(response: Response, id: string) {
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    if (!response.body || (type !== 'application/json' && type !== 'text/event-stream')) {
      await response.body?.cancel()
      throw new McpError('INVALID_RESPONSE')
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let bytes = 0
    let content = ''
    try {
      while (true) {
        const { value, done } = await reader.read()
        bytes += value?.length ?? 0
        if (bytes > this.#limit) throw new McpError('RESPONSE_TOO_LARGE')
        content += decoder.decode(value, { stream: !done })
        if (type === 'text/event-stream') {
          // Normalize only complete CRLF pairs, including those spanning TCP reads.
          content = content.replaceAll('\r\n', '\n').replace(/\r(?=.)/g, '\n')
          let end
          while ((end = content.indexOf('\n\n')) !== -1) {
            const block = content.slice(0, end)
            content = content.slice(end + 2)
            const data = block.split('\n').filter(row => row.startsWith('data:'))
              .map(row => row.slice(5).replace(/^ /, '')).join('\n')
            if (!data) continue
            const msg = parse(data)
            if ('method' in msg) { this.#event(msg); continue }
            return unwrap(msg, id)
          }
        }
        if (done) break
      }
      if (type === 'application/json') return unwrap(parse(content), id)
      throw new McpError('CONNECTION_RESET')
    } finally {
      await reader.cancel().catch(() => {})
    }
  }

  async #send(ctx: ToolContext, message: Outgoing, guard: () => void, signal: AbortSignal, fields: HeaderField[] = []) {
    if (this.modern && message.id) {
      message.params._meta = {
        ...(record(message.params._meta) ? message.params._meta : {}),
        'io.modelcontextprotocol/protocolVersion': this.#protocol,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': clientInfo,
      }
    }
    const data = JSON.stringify(message)
    if (Buffer.byteLength(data) > this.#limit) throw new McpError('REQUEST_TOO_LARGE')
    if (this.#frames) {
      guard()
      if (signal.aborted) throw new McpError('CONNECTION_RESET')
      this.#frames.send(data)
      return {}
    }
    const headers = new Headers({
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': this.#protocol,
    })
    if (this.#session) headers.set('Mcp-Session-Id', this.#session)
    if (this.modern) {
      headers.set('Mcp-Method', message.method)
      const name = message.params.name ?? message.params.uri
      if (valid(name)) headers.set('Mcp-Name', encoded(name))
      prepareHeaders(headers, fields, message.params.arguments)
    }
    const credential = this.#options.credential?.(ctx, this.id)
    if (this.#options.credential && credential?.bindingRef !== this.id.bindingRef) {
      throw new McpError('BINDING_CHANGED')
    }
    if (credential?.token) headers.set('Authorization', 'Bearer ' + credential.token)
    guard()
    if (signal.aborted) throw new McpError('STOPPED')
    const response = await (this.#options.fetch ?? fetch)(this.id.endpoint, {
      method: 'POST', body: data, headers, redirect: 'error', signal, credentials: 'omit',
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 404 && this.#session) this.close()
      const code = response.status === 429 ? 'RATE_LIMITED' :
        response.status === 503 ? 'UNAVAILABLE' : 'HTTP_ERROR'
      throw new McpError(code, delay(response.headers.get('retry-after'), this.#options.now?.() ?? Date.now()))
    }
    const session = response.headers.get('mcp-session-id')
    if (session && !this.modern) {
      if (!/^[\x21-\x7e]{1,1024}$/.test(session) ||
        (message.method !== 'initialize' && this.#session !== session)) {
        await response.body?.cancel()
        this.close()
        throw new McpError('SESSION_CHANGED')
      }
      this.#session = session
    }
    if (!message.id) {
      await response.body?.cancel()
      if (response.status !== 202) throw new McpError('NOTIFICATION_REJECTED')
      return {}
    }
    return this.#readHttp(response, message.id)
  }

  async #notice(ctx: ToolContext, method: string, params: ToolArgs, guard: () => void) {
    const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(this.#options.timeoutMs ?? 15_000)])
    await this.#send(ctx, { jsonrpc: '2.0', method, params }, guard, signal)
  }

  async request(ctx: ToolContext, method: string, params: ToolArgs, guard: () => void,
      requestId: string = randomUUID(), fields: HeaderField[] = []) {
    if (ctx.signal?.aborted || this.#lifetime.signal.aborted) throw new McpError('STOPPED')
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 15_000)
    const signals = [this.#lifetime.signal, timeout]
    if (ctx.signal) signals.push(ctx.signal)
    const signal = AbortSignal.any(signals)
    const message: Outgoing = { jsonrpc: '2.0', id: requestId, method, params }
    let abort: () => void = () => {}
    try {
      const response = await new Promise<ToolArgs>((resolve, reject) => {
        abort = () => {
          if (!this.#lifetime.signal.aborted && method !== 'initialize' && (this.#frames || !this.modern)) {
            void this.#notice(ctx, 'notifications/cancelled', { requestId }, guard).catch(() => {})
          }
          reject(new McpError(timeout.aborted ? 'TIMEOUT' : 'STOPPED'))
        }
        signal.addEventListener('abort', abort, { once: true })
        if (this.#frames) this.#pending.set(requestId, { resolve, reject })
        void this.#send(ctx, message, guard, signal, fields).then(value => {
          if (!this.#frames) resolve(value)
        }, reject)
      })
      const stamp = record(response._meta) && response._meta['io.modelcontextprotocol/serverInfo']
      if (this.modern && this.#ready && stamp && (!record(stamp) ||
          this.#server !== JSON.stringify([this.#protocol, stamp.name, stamp.version]))) {
        this.close()
        throw new McpError('SERVER_MISMATCH')
      }
      return response
    } catch (error) {
      if (error instanceof McpError) throw error
      throw new McpError('NETWORK')
    } finally {
      signal.removeEventListener('abort', abort)
      this.#pending.delete(requestId)
    }
  }
}

export type Connection = BuiltinConnection
export const Connection = harnessClass('McpConnection', BuiltinConnection, import.meta.url)
