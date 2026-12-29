import { harnessClass } from '../parts/index.ts'
import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { rankTools } from '../tools/retrieval.ts'
import { sanitizeValue } from '../copies/index.ts'
import type { Tool, ToolArgs, ToolContext, ToolExecutionContext, ToolResponse } from '../tools/types.ts'
import { Connection, identity } from './transport.ts'
import { extractSchema, type HeaderField } from './headers.ts'
import { McpError, record, valid, type McpAction, type McpGrant, type McpIntent, type McpOptions, type McpService } from './types.ts'

export { McpError }
export type { McpAction, McpGrant, McpIdentity, McpIntent, McpOptions, McpService } from './types.ts'

export interface McpSummary {
  service: string
  bindingRef: string
  name: string
  version: string
  description: string
  effect: McpGrant['effect']
  checkedAt: number
  availability: 'ready' | 'verify'
}

type Brief = Omit<McpSummary, 'availability'>
type Definition = Brief & { inputSchema: ToolArgs, fields: HeaderField[] }
type Scope = {
  service: McpService
  key: string
  directory: string
  epoch: number
  connection?: Connection
  opening?: Promise<Connection>
  verified?: Map<string, Definition>
}

const DIRECTORY = 'harness.mcp.directory.v1'
const INTENTS = 'harness.mcp.intents.v1'
const transient = new Set(['NETWORK', 'CONNECTION_RESET', 'TIMEOUT', 'RATE_LIMITED', 'UNAVAILABLE'])

function digest(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input, (_key, value) => record(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : Number(a > b))) : value)).digest('hex')
}

function checked(value: unknown) {
  const outcome = sanitizeValue(value, { source: 'tool' })
  if (outcome.status !== 'complete') throw new McpError('RESTRICTED_MATERIAL')
  return outcome.value
}

function asError(error: unknown) {
  return error instanceof McpError ? error : new McpError('MCP_UNAVAILABLE')
}

function receiptOf(receipt: unknown) {
  return valid(receipt) && checked(receipt) === receipt ? receipt : undefined
}

function serviceHash(service: McpService) {
  return digest([identity(service), service.protocol, service.expectedServer])
}

function keyOf(ctx: ToolContext, service: McpService) {
  return digest([serviceHash(service), ctx.actorId, ctx.taskId, ctx.main, ctx.purpose, ctx.grantRevisions])
}

function limit(value: number, max: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new McpError('INVALID_LIMIT')
  return value
}

/** All registries and credentials come from the trusted host, never from the model or the remote tool. */
class BuiltinMcpBridge {
  readonly #store: Store
  readonly #options: McpOptions
  readonly #services = new Map<string, McpService>()
  readonly #scopes = new Map<string, Scope>()
  readonly #refreshes = new Map<string, number>()
  readonly #now: () => number
  #closed = false

  constructor(store: Store, options: McpOptions) {
    this.#store = store
    this.#options = { ...options }
    this.#now = options.now ?? Date.now
    limit(options.timeoutMs ?? 15_000, 2_147_483_647)
    limit(options.maxBytes ?? 4 * 1024 * 1024, 64 * 1024 * 1024)
    limit(options.maxPages ?? 100, 10_000)
    limit(options.maxTools ?? 2000, 100_000)
    limit(options.parallelism ?? 4, 32)
  }

  /** Registering a binding opens no socket, launches no process and grants no implicit permission. */
  register(config: McpService): void {
    if (this.#closed || !valid(config.id) || !valid(config.bindingRef) || !record(config.tools) ||
        !['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'].includes(config.protocol ?? '2025-11-25')) {
      throw new McpError('INVALID_CONFIGURATION')
    }
    identity(config)
    const grants = Object.entries(config.tools).map(([name, grant]) => {
      if (!valid(name) || !grant || !['read', 'write', 'external'].includes(grant.effect) ||
          (grant.effectKey && !/^[\w.-]+\/[\w.-]+$/.test(grant.effectKey))) throw new McpError('INVALID_GRANT')
      return [name, { ...grant }]
    })
    this.unregister(config.id)
    this.#services.set(config.id, { ...config, transport: { ...config.transport }, tools: Object.fromEntries(grants) })
  }

  unregister(id: string) {
    this.disconnect(id)
    this.#services.delete(id)
  }

  disconnect(id: string) {
    for (const [key, item] of this.#scopes) {
      if (item.service.id !== id) continue
      item.epoch++
      item.connection?.close()
      this.#scopes.delete(key)
    }
  }

  /** A caller can release the task's sessions without losing its last complete briefs. */
  release(ctx: ToolContext) {
    for (const service of this.#services.values()) {
      const key = keyOf(ctx, service)
      const scope = this.#scopes.get(key)
      if (scope) {
        this.#scopes.delete(key)
        scope.epoch++
        scope.connection?.close()
      }
    }
  }

  close() {
    this.#closed = true
    for (const id of this.#services.keys()) this.unregister(id)
  }

  #allowed(ctx: ToolContext, service: McpService, action: McpAction, name?: string, args?: ToolArgs) {
    try {
      return !this.#closed && valid(ctx.actorId) && valid(ctx.taskId) && valid(ctx.runId) &&
        typeof ctx.main === 'boolean' && this.#services.get(service.id) === service &&
        this.#options.authorize(ctx, identity(service), action, name, args && structuredClone(args)) === true
    } catch { return false }
  }

  #service(id: string) {
    const service = this.#services.get(id)
    if (!service) throw new McpError('UNAVAILABLE')
    return service
  }

  #directory(ctx: ToolContext, service: McpService) {
    return this.#options.directoryScope === 'actor'
      ? digest([serviceHash(service), ctx.actorId, ctx.main, ctx.purpose, ctx.grantRevisions])
      : keyOf(ctx, service)
  }

  #scope(ctx: ToolContext, service: McpService): Scope {
    const key = keyOf(ctx, service)
    let scope = this.#scopes.get(key)
    if (!scope) {
      scope = { key, service, directory: this.#directory(ctx, service), epoch: 0 }
      this.#scopes.set(key, scope)
    }
    return scope
  }

  #check(ctx: ToolContext, scope: Scope, action: McpAction, name?: string, args?: ToolArgs) {
    if (this.#scopes.get(scope.key) !== scope || scope.key !== keyOf(ctx, scope.service) ||
        !this.#allowed(ctx, scope.service, 'connect') || !this.#allowed(ctx, scope.service, action, name, args)) {
      throw new McpError('DENIED')
    }
  }

  async #connect(ctx: ToolContext, scope: Scope) {
    const guard = () => this.#check(ctx, scope, 'connect')
    guard()
    if (scope.connection?.active) return scope.connection
    if (scope.opening) return scope.opening
    scope.verified = undefined
    const connection = scope.connection = new Connection(scope.service, this.#options, () => {
      if (scope.connection === connection) {
        scope.verified = undefined
        scope.epoch++
      }
    })
    scope.opening = connection.start(ctx, guard).then(() => {
      guard()
      if (!connection.active) throw new McpError('CONNECTION_RESET')
      return connection
    }).catch(error => {
      connection.close()
      throw asError(error)
    }).finally(() => { scope.opening = undefined })
    return scope.opening
  }

  #visible(ctx: ToolContext, service: McpService, name: string) {
    return Object.hasOwn(service.tools, name) && (ctx.main || service.tools[name].effect === 'read') &&
      this.#allowed(ctx, service, 'discover', name)
  }

  /** Local-only search excludes unauthorized names before ranking. No schema or credential is read. */
  search(ctx: ToolContext, query = '', options: { service?: string, limit?: number } = {}): McpSummary[] {
    const rows: McpSummary[] = []
    const count = limit(options.limit ?? 8, 1000)
    for (const service of this.#services.values()) {
      if ((options.service && service.id !== options.service) || !this.#allowed(ctx, service, 'discover')) continue
      const key = keyOf(ctx, service)
      const scope = this.#scopes.get(key)
      for (const item of this.#store.get<Brief[]>(DIRECTORY, this.#directory(ctx, service)) ?? []) {
        if (!this.#visible(ctx, service, item.name) || service.tools[item.name].effect !== item.effect) continue
        const ready = scope?.connection?.active && scope.verified?.get(item.name)?.version === item.version &&
          this.#allowed(ctx, service, 'connect')
        rows.push({ ...item, availability: ready ? 'ready' : 'verify' })
      }
    }
    if (!query.trim() || !rows.length) return rows.slice(0, count)
    return rankTools(rows, query, this.#options.embed).slice(0, count).map(index => rows[Number(index)])
  }

  async find(ctx: ToolContext, query: string, options: { service?: string, limit?: number } = {}) {
    const existing = this.search(ctx, query, options)
    if (existing.length || !options.service) return existing
    await this.refresh(ctx, options.service)
    return this.search(ctx, query, options)
  }

  /** P36. Only a complete, still-current generation replaces the last known directory. */
  async refresh(ctx: ToolContext, serviceId: string): Promise<McpSummary[]> {
    const service = this.#service(serviceId)
    if (!this.#allowed(ctx, service, 'discover')) throw new McpError('DENIED')
    const scope = this.#scope(ctx, service)
    const epoch = ++scope.epoch
    const generations = 'harness.mcp.refreshes.v1'
    let batch = 0
    this.#store.transaction(() => {
      batch = (this.#store.get<number>(generations, scope.directory) ?? 0) + 1
      if (!Number.isSafeInteger(batch)) throw new McpError('STALE_REFRESH')
      this.#store.set(generations, scope.directory, batch)
    })
    this.#refreshes.set(scope.directory, batch)
    scope.verified = undefined
    const guard = () => {
      if (scope.epoch !== epoch || batch !== this.#refreshes.get(scope.directory)) throw new McpError('STALE_REFRESH')
      this.#check(ctx, scope, 'discover')
    }
    const connection = await this.#connect(ctx, scope)
    guard()
    const next = new Map<string, Definition>()
    const cursors = new Set<string>()
    const seen = new Set<string>()
    let cursor: string | undefined
    if (connection.supports('tools')) {
      do {
        if (cursors.size >= (this.#options.maxPages ?? 100)) throw new McpError('PAGE_LIMIT')
        const page = await connection.request(ctx, 'tools/list', cursor ? { cursor } : {}, guard)
        guard()
        if (!Array.isArray(page.tools)) throw new McpError('INVALID_DIRECTORY')
        for (const item of page.tools) {
          if (!record(item) || !valid(item.name) || seen.has(item.name)) throw new McpError('INVALID_DIRECTORY')
          seen.add(item.name)
          if (seen.size > (this.#options.maxTools ?? 2000)) throw new McpError('TOOL_LIMIT')
          if (!this.#visible(ctx, service, item.name)) continue
          if (!record(item.inputSchema) || item.inputSchema.type !== 'object') throw new McpError('INVALID_SCHEMA')
          const grant = service.tools[item.name]
          if (grant.effect === 'read' && record(item.annotations) &&
              (item.annotations.readOnlyHint === false || item.annotations.destructiveHint === true)) continue
          const description = typeof item.description === 'string' ? item.description.slice(0, 2048) : ''
          const version = digest([serviceHash(service), connection.version, item, grant.effect, grant.effectKey])
          checked([item.name, description, item.inputSchema])
          let mapped
          try { mapped = extractSchema(item.inputSchema, connection.modern && service.transport.type === 'http') }
          catch (error) {
            if (error instanceof McpError && error.code === 'INVALID_HEADER') continue
            throw error
          }
          next.set(item.name, {
            service: service.id, bindingRef: service.bindingRef, name: item.name, description,
            version, effect: grant.effect, checkedAt: this.#now(), inputSchema: mapped.schema, fields: mapped.fields,
          })
        }
        if (page.nextCursor === undefined) break
        if (!valid(page.nextCursor) || cursors.has(page.nextCursor)) throw new McpError('INVALID_CURSOR')
        cursor = page.nextCursor
        cursors.add(cursor)
      } while (cursor)
    }
    guard()
    if (!connection.active) throw new McpError('CONNECTION_RESET')
    for (const name of next.keys()) if (!this.#visible(ctx, service, name)) next.delete(name)
    const briefs = [...next.values()].map(({ inputSchema: _, fields: _fields, ...row }) => row)
    this.#store.transaction(() => {
      if (scope.epoch !== epoch || this.#store.get<number>(generations, scope.directory) !== batch) {
        throw new McpError('STALE_REFRESH')
      }
      this.#store.set(DIRECTORY, scope.directory, briefs)
    })
    for (const other of this.#scopes.values()) {
      if (other === scope || other.directory !== scope.directory || !other.verified) continue
      // A different task's connection cannot authorize a changed or removed tool.
      for (const [name, definition] of other.verified) {
        if (next.get(name)?.version !== definition.version) other.verified.delete(name)
      }
    }
    scope.verified = next
    return briefs.map(row => ({ ...row, availability: 'ready' }))
  }

  async refreshAll(ctx: ToolContext) {
    const ids = [...this.#services.values()].filter(service =>
      this.#allowed(ctx, service, 'discover') && this.#allowed(ctx, service, 'connect')).map(s => s.id)
    const results: { service: string, count?: number, error?: string }[] = []
    let index = 0
    const worker = async () => {
      while (index < ids.length && !ctx.signal?.aborted) {
        const service = ids[index++]
        try {
          const items = await this.refresh(ctx, service)
          results.push({ service, count: items.length })
        } catch (error) {
          results.push({ service, error: asError(error).code })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.length, this.#options.parallelism ?? 4) }, worker))
    return results.sort((a, b) => a.service.localeCompare(b.service))
  }

  #publishedVersion(scope: Scope, name: string) {
    try {
      const rows = this.#store.get<Brief[]>(DIRECTORY, scope.directory)
      // Only an unverified scope without a published directory can start discovery from scratch.
      if (rows == null && !scope.verified) return undefined
      const row = rows?.find(entry => entry.name === name)
      return row && valid(row.version) ? row.version : null
    } catch {
      return null
    }
  }

  async load(ctx: ToolContext, serviceId: string, name: string): Promise<Tool> {
    const service = this.#service(serviceId)
    if (!this.#visible(ctx, service, name)) throw new McpError('DENIED')
    const scope = this.#scope(ctx, service)
    this.#check(ctx, scope, 'load', name)
    const published = this.#publishedVersion(scope, name)
    if (published === null) throw new McpError('UNAVAILABLE')
    const cached = scope.verified?.get(name)
    if (!cached || cached.version !== published || !scope.connection?.active) await this.refresh(ctx, service.id)
    const item = scope.verified?.get(name)
    if (!item || !this.#visible(ctx, service, name)) throw new McpError('UNAVAILABLE')
    this.#check(ctx, scope, 'load', name)
    if (this.#publishedVersion(scope, name) !== item.version) throw new McpError('UNAVAILABLE')
    const grant = service.tools[name]
    const available = () => this.#scopes.get(scope.key) === scope && scope.connection?.active === true &&
      scope.verified?.get(name)?.version === item.version && this.#visible(ctx, service, name) &&
      this.#allowed(ctx, service, 'connect') && this.#allowed(ctx, service, 'load', name) &&
      this.#publishedVersion(scope, name) === item.version
    const { checkedAt: _, fields: _fields, ...definition } = item
    const recoverable = !!(grant.effectKey && grant.verify && grant.lookup)
    return {
      ...structuredClone(definition), available, recoverable,
      execute: (args, actual) => {
        if (!available() || (item.effect === 'external' && !recoverable)) {
          return { outcome: 'not_started', code: 'UNAVAILABLE' }
        }
        return this.#execute(actual, scope, item, args)
      },
    }
  }

  async attach(manager: { register: (tool: Tool) => string }, ctx: ToolContext, service: string, name: string) {
    return manager.register(await this.load(ctx, service, name))
  }

  async #execute(ctx: ToolExecutionContext, scope: Scope, item: Definition, args: ToolArgs): Promise<ToolResponse> {
    const { service, connection } = scope
    const grant = service.tools[item.name]
    const read = item.effect === 'read'
    const guard = () => {
      this.#check(ctx, scope, 'execute', item.name, args)
      if (!this.#visible(ctx, service, item.name) || scope.verified?.get(item.name)?.version !== item.version ||
          !connection?.active || scope.connection !== connection ||
          this.#publishedVersion(scope, item.name) !== item.version) throw new McpError('UNAVAILABLE')
    }
    if (!connection || ctx.signal.aborted || !valid(ctx.effectId) || !valid(ctx.requestId) ||
        !valid(ctx.operationId) || (!read && !grant.verify)) return { outcome: 'not_started', code: 'UNAVAILABLE' }
    const intent: McpIntent = {
      taskId: ctx.taskId, actorId: ctx.actorId, operationId: ctx.operationId, effectId: ctx.effectId,
      requestId: ctx.requestId, service: service.id, bindingRef: service.bindingRef, name: item.name,
      version: item.version, endpointId: serviceHash(service), argsHash: digest(args), stage: 'sending',
    }
    const key = digest([ctx.actorId, ctx.taskId, ctx.effectId])
    try {
      guard()
      if (!read) {
        if (this.#store.inTransaction) throw new McpError('TRANSACTION_OPEN')
        const previous = this.#store.transaction(() => {
          const old = this.#store.get<McpIntent>(INTENTS, key)
          if (old && (old.stage !== 'not_started' || old.operationId !== intent.operationId ||
              old.endpointId !== intent.endpointId || old.name !== intent.name || old.version !== intent.version ||
              old.argsHash !== intent.argsHash || old.requestId === intent.requestId)) return old
          this.#store.set(INTENTS, key, intent)
        })
        if (previous) return { outcome: 'unknown', code: 'RECONCILE' }
      }
    } catch (error) { return { outcome: 'not_started', code: asError(error).code } }

    let started = false
    let response: ToolResponse
    try {
      const params: ToolArgs = { name: item.name, arguments: args }
      if (!read && grant.effectKey) params._meta = { [grant.effectKey]: ctx.effectId }
      const result = await connection.request(ctx, 'tools/call', params, () => {
        guard()
        started = true
      }, ctx.requestId, item.fields)
      this.#check(ctx, scope, 'execute', item.name, args)
      if (read) {
        if (result.isError || !Array.isArray(result.content) || 'inputRequests' in result) {
          return { outcome: 'unknown', code: 'TOOL_FAILURE' }
        }
        return { outcome: 'committed', output: {
          source: { service: item.service, bindingRef: item.bindingRef, name: item.name, version: item.version },
          content: result.content,
          ...('structuredContent' in result ? { structuredContent: result.structuredContent } : {}),
        } }
      }
      const evidence = grant.verify!(result, ctx, structuredClone(args))
      const receipt = receiptOf(evidence.receipt)
      if (evidence.outcome === 'committed' && receipt && !result.isError && !('inputRequests' in result)) {
        response = { outcome: 'committed', receipt, output: evidence.output }
      } else if (evidence.outcome === 'not_started') response = { ...evidence, receipt }
      else response = { outcome: 'unknown', code: 'RECONCILE', receipt }
    } catch (error) {
      const { code, retryAfterMs } = asError(error)
      response = { outcome: started ? 'unknown' : 'not_started', code, retryAfterMs,
        retryable: (read || !started) && transient.has(code) }
    }
    if (!read) {
      this.#store.transaction(() => {
        const latest = this.#store.get<McpIntent>(INTENTS, key)
        if (latest?.requestId === ctx.requestId && latest.stage === 'sending') {
          this.#store.set(INTENTS, key, { ...intent, stage: response.outcome, receipt: response.receipt })
        }
      })
    }
    return response
  }

  /** An outlet may reconcile by the original operation only. No lookup ever invokes tools/call here. */
  async reconcile(ctx: ToolContext, effectId: string): Promise<ToolResponse> {
    const key = digest([ctx.actorId, ctx.taskId, effectId])
    const intent = this.#store.get<McpIntent>(INTENTS, key)
    if (!intent) throw new McpError('UNAVAILABLE')
    const service = this.#service(intent.service)
    const guard = () => {
      if (intent.endpointId !== serviceHash(service) || !Object.hasOwn(service.tools, intent.name) ||
          !this.#allowed(ctx, service, 'reconcile', intent.name, { effectId })) throw new McpError('DENIED')
    }
    guard()
    if (intent.stage === 'committed' || intent.stage === 'not_started') {
      return { outcome: intent.stage, receipt: intent.receipt }
    }
    const lookup = service.tools[intent.name].lookup
    if (!lookup) throw new McpError('NO_LOOKUP')
    const deadline = AbortSignal.timeout(this.#options.timeoutMs ?? 15_000)
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline
    signal.throwIfAborted()
    const result = await lookup(Object.freeze({ ...intent }), signal)
    guard()
    signal.throwIfAborted()
    const receipt = receiptOf(result.receipt)
    if (!receipt || result.outcome !== 'committed') return { outcome: 'unknown', receipt, code: 'RECONCILE' }
    return this.#store.transaction(() => {
      const old = this.#store.get<McpIntent>(INTENTS, key)
      if (!old || old.requestId !== intent.requestId || old.stage === 'not_started' ||
          (old.stage === 'committed' && old.receipt !== receipt)) throw new McpError('CONFLICTING_RECEIPT')
      this.#store.set(INTENTS, key, { ...old, stage: 'committed', receipt })
      return { outcome: 'committed' as const, receipt, output: result.output }
    })
  }

  async #material(ctx: ToolContext, serviceId: string, action: 'resource' | 'prompt', name: string, args: ToolArgs) {
    const scope = this.#scope(ctx, this.#service(serviceId))
    const guard = () => this.#check(ctx, scope, action, name, args)
    guard()
    const connection = await this.#connect(ctx, scope)
    if (!connection.supports(action + 's')) throw new McpError('UNSUPPORTED')
    const method = action === 'resource' ? 'resources/read' : 'prompts/get'
    const params = action === 'resource' ? { uri: name } : { name, arguments: args }
    const result = await connection.request(ctx, method, params, guard)
    guard()
    const payload = action === 'resource' ? result.contents : result.messages
    if (!Array.isArray(payload) || payload.some(r => !record(r) ||
        (action === 'resource' && r.uri !== name))) throw new McpError('INVALID_MATERIAL')
    return {
      source: { kind: 'external' as const, service: serviceId, bindingRef: scope.service.bindingRef, action,
        name, readAt: this.#now() },
      payload: checked(payload),
    }
  }

  readResource(ctx: ToolContext, service: string, uri: string) {
    if (!valid(uri) || !URL.canParse(uri)) throw new McpError('INVALID_URI')
    return this.#material(ctx, service, 'resource', uri, {})
  }

  getPrompt(ctx: ToolContext, service: string, name: string, args: Record<string, string> = {}) {
    if (!valid(name) || !record(args) || Object.values(args).some(v => typeof v !== 'string')) {
      throw new McpError('INVALID_PROMPT')
    }
    return this.#material(ctx, service, 'prompt', name, structuredClone(args))
  }
}

export type McpBridge = BuiltinMcpBridge
export const McpBridge = harnessClass('McpBridge', BuiltinMcpBridge, import.meta.url)
