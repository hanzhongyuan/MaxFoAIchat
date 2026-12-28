import type { PlainMessage } from '../app/sync/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Settings } from '../shared/api.ts'
import { ModelManager } from '../harness/model/index.ts'
import { createMemoryModel, MemoryError, MemoryManager, type MemorySource } from '../harness/memory/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { digest, string } from './config.ts'
import { UserError } from './http.ts'
import { embed } from './embeddings.ts'
import { modelFor } from './prompts.ts'
import { isProject } from './rooms.ts'

export interface LibraryOptions {
  settings?: () => Settings
  fetch?: typeof globalThis.fetch
}

function unavailable(): never {
  throw new UserError('请在设置中选择并授权本机记忆模型')
}

/** Only the identity of the immutable source is used to suppress repeat extraction.
 * No quote or model-generated offset is part of this identity. */
export function sourceId(scopeId: string, message: PlainMessage): string {
  return digest(JSON.stringify(['memory.source.v1', scopeId, message.conversationId, message.id, message.senderId, 1]))
}

export function original(message: PlainMessage): boolean {
  return message.status === 'sent' && message.mode === 'message' && !message.agentId &&
    !message.attachmentIds?.length && !message.data
}

export function readSource(account: string, scopeId: string, room: ConversationView, message?: PlainMessage): MemorySource {
  const sameScope = isProject(room) ? scopeId === room.id :
    scopeId === account && room.kind !== 'agent' && message?.senderId === account
  if (!sameScope || !message || !original(message) || room.id !== message.conversationId ||
      room.asAgentId || !room.memberIds.includes(account) || message.revision !== room.revision) {
    throw new UserError('请选择当前范围内有权提炼的真人原消息')
  }
  const text = string(message.text, 100_000)
  if (sanitizeText(text, { source: 'text' }).status !== 'complete') {
    throw new UserError('原消息含凭据或受限信息，未交给模型')
  }
  return { id: sourceId(scopeId, message), version: 1, speaker: message.senderId, text, kind: 'original' }
}

function local(options: LibraryOptions) {
  const settings = options.settings?.()
  if (settings?.model.provider !== 'local') return unavailable()
  const config = modelFor(settings, 'memory')
  let url: URL
  try { url = new URL(config.baseURL!) } catch { return unavailable() }
  if (!['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash) return unavailable()
  return config
}

interface Selection {
  actorId: string
  scopeId: string
  source: MemorySource
  store: Store
  signal: AbortSignal
  active: () => boolean
  verifyAudience: () => Promise<void>
}

/** No implicit analysis on sync. A time-limited model capability belongs to this
 * selected message only. Signed proposals are emitted later by the library. */
export async function analyzeSelected(options: LibraryOptions, selection: Selection) {
  const { actorId, scopeId, source, signal, store, active, verifyAudience } = selection
  const config = local(options)
  const live = () => {
    try { return !signal.aborted && active() && local(options).revision === config.revision }
    catch { return false }
  }
  const models = new ModelManager(store, {
    timeoutMs: 180_000,
    authorize: req => live() && req.actorId === actorId && req.config.revision === config.revision &&
      ['memory.extract', 'memory.check', 'memory.compare'].includes(req.purpose ?? '') && !req.tools?.length,
    fetch: async (url, init) => {
      await verifyAudience()
      if (!live()) throw new UserError('提炼所需的授权或模型已变化')
      return (options.fetch ?? fetch)(url, { ...init, redirect: 'error' })
    },
  })
  const manager = new MemoryManager(store, {
    embed,
    ...createMemoryModel({ manager: models, config, signal }),
    authorize: (ctx, action, sid, ref) => {
      if (!live() || sid !== scopeId || ctx.scopeId !== scopeId || ctx.actorId !== actorId) return false
      if (action === 'extract' || action === 'source') return !ref || ref === source.id
      return ['read', 'model', 'review', 'propose'].includes(action)
    },
  })
  try {
    const proposals = await manager.analyze({ actorId, scopeId, purpose: 'memory.extract' }, source)
    if (!live()) throw new UserError('提炼已停止，或模型设置发生变化')
    return { proposals, live }
  } catch (error) {
    if (!live()) throw new UserError('提炼已停止，或模型设置发生变化')
    if (error instanceof UserError) throw error
    if (error instanceof MemoryError) throw new UserError('两轮提炼未能核实原文，请人工检查后再试')
    throw new UserError('记忆模型未能完成核对，未生成候选')
  }
}
