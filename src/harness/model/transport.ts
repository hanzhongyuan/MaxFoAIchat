import { harnessFunction } from '../parts/index.ts'
import { Completion, chatPayload, endpoint, nonempty, object, vectors } from './codec.ts'
import { submitted } from './submission.ts'
import type { EmbeddingRequest, ModelConfig, ModelMessage, ModelOptions, ModelRequest, ProposedCall } from './types.ts'

type Request = ModelRequest | EmbeddingRequest
export type Outcome =
  | { status: 'ok'; vectors?: number[][]; calls?: ProposedCall[] }
  | { status: 'invalid'; reason: string }
  | { status: 'unknown'; reason: string; beforeHeaders?: 'disconnected' | 'unconfirmed'; interruptedProposal?: true }
  | { status: 'unavailable'; reason: string; issue?: 'model-not-found' | 'effort-rejected' }
  | { status: 'rejected'; retryMs: number }

// A status alone is ambiguous. Accept a named provider code or an exact short
// compatibility response, never a substring of free text or an echoed prompt.
function serviceIssue(status: number, body: unknown, request: Request) {
  if (!('messages' in request) || !object(body)) return
  const error = object(body.error) ? body.error : { message: body.error }
  const { code, param, message } = error
  if (status === 404 && (param == null || param === 'model') &&
      (code === 'model_not_found' || (code == null && message === 'model_not_found'))) return 'model-not-found'
  if ((status === 400 || status === 422) && request.config.reasoningEffort &&
      (param == null || param === 'reasoning_effort') &&
      (code === 'unsupported_reasoning_effort' ||
        (param === 'reasoning_effort' && (code === 'unsupported_parameter' || code === 'unsupported_value')) ||
        (code == null && message === 'unsupported reasoning_effort'))) return 'effort-rejected'
}

export function retryAfter(header: string | null, now: number): number {
  if (!header) return 0
  const value = header.trim()
  if (/^\d+$/.test(value)) return Math.min(Number.MAX_SAFE_INTEGER, Number(value) * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : 0
}

/** Keep response allocation bounded, including JSON and error bodies. */
async function* chunks(response: Response, limit: number) {
  if (!response.body) throw new Error('Missing body')
  const reader = response.body.getReader()
  const utf8 = new TextDecoder('utf-8', { fatal: true })
  let done = false
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      limit -= chunk.value.byteLength
      if (limit < 0) throw new Error('Model response too large')
      yield utf8.decode(chunk.value, { stream: true })
    }
    done = true
    yield utf8.decode()
  } finally {
    if (!done) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function json(response: Response, limit = 32 * 1024 * 1024): Promise<unknown> {
  let result = ''
  for await (const text of chunks(response, limit)) result += text
  return JSON.parse(result)
}

/** One bounded, read-only check. The local adapter has no receipt or credential API.
 * A fresh list proves reachability and advertised model identity, never original billing. */
async function builtinLocalModelAvailable(config: ModelConfig, signal: AbortSignal, read = fetch): Promise<boolean> {
  if (config.provider !== 'openai-compatible' || config.credentialRef !== undefined || signal.aborted) return false
  try {
    const url = endpoint(config, 'models')
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) return false
    const response = await read(url, {
      method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
      headers: { accept: 'application/json' },
    })
    if (response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
        !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') ||
        ![null, '0'].includes(response.headers.get('age'))) {
      void response.body?.cancel().catch(() => {})
      return false
    }
    const list = await json(response, 256 * 1024)
    return !signal.aborted && object(list) && !('error' in list) && list.object === 'list' &&
      Array.isArray(list.data) && list.data.some(item => object(item) && item.object === 'model' && item.id === config.model)
  } catch { return false }
}

/** SSE records can split at any byte, including inside UTF-8 or a CRLF pair. */
async function consumeEvents(response: Response, target: Completion, onDelta?: (text: string) => void) {
  let line = ''
  const data: string[] = []
  let skipLf = false
  for await (const text of chunks(response, 32 * 1024 * 1024)) {
    for (const char of text) {
      if (skipLf && char === '\n') { skipLf = false; continue }
      skipLf = char === '\r'
      if (!skipLf && char !== '\n') {
        if (line.length > 4 * 1024 * 1024) throw new Error('Event too large')
        line += char
        continue
      }
      if (!line && data.length) {
        const payload = data.join('\n')
        data.length = 0
        if (payload.trim() === '[DONE]') return
        target.add(JSON.parse(payload), true, onDelta)
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''))
      }
      line = ''
    }
  }
  if (line || data.length) throw new Error('Incomplete event')
}

export interface Transmission {
  send: (info: Completion, signal: AbortSignal, id: string) => Promise<Outcome>
}

// Keep a possible prefix across arbitrary delta boundaries. The complete record is
// also checked before persistence, including the tool arguments and response id.
function protectOutput(secret: string | undefined, signal: AbortSignal, emit?: (delta: string) => void) {
  let suffix = ''
  const delta = (text: string) => {
    if (!emit || signal.aborted) return
    if (!secret) { emit(text); return }
    const combined = suffix + text
    if (combined.includes(secret)) throw new Error('Credential reflection')
    let n = Math.min(combined.length, secret.length - 1)
    while (n && !secret.startsWith(combined.slice(-n))) --n
    suffix = combined.slice(combined.length - n)
    if (combined.length > n) emit(combined.slice(0, combined.length - n))
  }
  const finish = (info: Completion) => {
    if (secret && [info.text, info.id, info.model, info.finish, ...Array.from(info.pieces.values())
      .flatMap(piece => [piece.id, piece.name, piece.args])].some(field => field?.includes(secret))) {
      info.text = ''
      info.id = info.model = info.finish = undefined
      info.pieces.clear()
      throw new Error('Credential reflection')
    }
    if (suffix && !signal.aborted) emit?.(suffix)
  }
  return { delta, finish }
}

/** Build and validate the entire request before claiming a billable send. */
function builtinPrepareHTTP(request: Request, messages: readonly ModelMessage[],
                            options: ModelOptions, now: () => number): Transmission {
  const config = request.config
  const url = endpoint(config, 'input' in request ? 'embeddings' : 'chat/completions')
  const secret = config.credentialRef && options.credential?.(config.credentialRef)
  if (config.credentialRef !== undefined && (!nonempty(secret) || secret.length > 8192)) {
    throw new Error('Missing model credential')
  }
  const headers = new Headers({ 'content-type': 'application/json' })
  if (secret) headers.set('authorization', 'Bearer ' + secret)
  const chat = 'messages' in request ? chatPayload(request, messages) : undefined
  const body = JSON.stringify('input' in request
    ? { model: config.model, input: request.input, dimensions: request.dimensions }
    : chat!.body)
  return {
    async send(info, signal, id) {
      headers.set('X-Client-Request-Id', id)
      let response: Response
      try {
        if (chat) submitted('chat', body)
        response = await (options.fetch ?? fetch)(url, {
          method: 'POST', body, headers, signal, redirect: 'error', credentials: 'omit',
        })
      } catch (error) {
        const cause = object(error) && object(error.cause) ? error.cause : error
        const disconnected = object(cause) && (cause.code === 'UND_ERR_SOCKET' || cause.code === 'ECONNRESET')
        return { status: 'unknown', reason: '未收到模型响应，无法核实是否受理',
          beforeHeaders: disconnected ? 'disconnected' : 'unconfirmed' }
      }
      const requestId = response.headers.get('x-request-id')
      const output = protectOutput(secret, signal, 'messages' in request ? request.onDelta : undefined)
      if (!response.ok) {
        if (requestId && !(secret && requestId.includes(secret))) info.id = requestId
        if (!requestId && 'messages' in request && request.regeneration && !secret &&
            options.interruptedProposal?.(response) === true) {
          return { status: 'unknown', reason: '本地生成未返回完整结果', interruptedProposal: true }
        }
        const error = await json(response, 65536).catch(() => undefined)
        if (options.isTemporaryRejection?.({ status: response.status, headers: response.headers, error }) === true) {
          return { status: 'rejected', retryMs: retryAfter(response.headers.get('retry-after'), now()) }
        }
        if ([400, 401, 403, 404, 405, 413, 415, 422].includes(response.status)) {
          return { status: 'unavailable', issue: serviceIssue(response.status, error, request),
            reason: '模型配置、权限或输入不可用 (HTTP ' + response.status + ')' }
        }
        return { status: 'unknown', reason: '服务未确认是否受理' }
      }
      try {
        if ('input' in request) {
          const result = vectors(await json(response), request, info)
          info.finish = 'stop'
          return { status: 'ok', vectors: result }
        }
        const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
        if (mime === 'text/event-stream' || (config.stream && !mime)) {
          await consumeEvents(response, info, output.delta)
        } else {
          info.add(await json(response), false, output.delta)
        }
        if (!info.finish) return { status: 'unknown', reason: '未收到结束原因' }
        if (info.pieces.size || info.finish === 'tool_calls') {
          try {
            return { status: 'ok', calls: info.proposals(chat!.byName) }
          } catch {
            return { status: 'invalid', reason: '本地校验失败，未执行工具调用' }
          }
        }
        if (info.finish !== 'stop' && info.finish !== 'length') {
          return { status: 'invalid', reason: '模型未完成请求' }
        }
        return { status: 'ok' }
      } finally {
        if (!info.id && requestId) info.id = requestId
        output.finish(info)
      }
    },
  }
}

/** The built-in fixture neither contacts a service nor simulates evidence of execution. */
function builtinPrepareFixture(request: Request, options: ModelOptions): Transmission {
  return {
    async send(info, signal, id) {
      info.id = id
      info.model = request.config.model
      signal.throwIfAborted()
      if ('input' in request) {
        // Local hashed character bags for deterministic integration exercises only.
        const rows = request.input.map(input => {
          const vector = Array<number>(request.dimensions ?? 128).fill(0)
          for (const char of input.normalize('NFKC').toLowerCase()) {
            vector[char.codePointAt(0)! % vector.length]++
          }
          const norm = Math.sqrt(vector.reduce((n, v) => n + v * v, 0)) || 1
          return vector.map(v => v / norm)
        })
        info.finish = 'stop'
        return { status: 'ok', vectors: rows }
      }
      const prompt = request.messages.findLast(m => m.role === 'user')?.content ?? ''
      const answer = options.simulate
        ? await options.simulate(request)
        : '【本地模拟】已收到你的请求：' + prompt
      signal.throwIfAborted()
      if (typeof answer === 'string') {
        info.text = answer
        request.onDelta?.(answer)
        info.finish = 'stop'
        return { status: 'ok' }
      }
      if (!answer.length || answer.some(c => !c.id || !request.tools?.some(t => c.ref === t.ref)) ||
          new Set(answer.map(c => c.id)).size !== answer.length) {
        return { status: 'invalid', reason: '模拟调用不匹配当前工具' }
      }
      info.finish = 'tool_calls'
      return { status: 'ok', calls: answer }
    },
  }
}

export const prepareHTTP = harnessFunction('prepareHTTP', builtinPrepareHTTP, import.meta.url)
export const localModelAvailable = harnessFunction('localModelAvailable', builtinLocalModelAvailable, import.meta.url)
export const prepareFixture = harnessFunction('prepareFixture', builtinPrepareFixture, import.meta.url)
