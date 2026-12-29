import { harnessClass, harnessFunction } from '../parts/index.ts'
import { createHash } from 'node:crypto'
import type {
  EmbeddingRequest, ModelConfig, ModelMessage, ModelRequest, ProposedCall, Usage,
} from './types.ts'

export function fingerprint(input: unknown): string {
  const data = JSON.stringify(input, (_, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
    }
    if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('Invalid number')
    return v
  })
  return createHash('sha256').update(data).digest('hex')
}

export const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x)
export const nonempty = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0
const identifier = /^[A-Za-z0-9_-]{1,64}$/
const tokenCount = (n: unknown): number | undefined =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined

export function endpoint(config: ModelConfig, method: 'chat/completions' | 'embeddings' | 'models'): string {
  const url = new URL(config.baseURL ?? '')
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    throw new Error('Model endpoint must be HTTPS or a loopback address')
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + method
  return url.href
}

/** Reject incomplete or ambiguously paired histories before sending anything. */
export function checkHistory(messages: readonly ModelMessage[]) {
  if (!messages.length) throw new Error('Missing input')
  const pending = new Set<string>()
  const seen = new Set<string>()
  for (const m of messages) {
    if (!['system', 'user', 'assistant', 'tool'].includes(m.role) ||
      typeof m.content !== 'string' || (m.images?.length && m.role !== 'user') ||
      m.images?.some(s => !/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(s))) {
      throw new Error('Invalid message')
    }
    if (m.role === 'tool') {
      if (!m.callId || !pending.delete(m.callId)) throw new Error('Unmatched tool response')
    } else if (pending.size || m.callId !== undefined) throw new Error('Incomplete tool exchange')
    for (const call of m.calls ?? []) {
      if (m.role !== 'assistant' || !nonempty(call.id) || !nonempty(call.ref) ||
          seen.has(call.id) || !object(call.args)) throw new Error('Invalid tool exchange')
      pending.add(call.id)
      seen.add(call.id)
    }
  }
  if (pending.size) throw new Error('Missing tool results')
}

/** Keep long, punctuation-rich tool references local. Expose a unique alias to the model. */
function builtinChatPayload(request: ModelRequest, messages: readonly ModelMessage[]) {
  const byName = new Map<string, string>()
  const byRef = new Map<string, string>()
  const alias = (ref: string) => 'tool_' + fingerprint(ref).slice(0, 24)
  const tools = (request.tools ?? []).map(t => {
    let name = identifier.test(t.name) ? t.name : alias(t.ref)
    if (byName.has(name)) name = alias(t.ref)
    if (!nonempty(t.ref) || !object(t.inputSchema) || byRef.has(t.ref) || byName.has(name)) {
      throw new Error('Invalid tool definition')
    }
    byName.set(name, t.ref)
    byRef.set(t.ref, name)
    return { type: 'function', function: { name, description: t.description, parameters: t.inputSchema } }
  })
  const { config } = request
  const body = {
    model: config.model,
    reasoning_effort: config.reasoningEffort,
    max_tokens: config.maxTokens,
    stream: config.stream ?? false,
    tools: tools.length ? tools : undefined,
    messages: messages.map(m => ({
      role: m.role,
      content: m.images?.length ? [
        { type: 'text', text: m.content },
        ...m.images.map(url => ({ type: 'image_url', image_url: { url } })),
      ] : m.content,
      tool_call_id: m.callId,
      tool_calls: m.calls?.length ? m.calls.map(c => ({
        id: c.id, type: 'function',
        function: { name: byRef.get(c.ref) ?? alias(c.ref), arguments: JSON.stringify(c.args) },
      })) : undefined,
    })),
  }
  return { body, byName }
}

type ToolPiece = { id: string; name: string; args: string }

class BuiltinCompletion {
  id?: string
  model?: string
  usage?: Usage
  text = ''
  finish?: string
  readonly pieces = new Map<number, ToolPiece>()

  readMetadata(payload: Record<string, unknown>) {
    if (nonempty(payload.id)) {
      if (this.id && this.id !== payload.id) throw new Error('Mixed response IDs')
      this.id = payload.id
    }
    if (nonempty(payload.model)) {
      if (this.model && this.model !== payload.model) throw new Error('Mixed response models')
      this.model = payload.model
    }
    if (object(payload.usage)) {
      const { prompt_tokens, completion_tokens, total_tokens } = payload.usage
      const usage = {
        input: tokenCount(prompt_tokens),
        output: tokenCount(completion_tokens),
        total: tokenCount(total_tokens),
      }
      if (Object.values(usage).some(n => n !== undefined)) this.usage = usage
    }
  }

  add(payload: unknown, stream: boolean, delta?: (text: string) => void) {
    if (!object(payload) || payload.error || !Array.isArray(payload.choices)) {
      throw new Error('Invalid response')
    }
    this.readMetadata(payload)
    if (!payload.choices.length && stream && object(payload.usage)) return
    const choice: unknown = payload.choices[0]
    if (this.finish || payload.choices.length !== 1 || !object(choice) ||
      (choice.index !== undefined && choice.index !== 0)) throw new Error('Ambiguous response')
    const message = stream ? choice.delta : choice.message
    if (!object(message) || (message.role != null && message.role !== 'assistant') ||
        message.function_call != null || message.refusal) throw new Error('Invalid assistant response')
    if (message.content != null) {
      if (typeof message.content !== 'string') throw new Error('Invalid output')
      this.text += message.content
      if (message.content) delta?.(message.content)
    }
    if (message.tool_calls != null) {
      if (!Array.isArray(message.tool_calls)) throw new Error('Invalid tool calls')
      for (const [i, item] of message.tool_calls.entries()) {
        if (!object(item) || (item.type !== undefined && item.type !== 'function')) {
          throw new Error('Invalid tool type')
        }
        const index = stream ? item.index : i
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 128) {
          throw new Error('Invalid tool index')
        }
        const part = this.pieces.get(index) ?? { id: '', name: '', args: '' }
        if (item.id != null) {
          if (!nonempty(item.id) || (part.id && part.id !== item.id)) throw new Error('Mixed tool IDs')
          part.id = item.id
        }
        if (item.function != null) {
          if (!object(item.function)) throw new Error('Invalid tool definition')
          for (const [key, field] of [['name', 'name'], ['args', 'arguments']] as const) {
            const value = item.function[field]
            if (value != null) {
              if (typeof value !== 'string') throw new Error('Invalid call fragment')
              part[key] += value
            }
          }
        }
        this.pieces.set(index, part)
      }
    }
    if (nonempty(choice.finish_reason)) this.finish = choice.finish_reason
  }

  /** Release no calls until every fragment has a verified ID, name and complete object. */
  proposals(byName: ReadonlyMap<string, string>): ProposedCall[] {
    if (this.finish !== 'tool_calls' || !this.pieces.size) throw new Error('Incomplete tool stream')
    const calls: ProposedCall[] = []
    const ids = new Set<string>()
    for (let i = 0; i < this.pieces.size; ++i) {
      const part = this.pieces.get(i)
      const ref = part && byName.get(part.name)
      if (!part?.id || !ref || ids.has(part.id)) throw new Error('Unmatched tool')
      const args: unknown = JSON.parse(part.args)
      if (!object(args)) throw new Error('Invalid tool arguments')
      calls.push({ id: part.id, ref, args })
      ids.add(part.id)
    }
    return calls
  }
}

export function vectors(payload: unknown, request: EmbeddingRequest, info: Completion) {
  if (!object(payload) || !Array.isArray(payload.data) || payload.data.length !== request.input.length) {
    throw new Error('Missing embeddings')
  }
  info.readMetadata(payload)
  const result: number[][] = []
  let size = request.dimensions
  for (const row of payload.data as unknown[]) {
    if (!object(row) || !Array.isArray(row.embedding) || !row.embedding.length ||
      !row.embedding.every(Number.isFinite) || typeof row.index !== 'number' ||
      !Number.isInteger(row.index) || row.index < 0 || row.index >= payload.data.length ||
      result[row.index]) throw new Error('Invalid embedding')
    size ??= row.embedding.length
    if (row.embedding.length !== size) throw new Error('Embedding dimension mismatch')
    result[row.index] = row.embedding
  }
  return result
}

export type Completion = BuiltinCompletion
export const Completion = harnessClass('ModelCompletion', BuiltinCompletion, import.meta.url)
export const chatPayload = harnessFunction('chatPayload', builtinChatPayload, import.meta.url)
