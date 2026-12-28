import type { McpOffer } from '../../shared/mcp-market.ts'
import { boundedJson, ProviderError, ProviderUnavailable, publicSearchTimeoutMs, record, type Provider } from './provider-kit.ts'
import { localProviders } from './provider-local.ts'
import { weatherProviders } from './provider-weather.ts'
import { marketProviders } from './provider-market.ts'
import { exaProviders } from './provider-exa.ts'
import { productProviders } from './provider-products.ts'

const catalogue = [...weatherProviders, ...localProviders, ...marketProviders, ...productProviders, ...exaProviders]
const byId = new Map(catalogue.map(p => [p.offer.id, p]))
const services = new Map(catalogue.map(p => ['https://maxfo-tools.invalid/' + p.offer.id + '/mcp', p]))
export const providers: readonly McpOffer[] = Object.freeze(catalogue.map(({ offer }) => {
  Object.freeze(offer.tools)
  Object.freeze(offer.keywords)
  return Object.freeze(offer)
}))

export function providerTools(id: string): readonly Provider['entries'][number]['definition'][] {
  return structuredClone(byId.get(id)?.entries.map(e => e.definition) ?? [])
}

const maxBytes = 16 * 1024
const protocolVersion = '2025-11-25'
function error(id: unknown, code: number, message: string) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message } })
}

async function dispatch(provider: Provider, rpc: unknown, fetchImpl: typeof fetch, signal: AbortSignal) {
  if (!record(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || 'result' in rpc || 'error' in rpc) {
    return error(null, -32600, 'Invalid Request')
  }
  const { method, id, params = {} } = rpc
  if (id === undefined && method.startsWith('notifications/')) return new Response(null, { status: 202 })
  if (!Number.isSafeInteger(id) && !(typeof id === 'string' && id.length > 0 && id.length <= 1024)) {
    return error(null, -32600, 'Invalid Request')
  }
  if (!record(params)) return error(id, -32602, 'Invalid params')
  const { offer, entries } = provider
  const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
  const capabilities = { tools: { listChanged: false } }
  const serverInfo = { name: offer.serverName, version: offer.version }
  switch (method) {
    case 'initialize':
      if (typeof params.protocolVersion !== 'string') return error(id, -32602, 'Invalid protocol version')
      return ok({ protocolVersion, capabilities, serverInfo })
    case 'ping': return ok({})
    case 'tools/list':
      if ('cursor' in params) return error(id, -32602, 'Invalid cursor')
      return ok({ tools: entries.map(t => t.definition) })
    case 'tools/call': {
      const entry = entries.find(t => t.definition.name === params.name)
      const args = params.arguments ?? {}
      if (!entry || !record(args)) return error(id, -32602, 'Invalid tool request')
      try {
        signal.throwIfAborted()
        const { text, data } = await entry.call(args, { fetch: fetchImpl, signal })
        signal.throwIfAborted()
        const evidence = { provider: offer.id, version: offer.version, tool: entry.definition.name,
          source: offer.source, checkedAt: new Date().toISOString() }
        return ok({ content: [{ type: 'text', text }], structuredContent: { ...data, evidence } })
      } catch (cause) {
        signal.throwIfAborted()
        if (cause instanceof ProviderUnavailable) {
          const retry = cause.retryAfterMs
          return new Response(null, {status:cause.status, headers:retry && Number.isFinite(retry) && retry > 0
            ? {'Retry-After':String(Math.ceil(retry / 1000))} : undefined})
        }
        const text = cause instanceof ProviderError ? cause.message : '工具暂时不可用，未获得可核验的结果。'
        return ok({ isError: true, content: [{ type: 'text', text }] })
      }
    }
    default: return error(id, -32601, 'Method not found')
  }
}

/** Stateless, in-process MCP. A miss never falls through to a network fetch. */
export function createProviderFetch(fetchImpl: typeof fetch = globalThis.fetch): typeof fetch {
  // The anonymous search endpoint may refuse concurrent queries. Each mounted
  // provider owns its own queue. Other services and tasks stay independent.
  let searchTail = Promise.resolve()
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const provider = services.get(url)
    if (!provider) return new Response(null, { status: 404 })
    if (typeof init?.body === 'string' && Buffer.byteLength(init.body) > maxBytes) return new Response(null, { status: 413 })
    const request = new Request(input, init)
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return new Response(null, { status: 415 })
    }
    // A city forecast shares the bridge's 15 s budget between geocoding and forecasting.
    const timeout = provider.offer.id === 'exa-web' ? publicSearchTimeoutMs + 1000 :
      provider.entries.some(entry => entry.definition.annotations.openWorldHint) ? 14_000 : 9000
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeout)])
    let rpc
    try { rpc = await boundedJson(request, maxBytes, signal) }
    catch (cause) {
      signal.throwIfAborted()
      if (cause instanceof ProviderError) return new Response(null, { status: 413 })
      return error(null, -32700, 'Parse error')
    }
    if (provider.offer.id !== 'exa-web' || !record(rpc) || rpc.method !== 'tools/call') {
      return dispatch(provider, rpc, fetchImpl, signal)
    }
    const turn = searchTail.then(() => {
      signal.throwIfAborted()
      return dispatch(provider, rpc, fetchImpl, signal)
    })
    searchTail = turn.then(() => {}, () => {})
    return turn
  }
}
