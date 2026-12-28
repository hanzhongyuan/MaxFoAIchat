import { setTimeout as delay } from 'node:timers/promises'
import { sanitizeText } from '../../harness/copies/index.ts'
import { UserError } from '../http.ts'

const endpoint = 'https://registry.modelcontextprotocol.io/v0.1/servers'
const limit = 10
const maxBytes = 256 * 1024
const invalid = () => new UserError('官方 MCP 目录返回的内容无法读取，请稍后重试。')
const cancelled = () => new UserError('已取消 MCP 目录查询。')

interface Item {
  name: string
  version: string
  description: string
  source?: string
  kind: string
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// A repository address is only for copying. Never follow metadata links or expose launch configuration.
function repository(value: unknown) {
  if (!record(value) || typeof value.url !== 'string') return
  const url = value.url
  if (url.length > 256 || url.includes('..') ||
    !/^https:\/\/(?:github\.com|gitlab\.com|bitbucket\.org)\/[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*\/?$/.test(url)) return
  if (sanitizeText(url).status === 'complete') return url
}

function kind(server: Record<string, unknown>) {
  const packages = Array.isArray(server.packages) ? server.packages : []
  const transports = packages.map(p => record(p) && record(p.transport) && p.transport.type)
  if (transports.includes('streamable-http')) return 'HTTP 软件包 · 需自行启动并核对只读权限'
  if (transports.includes('stdio')) return 'stdio 软件包 · 当前无法直接接入'
  if (packages.length) return '软件包 · 需核对本机 HTTP 支持'
  if (Array.isArray(server.remotes) && server.remotes.length) return '远程服务 · 当前无法直接接入'
  return '接入方式待核实'
}

function project(data: unknown) {
  if (!record(data) || !Array.isArray(data.servers)) throw invalid()
  const items: Item[] = []
  for (const entry of data.servers.slice(0, limit)) {
    if (!record(entry) || !record(entry.server)) continue
    const meta = record(entry._meta) && entry._meta['io.modelcontextprotocol.registry/official']
    if (record(meta) && (meta.isLatest === false || (meta.status !== undefined && meta.status !== 'active'))) continue
    const { name, version, description, repository: repo } = entry.server
    if (typeof name !== 'string' || !/^[\w.-]{1,128}\/[\w.-]{1,128}$/.test(name) ||
      typeof version !== 'string' || !/^[\w.+-]{1,64}$/.test(version) || items.some(item => item.name === name) ||
      sanitizeText(name).status !== 'complete' || sanitizeText(version).status !== 'complete') continue
    const plain = typeof description === 'string' && description.length <= 512
      ? description.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : ''
    const safe = plain && !/[<>]|\b(?:https?|javascript|data):/iu.test(plain) && sanitizeText(plain).status === 'complete'
    const source = repository(repo)
    items.push({ name, version, kind: kind(entry.server), description: safe ? plain : '', ...(source && { source }) })
  }
  const cursor = record(data.metadata) && data.metadata.nextCursor
  return { items, more: data.servers.length > limit || (typeof cursor === 'string' && !!cursor.trim()) }
}

async function request(url: string, signal: AbortSignal, fetchImpl: typeof fetch) {
  const response = await fetchImpl(url, {
    method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error',
    cache: 'no-store', referrerPolicy: 'no-referrer', signal,
  })
  const redirected = response.redirected || (response.url && response.url !== url)
  if (signal.aborted || redirected || response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    signal.throwIfAborted()
    if (redirected) throw invalid()
    if (response.status === 429) throw new UserError('官方 MCP 目录查询过于频繁，请稍后再试。')
    if ([408, 500, 502, 503, 504].includes(response.status)) throw new Error('temporary')
    throw invalid()
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (!response.body || type !== 'application/json' || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw invalid()
  }
  const parts: Uint8Array[] = []
  let bytes = 0
  for await (const part of response.body) {
    signal.throwIfAborted()
    bytes += part.byteLength
    if (bytes > maxBytes) throw invalid()
    parts.push(part)
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))
    return project(JSON.parse(text))
  } catch { throw invalid() }
}

/** Only a submitted keyword goes to the registry. No account, workspace or model context is required. */
export async function searchMcp(query: string, signal?: AbortSignal, fetchImpl: typeof fetch = globalThis.fetch) {
  const term = typeof query === 'string' && query.length <= 80 ? query.trim() : ''
  if (!term || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+/-]*$/u.test(term) ||
      term.includes('//') || sanitizeText(term).status !== 'complete') {
    throw new UserError('请输入 1 至 80 个字符的公开关键词，请勿填写网址、凭据或命令。')
  }
  const url = new URL(endpoint)
  url.search = new URLSearchParams({ search: term, limit: String(limit), version: 'latest' }).toString()
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw cancelled()
    const timeout = AbortSignal.timeout(5000)
    const active = signal ? AbortSignal.any([timeout, signal]) : timeout
    // A transport supplied by the host may not settle immediately on abort.
    const stopped = Promise.withResolvers<never>()
    const stop = () => stopped.reject(active.reason)
    active.addEventListener('abort', stop, { once: true })
    try {
      return await Promise.race([request(url.href, active, fetchImpl), stopped.promise])
    } catch (error) {
      if (signal?.aborted) throw cancelled()
      if (error instanceof UserError) throw error
      if (attempt) throw new UserError('暂时无法连接官方 MCP 目录，请检查网络后重试。')
    } finally { active.removeEventListener('abort', stop) }
    try { await delay(250, undefined, { signal }) } catch { throw cancelled() }
  }
}
