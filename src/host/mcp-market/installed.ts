import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sanitizeValue } from '../../harness/copies/index.ts'
import { McpBridge, McpError } from '../../harness/mcp/index.ts'
import { ToolManager, type Tool, type ToolContext } from '../../harness/tools/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import type { CapabilityCheck } from '../../shared/agent-capabilities.ts'
import type { McpInstalled, McpOffer } from '../../shared/mcp-market.ts'
import { digest, id as validId, string } from '../config.ts'
import { UserError } from '../http.ts'
import { publicSearchTimeoutMs } from './provider-kit.ts'
import { createProviderFetch, providers, providerTools } from './providers.ts'
import { allowRemoteArgs, remoteEndpoint, remotes, remoteTools } from './remotes.ts'

type Saved = Omit<McpInstalled, 'offer'> & {
  id: string
  bindingRef: string
  revision: string
  manifest: string
  versions: Record<string, string>
}
type Check = () => boolean
type ToolRegistry = Pick<ToolManager, 'register' | 'unregister'>
type Binding = {
  manager: ToolRegistry
  ctx: ToolContext
  can: Check
  allowNetwork?: (id: string) => boolean
  lease: symbol
  mounted: Map<string, { revision: string, names: string[], release: () => void }>
}

const key = (id: string, actorId: string) => JSON.stringify([id, actorId])
const service = (offer: McpOffer) => 'maxfo-addon-' + offer.id
const catalogue = [...providers, ...remotes]
const specsFor = (offer: McpOffer) => offer.kind === 'registry' ? remoteTools(offer.id) : providerTools(offer.id)
const manifest = (offer: McpOffer) => digest(JSON.stringify([offer.id, offer.version, offer.permission,
  offer.serverName, remoteEndpoint(offer.id), specsFor(offer)]))
const changed = () => new UserError('MCP 安装状态已变化，请刷新后重试')
const denied = () => new UserError('当前智能体未获准使用该 MCP 服务')
const invalid = () => new UserError('未能验证完整的只读 MCP 工具目录，请刷新后重试')
const networkFailure = (error: unknown) => error instanceof McpError &&
  ['NETWORK', 'CONNECTION_RESET', 'TIMEOUT', 'UNAVAILABLE', 'MCP_UNAVAILABLE'].includes(error.code)

function allowed(check: Check) {
  try { return check() === true } catch { return false }
}

// Only reviewed adapters supply executable definitions. Search results and
// stored receipts cannot introduce a URL, schema or extra grant.
function offerFor(id: string) {
  const offer = catalogue.find(row => row.id === id && row.installable)
  if (!offer) throw new UserError('请选择可安装的精选 MCP 服务')
  if (offer.kind === 'registry') {
    if (!offer.serverName || !remoteEndpoint(id)?.url.startsWith('https://')) throw invalid()
  } else if (!providerTools(id).every(spec => spec.annotations.readOnlyHint === true &&
    spec.annotations.destructiveHint === false)) throw invalid()
  const specs = specsFor(offer)
  if (!specs.length || specs.length !== offer.tools.length || new Set(offer.tools).size !== specs.length ||
      !offer.tools.every(name => specs.some(spec => spec.name === name && spec.inputSchema.type === 'object' &&
        spec.inputSchema.additionalProperties === false))) throw invalid()
  return offer
}

function view(row: Saved, offer: McpOffer): McpInstalled {
  const { actorId, installedAt, verifiedAt, enabled } = row
  return { offer: structuredClone(offer), actorId, installedAt, verifiedAt, enabled: enabled && row.manifest === manifest(offer) }
}

// Only the narrow text fields of the trusted search adapter may be sent.
// The remote server may expose additional optional fields and other tools.
function compatible(schema: Tool['inputSchema'], local: Tool['inputSchema']) {
  const fields = schema.properties as Record<string, { type?: unknown }> | undefined
  const allowed = Object.keys(local.properties as object)
  return schema.type === 'object' && fields && allowed.every(name => fields[name]?.type === 'string') &&
    (schema.required === undefined || Array.isArray(schema.required) &&
      schema.required.every(name => Array.isArray(local.required) && local.required.includes(name)))
}

async function verify(bridge: McpBridge, ctx: ToolContext, offer: McpOffer, current: Check) {
  const server = service(offer)
  // Retry only the handshake and directory, once, with a fresh session.
  const directory = await bridge.refresh(ctx, server).catch(error => {
    if (offer.kind !== 'registry' || !networkFailure(error) || ctx.signal?.aborted || !allowed(current)) throw error
    bridge.disconnect(server)
    return bridge.refresh(ctx, server)
  })
  if (directory.length !== offer.tools.length || directory.some(item =>
    item.effect !== 'read' || item.availability !== 'ready' || !offer.tools.includes(item.name))) throw invalid()
  const tools = new Map<string, Tool>()
  for (const spec of specsFor(offer)) {
    const tool = await bridge.load(ctx, server, spec.name)
    if (tool.effect !== 'read' || (offer.kind === 'registry'
      ? !compatible(tool.inputSchema, spec.inputSchema)
      : tool.description !== spec.description || !isDeepStrictEqual(tool.inputSchema, spec.inputSchema))) throw invalid()
    tools.set(tool.name, { ...tool, description: spec.description, inputSchema: spec.inputSchema })
  }
  return tools
}

/** The partition is supplied by the host for the current account and device.
 * Registrations survive restart. Connections and all live permissions do not. */
export class InstalledMcp {
  readonly #store: Store
  readonly #bucket: string
  readonly #fetch: typeof fetch
  readonly #capability?: CapabilityCheck
  readonly #checks = new Set<McpBridge>()
  readonly #bindings = new Map<ToolRegistry, Binding>()
  #closed = false

  constructor(store: Store, partition: string, fetchImpl?: typeof fetch, capability?: CapabilityCheck) {
    this.#store = store
    this.#bucket = 'app.device.mcp-installed.v1.' + digest(string(partition, 1024))
    this.#fetch = fetchImpl ?? globalThis.fetch
    this.#capability = capability
  }

  #canUse(actorId: string, id: string, name: string) {
    const check = this.#capability
    return !check || allowed(() => check(actorId, 'useTools') && check(actorId, 'mcp:' + id + ':' + name))
  }

  offerIdFor(actorId: string, server: string, bindingRef: string) {
    if (!server.startsWith('maxfo-addon-')) return
    const id = server.slice('maxfo-addon-'.length)
    const row = this.#store.get<Saved>(this.#bucket, key(id, actorId))
    if (row?.enabled && row.bindingRef === bindingRef) return id
  }

  capabilitiesChanged() {
    for (const binding of this.#bindings.values()) {
      for (const offer of catalogue) this.#mount(binding, offer.id)
    }
  }

  list(): McpInstalled[] {
    if (this.#closed) return []
    return this.#store.entries<Saved>(this.#bucket).flatMap(([ref, row]) => {
      if (ref !== key(row.id, row.actorId)) return []
      const offer = catalogue.find(item => item.id === row.id && item.installable)
      return offer ? [view(row, offer)] : []
    })
  }

  #bridge(offer: McpOffer, bindingRef: string, live: (ctx: ToolContext) => boolean, outbound?: Check) {
    const server = service(offer)
    const remote = offer.kind === 'registry' && remoteEndpoint(offer.id)
    const url = remote ? remote.url : 'https://maxfo-tools.invalid/' + offer.id + '/mcp'
    const bridge = new McpBridge(this.#store, {
      // A city forecast has two separate exits. Recheck permission before
      // geocoding and again before sending coordinates to the forecast API.
      fetch: remote ? this.#fetch : createProviderFetch(async (url, init) => {
        if (!outbound || !allowed(outbound)) throw denied()
        return this.#fetch(url, init)
      }),
      timeoutMs: offer.id === 'exa-web' ? publicSearchTimeoutMs + 5000 : undefined,
      maxTools: remote ? 128 : offer.tools.length,
      maxPages: remote ? 8 : offer.tools.length, maxBytes: 512 * 1024,
      authorize: (ctx, identity, action, name, args) =>
        !this.#closed && ctx.main && !ctx.signal?.aborted && live(ctx) &&
        identity.id === server && identity.bindingRef === bindingRef && identity.endpoint === url &&
        ['connect', 'discover', 'load', 'execute'].includes(action) && (!name || offer.tools.includes(name)) &&
        (action !== 'execute' || !!args && !!name && this.#canUse(ctx.actorId, offer.id, name) &&
          sanitizeValue(args, { source: 'tool' }).status === 'complete' &&
          (!remote || allowRemoteArgs(offer.id, name, args))),
    })
    bridge.register({
      id: server, bindingRef, expectedServer: remote ? offer.serverName : server,
      protocol: remote ? remote.protocol : '2025-11-25', transport: { type: 'http', url },
      tools: Object.fromEntries(offer.tools.map(name => [name, { effect: 'read' as const }])),
    })
    return bridge
  }

  async install(id: string, actorId: string, can: Check, signal?: AbortSignal) {
    return this.#check(id, actorId, 'install', can, signal)
  }

  async refresh(id: string, actorId: string, can: Check, signal?: AbortSignal) {
    return this.#check(id, actorId, 'refresh', can, signal)
  }

  async #check(id: string, actorId: string, action: 'install' | 'refresh' | 'enable', can: Check, signal?: AbortSignal) {
    const offer = offerFor(id)
    const ref = key(id, validId(actorId))
    signal?.throwIfAborted()
    const live = () => !this.#closed && !signal?.aborted && allowed(can) &&
      offer.tools.some(name => this.#canUse(actorId, id, name))
    if (!live()) throw denied()
    const prior = this.#store.get<Saved>(this.#bucket, ref)
    if (!prior && action !== 'install') throw changed()
    if (prior && action === 'install') {
      if (!view(prior, offer).enabled) throw new UserError('该 MCP 服务已停用，请手动启用')
      return view(prior, offer)
    }
    const fingerprint = manifest(offer)
    const bindingRef = prior?.manifest === fingerprint ? prior.bindingRef : digest(JSON.stringify([this.#bucket, ref, randomUUID()]))
    const bridge = this.#bridge(offer, bindingRef, ctx => ctx.actorId === actorId && live())
    this.#checks.add(bridge)
    try {
      const ctx = { actorId, taskId: 'mcp-install', runId: randomUUID(), main: true, signal }
      const tools = await verify(bridge, ctx, offer, () =>
        live() && this.#store.get<Saved>(this.#bucket, ref)?.revision === prior?.revision)
      const result = this.#store.transaction(() => {
        if (!live()) throw denied()
        const current = this.#store.get<Saved>(this.#bucket, ref)
        if (current?.revision !== prior?.revision) {
          if (action === 'install' && current && view(current, offer).enabled) return current
          throw changed()
        }
        // Compile every schema before publishing any installation receipt.
        const validator = new ToolManager(this.#store)
        for (const tool of tools.values()) validator.register(tool)
        const now = Date.now()
        const row: Saved = {
          id, actorId, bindingRef, revision: randomUUID(), manifest: fingerprint,
          installedAt: prior?.installedAt ?? now, verifiedAt: now,
          enabled: action === 'refresh' ? prior!.enabled : true,
          versions: Object.fromEntries([...tools].map(([name, tool]) => [name, tool.version])),
        }
        this.#store.set(this.#bucket, ref, row)
        return row
      })
      this.#sync(id, actorId)
      return view(result, offer)
    } catch (error) {
      signal?.throwIfAborted()
      if (!live()) throw denied()
      if (networkFailure(error)) throw new UserError('未能连接远程 MCP 服务完成验证，请检查网络后重试')
      if (error instanceof McpError && error.code === 'RATE_LIMITED') {
        throw new UserError('远程 MCP 服务暂时限制请求次数，请稍后重试')
      }
      throw error instanceof UserError ? error : invalid()
    } finally {
      this.#checks.delete(bridge)
      bridge.close()
    }
  }

  async change(id: string, actorId: string, action: 'enable' | 'disable' | 'remove', can: Check): Promise<void> {
    if (action === 'enable') {
      await this.#check(id, actorId, 'enable', can)
      return
    }
    if (action !== 'disable' && action !== 'remove') throw changed()
    offerFor(id)
    const ref = key(id, validId(actorId))
    this.#store.transaction(() => {
      if (this.#closed || !allowed(can)) throw denied()
      const row = this.#store.get<Saved>(this.#bucket, ref)
      if (!row) throw changed()
      if (action === 'remove') this.#store.delete(this.#bucket, ref)
      else this.#store.set(this.#bucket, ref, { ...row, enabled: false, revision: randomUUID() })
    })
    this.#sync(id, actorId)
  }

  #sync(id: string, actorId: string) {
    for (const binding of this.#bindings.values()) {
      if (binding.ctx.actorId === actorId) this.#mount(binding, id)
    }
  }

  #mount(binding: Binding, id: string) {
    const { manager, ctx, mounted, can, allowNetwork } = binding
    const ref = key(id, ctx.actorId)
    const row = this.#store.get<Saved>(this.#bucket, ref)
    const previous = mounted.get(id)
    if (!row?.enabled || ctx.signal?.aborted || !allowed(can)) return previous?.release()
    const offer = offerFor(id)
    const names = offer.tools.filter(name => this.#canUse(ctx.actorId, id, name))
    if (previous?.revision === row.revision && isDeepStrictEqual(previous.names, names)) return
    previous?.release()
    if (!names.length || row.manifest !== manifest(offer)) return
    const network = offer.kind === 'bundled' && providerTools(id).some(t => t.annotations.openWorldHint)
    const permitted = () => !network || (allowNetwork ? allowed(() => allowNetwork(id)) : id.startsWith('open-meteo'))
    const live = (actual: ToolContext) => !this.#closed && this.#bindings.get(manager) === binding &&
      !ctx.signal?.aborted && actual.main && actual.actorId === ctx.actorId && actual.taskId === ctx.taskId &&
      mounted.get(id)?.names === names && allowed(can) && this.#store.get<Saved>(this.#bucket, ref)?.revision === row.revision
    const bridge = this.#bridge(offer, row.bindingRef, live, () => network && live(ctx) && permitted() &&
      names.every(name => this.#canUse(ctx.actorId, id, name)))
    // Registration is synchronous, while the first call in each run opens a
    // fresh session and verifies the complete directory under that run's grant.
    let opening: Promise<Map<string, Tool>> | undefined
    const refs: string[] = []
    const release = () => {
      mounted.delete(id)
      bridge.close()
      for (const tool of refs) manager.unregister(tool)
    }
    mounted.set(id, { revision: row.revision, names, release })
    try {
      for (const spec of specsFor(offer)) {
        if (!names.includes(spec.name)) continue
        const active = (actual: ToolContext) => live(actual) && this.#canUse(ctx.actorId, id, spec.name)
        refs.push(manager.register({
          service: service(offer), bindingRef: row.bindingRef, name: spec.name, version: row.versions[spec.name],
          description: spec.description, inputSchema: spec.inputSchema, effect: 'read', available: () => active(ctx),
          execute: async (args, actual) => {
            if (!permitted()) return { outcome: 'not_started', code: 'MCP_NETWORK_DENIED' }
            if (!active(actual) || sanitizeValue(args, { source: 'tool' }).status !== 'complete' ||
                (offer.kind === 'registry' && !allowRemoteArgs(id, spec.name, args))) {
              return { outcome: 'not_started', code: 'DENIED' }
            }
            try {
              opening ??= verify(bridge, actual, offer, () => live(actual)).catch(error => { opening = undefined; throw error })
              const tool = (await opening).get(spec.name)
              if (!tool || tool.version !== row.versions[spec.name] || !active(actual)) {
                return { outcome: 'not_started', code: 'MCP_BINDING_CHANGED' }
              }
              if (!permitted()) return { outcome: 'not_started', code: 'MCP_NETWORK_DENIED' }
              const result = await tool.execute(args, actual)
              if (!active(actual)) return { outcome: 'not_started', code: 'DENIED' }
              if (!permitted()) return { outcome: 'not_started', code: 'MCP_NETWORK_DENIED' }
              return result
            } catch { return { outcome: 'not_started', code: 'MCP_UNAVAILABLE' } }
          },
        }))
      }
    } catch (error) {
      release()
      throw error
    }
  }

  bind(manager: ToolRegistry, ctx: ToolContext, can: Check, allowNetwork?: (id: string) => boolean): () => void {
    const old = this.#bindings.get(manager)
    if (this.#closed || !ctx.main || ctx.signal?.aborted || !allowed(can)) {
      if (old) this.#release(old)
      return () => {}
    }
    const lease = Symbol()
    const binding: Binding = old && old.ctx.actorId === ctx.actorId && old.ctx.taskId === ctx.taskId &&
      old.ctx.runId === ctx.runId && old.ctx.signal === ctx.signal && old.can === can && old.allowNetwork === allowNetwork
      ? old : { manager, ctx: { ...ctx }, can, allowNetwork, lease, mounted: new Map() }
    if (old && old !== binding) this.#release(old)
    binding.lease = lease
    this.#bindings.set(manager, binding)
    try {
      for (const offer of catalogue) this.#mount(binding, offer.id)
    } catch (error) {
      this.#release(binding)
      throw error
    }
    return () => { if (binding.lease === lease) this.#release(binding) }
  }

  #release(binding: Binding) {
    if (this.#bindings.get(binding.manager) !== binding) return
    this.#bindings.delete(binding.manager)
    for (const item of binding.mounted.values()) item.release()
  }

  close() {
    this.#closed = true
    for (const bridge of this.#checks) bridge.close()
    for (const binding of this.#bindings.values()) this.#release(binding)
  }
}
