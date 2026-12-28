import { randomUUID } from 'node:crypto'
import { McpBridge, McpError, type McpSummary } from '../harness/mcp/index.ts'
import { sanitizeValue } from '../harness/copies/index.ts'
import type { ToolContext, ToolExecutionContext, ToolManager } from '../harness/tools/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { CapabilityCheck } from '../shared/agent-capabilities.ts'
import { digest, id, list, record, string } from './config.ts'
import { UserError } from './http.ts'

export interface LocalConnector {
  id: string
  url: string
  serverName: string
  tools: string[]
  actors: string[]
  protocol?: '2025-11-25' | '2026-07-28'
}

type Saved = { revision: string, services: LocalConnector[] }
type Search = { query: string, service?: string, exact?: true } | { ref: string }

const SETTINGS = 'app.device.local-connectors.v1'
const fields = new Set(['id', 'url', 'serverName', 'tools', 'actors', 'protocol'])

function parse(input: unknown): LocalConnector[] {
  if (!Array.isArray(input) || input.length > 32) throw new UserError('本机 MCP 服务最多 32 个')
  const names = new Set<string>()
  return input.map(value => {
    const item = record(value)
    if (Object.keys(item).some(key => !fields.has(key))) throw new UserError('不支持命令、密钥或自定义 MCP 配置')
    const serviceId = id(item.id)
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(serviceId) || names.has(serviceId)) {
      throw new UserError('请使用唯一的本机服务标识')
    }
    names.add(serviceId)
    const raw = string(item.url, 256)
    const url = URL.canParse(raw) ? new URL(raw) : null
    if (!url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{3,4}\/mcp\/?$/.test(raw) || Number(url.port) < 1024) {
      throw new UserError('只允许已启动的本机只读 MCP 服务，例如 http://127.0.0.1:8181/mcp')
    }
    const tools = list(item.tools)
    const actors = list(item.actors)
    const serverName = string(item.serverName, 128)
    if (!tools.length || tools.length > 100 || !actors.length || !tools.every(name => /^[\w.-]{1,128}$/.test(name)) ||
        !/^[\p{L}\p{N}_. -]+$/u.test(serverName)) throw new UserError('请指定服务名称、只读工具和获准智能体')
    const protocol = item.protocol ?? '2025-11-25'
    if (protocol !== '2025-11-25' && protocol !== '2026-07-28') throw new UserError('不支持该 MCP 协议版本')
    return { id: serviceId, url: url.href, serverName, tools, actors, protocol }
  })
}

function scope<T extends ToolContext>(ctx: T) {
  return { ...ctx, purpose: ctx.purpose ?? 'answer', grantRevisions: ctx.grantRevisions ?? {} }
}

import { embed } from './embeddings.ts'

/**
 * Desktop assembly. No credentials, remote URLs, command strings, scripts, process handles
 * or implicit tool forwarding enter this account's configuration.
 */
export class HostConnectors {
  readonly #store: Store
  readonly #accountId: string
  readonly #capability?: CapabilityCheck
  #bridge!: McpBridge
  #revision = ''
  #services: LocalConnector[] = []
  readonly #bindings = new Set<() => void>()
  #closed = false

  constructor(store: Store, accountId: string, capability?: CapabilityCheck) {
    this.#store = store
    this.#accountId = id(accountId)
    this.#capability = capability
    const previous = store.get<Saved>(SETTINGS, accountId)
    this.#apply(previous ? parse(previous.services) : [], previous?.revision ?? '')
  }

  #allows(actorId: string, service: LocalConnector, name?: string) {
    if (!service.actors.includes(actorId) || name !== undefined && !service.tools.includes(name)) return false
    const check = this.#capability
    if (!check) return true
    const granted = (tool: string) => check(actorId, 'local:' + service.id + ':' + tool) === true
    try {
      return check(actorId, 'useTools') === true && (name === undefined ? service.tools.some(granted) : granted(name))
    } catch { return false }
  }

  #apply(services: LocalConnector[], revision: string) {
    for (const release of this.#bindings) release()
    this.#bridge?.close()
    this.#revision = revision
    this.#services = services
    this.#bridge = new McpBridge(this.#store, {
      embed,
      timeoutMs: 5000, maxBytes: 512 * 1024, maxPages: 16, maxTools: 512, directoryScope: 'actor',
      authorize: (ctx, identity, action, name, args) => {
        if (!this.#current(revision) || !ctx.main || !['connect', 'discover', 'load', 'execute'].includes(action)) {
          return false
        }
        const service = services.find(s => s.id === identity.id && s.url === identity.endpoint)
        if (!service || !this.#allows(ctx.actorId, service, name)) return false
        return action !== 'execute' || (args !== undefined && sanitizeValue(args, { source: 'tool' }).status === 'complete')
      },
    })
    for (const service of services) {
      // Keep old references stable except for the reserved curated-service
      // prefix. Matching display IDs must not share grants, even after removal.
      const prefix = service.id.startsWith('maxfo-addon-') ? 'local.' : ''
      this.#bridge.register({
        id: service.id, expectedServer: service.serverName, protocol: service.protocol,
        bindingRef: prefix + digest(JSON.stringify([this.#accountId, revision, service])),
        transport: { type: 'http', url: service.url },
        tools: Object.fromEntries(service.tools.map(name => [name, { effect: 'read' as const }])),
      })
    }
  }

  #current(revision: string) {
    return !this.#closed && !!revision && revision === this.#revision &&
      this.#store.get<Saved>(SETTINGS, this.#accountId)?.revision === revision
  }

  list() {
    return this.#current(this.#revision) ? structuredClone(this.#services) : []
  }

  configure(input: unknown) {
    if (this.#closed) throw new UserError('本机 MCP 已关闭')
    const services = parse(input)
    const revision = randomUUID()
    this.#store.set(SETTINGS, this.#accountId, { services, revision })
    this.#apply(services, revision)
    return this.list()
  }

  /** Explicit refresh is separate from ordinary lookups. Failures do not silently drop older pages. */
  async refresh(ctx: ToolContext, serviceId?: string) {
    const caller = scope(ctx)
    if (!serviceId) return this.#bridge.refreshAll(caller)
    const service = this.list().find(s => s.id === serviceId && this.#allows(ctx.actorId, s))
    if (!service) throw new UserError('本机没有获准的该项服务')
    try {
      return [{ service: serviceId, count: (await this.#bridge.refresh(caller, serviceId)).length }]
    } catch (error) {
      return [{ service: serviceId, error: error instanceof McpError ? error.code : 'UNAVAILABLE' }]
    }
  }

  search(ctx: ToolContext, query = '', service?: string) {
    return this.#bridge.search(scope(ctx), query, { service, limit: 100 })
  }

  /** The manager belongs to one run. Only the local lookup entry is resident. */
  bind(manager: ToolManager, ctx: ToolContext, can: () => boolean) {
    const revision = this.#revision
    const bridge = this.#bridge
    const enabled = this.list().filter(service => service.actors.includes(ctx.actorId))
    if (!ctx.main || !enabled.length || !can()) return
    let released = false
    const live = (actual: ToolContext) => !released && actual.actorId === ctx.actorId && actual.taskId === ctx.taskId &&
      actual.main && this.#current(revision) && can()
    const refs = new Set<string>()
    const discover = async (actual: ToolExecutionContext, input: Search) => {
      if (!live(actual) || 'ref' in input || actual.signal.aborted) return
      const source = scope(actual)
      const q = input.query.trim().toLowerCase()
      // A fully specified lookup must not activate a similar name, even if it
      // ranks first. The device configuration admits at most 100 names per service.
      let hits: McpSummary[]
      if (input.exact) {
        const requested = enabled.find(s => s.id === input.service && this.#allows(ctx.actorId, s, input.query))
        if (!requested) return
        const matching = (rows: McpSummary[]) => rows.filter(
          hit => hit.service === requested.id && hit.name === input.query)
        hits = matching(bridge.search(source, '', { service: requested.id, limit: 100 }))
        if (!hits.length) {
          try { hits = matching(await bridge.refresh(source, requested.id)) }
          catch { return }
        }
        if (hits.length !== 1) return
      } else {
        // Never broadcast queries to servers. Match already authorized local names and cached summaries.
        hits = bridge.search(source, q, { service: input.service })
      }
      if (!input.exact && !hits.length) {
        const matches = enabled.filter(s => {
          const tool = s.tools.find(t => t.toLowerCase() === q)
          return (input.service ? s.id === input.service : s.id.toLowerCase() === q || !!tool) &&
            this.#allows(ctx.actorId, s, tool)
        })
        // Ambiguous names cannot pick an external service by configuration order.
        if (matches.length !== 1) return
        const service = matches[0]
        try {
          await bridge.refresh(source, service.id)
          hits = bridge.search(source, q, { service: service.id })
        } catch { return }
      }
      for (const hit of hits) {
        if (!live(actual) || actual.signal.aborted) return
        const service = enabled.find(s => s.id === hit.service)
        if (!service) continue
        const permitted = () => this.#allows(ctx.actorId, service, hit.name)
        try {
          const target = await bridge.load(source, hit.service, hit.name)
          if (!live(actual) || !permitted() || actual.signal.aborted || target.effect !== 'read') return
          const ref = manager.register({
            ...target,
            available: () => live(actual) && permitted() && target.available?.() === true,
            execute: (args, exec) => live(exec) && permitted() ? target.execute(args, scope(exec)) :
              { outcome: 'not_started', code: 'DENIED' },
          })
          refs.add(ref)
        } catch { /* One malformed or unavailable service cannot disable local tools. */ }
      }
    }
    manager.setDiscoveryHook(discover)
    const release = () => {
      if (released) return
      released = true
      bridge.release(scope(ctx))
      for (const ref of refs) manager.unregister(ref)
      refs.clear()
      this.#bindings.delete(release)
    }
    this.#bindings.add(release)
    return release
  }

  close() {
    this.#closed = true
    for (const release of this.#bindings) release()
    this.#bridge.close()
  }
}
