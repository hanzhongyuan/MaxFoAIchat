import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ValidateFunction } from 'ajv'
import type { McpOffer } from '../../shared/mcp-market.ts'

type Fields = Record<string, unknown>
// An upstream search negotiates MCP, lists the tool and queries it within
// one budget. Give the enclosing layers time to propagate an actual outcome.
export const publicSearchTimeoutMs = 35_000
export type Context = { fetch: typeof fetch, signal: AbortSignal }
type Answer = { text: string, data: Fields }
type Definition = {
  name: string
  description: string
  inputSchema: Fields
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: boolean }
}
type Handler = (args: Fields, ctx: Context) => Answer | Promise<Answer>
export type Provider = {
  offer: McpOffer
  entries: { definition: Definition, call: Handler }[]
}

export function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Only curated local schemas are compiled. Validate again at the endpoint for direct MCP clients.
const schemas = new Ajv2020({ strict: true, ownProperties: true, addUsedSchema: false })
export class ProviderError extends Error {}
/** Only known temporary provider conditions are eligible for the enclosing read retry policy. */
export class ProviderUnavailable extends ProviderError {
  readonly status: 429 | 503
  readonly retryAfterMs?: number
  constructor(status: 429 | 503, retryAfterMs?: number) {
    super(status === 429 ? '检索服务暂时限流，请稍后再试。' : '检索服务暂时不可用，请稍后再试。')
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}
export function schema(properties: Fields, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false }
}
export function tool<T extends Fields>(name: string, description: string, inputSchema: Fields,
  run: (args: T, context: Context) => ReturnType<Handler>, online = false): Provider['entries'][number] {
  let validate: ValidateFunction<T> | undefined
  return {
    definition: { name, description, inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: online } },
    call(args, context) {
      validate ??= schemas.compile<T>(inputSchema)
      if (!validate(args)) throw new ProviderError('参数不符合工具说明，请检查输入字段、类型和取值范围。')
      return run(args, context)
    },
  }
}

export function provider(info: Pick<McpOffer, 'id'|'name'|'description'|'source'|'permission'|'keywords'|'note'>,
  entries: Provider['entries']): Provider {
  return { entries, offer: {
    ...info, serverName: 'maxfo-addon-' + info.id, version: '1.0.0', tools: entries.map(t => t.definition.name),
    kind: 'bundled', installable: true, automatic: true,
  } }
}

// Enforce actual decoded size even when Content-Length is absent or describes compressed bytes.
export async function boundedJson(message: Request | Response, max: number, signal: AbortSignal): Promise<unknown> {
  const body = message.body
  if (!body || Number(message.headers.get('content-length')) > max) {
    void body?.cancel().catch(() => {})
    throw new ProviderError('数据为空或超过大小限制。')
  }
  const reader = body.getReader()
  const stop = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', stop, { once: true })
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > max) throw new ProviderError('数据超过大小限制。')
      if (value.byteLength) parts.push(value)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}

export function isoDay(date: string) {
  const ms = Date.parse(date + 'T00:00:00.000Z')
  if (!/^(?!0000)\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== date) throw new ProviderError('日期无效。')
  return ms
}
