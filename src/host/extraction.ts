import type { PlainMessage } from '../app/sync/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Settings } from '../shared/api.ts'
import { modelSelection } from '../shared/model-catalog.ts'
import { coreAgents } from '../shared/system-agents.ts'
import { ModelManager, type ModelOptions } from '../harness/model/index.ts'
import { createMemoryModel, MemoryError, MemoryManager, type MemorySource } from '../harness/memory/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { digest, string } from './config.ts'
import { UserError } from './http.ts'
import { embed } from './embeddings.ts'
import { localModelFetch, modelFor } from './prompts.ts'
import { isProject } from './rooms.ts'
import type { SystemRolePort } from '../shared/system-roles.ts'
import { runRoleModel } from './role-invocation.ts'

export interface LibraryOptions {
  systemRoles?: SystemRolePort
  specialPrompt?: (workId:string) => string
  settings?: () => Settings
  fetch?: typeof globalThis.fetch
  credential?: ModelOptions['credential']
}

function unavailable(): never {
  throw new UserError('请在设置中选择并授权记忆模型')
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

function memoryModel(options: LibraryOptions) {
  const settings = options.settings?.()
  if (!settings || modelSelection(settings.model, 'memory').provider === 'demo') return unavailable()
  return modelFor(settings, 'memory')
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
  const config = memoryModel(options)
  const profile = options.systemRoles?.profile('memory')
  const special = options.specialPrompt?.(source.id)
  const live = () => {
    try { return !signal.aborted && active() && memoryModel(options).revision === config.revision }
    catch { return false }
  }
  const models = new ModelManager(store, {
    timeoutMs: 180_000, credential: options.credential,
    authorize: req => live() && req.actorId === actorId && req.config.revision === config.revision &&
      ['memory.extract', 'memory.check', 'memory.compare'].includes(req.purpose ?? '') && !req.tools?.length,
    fetch: async (url, init) => {
      await verifyAudience()
      if (!live()) throw new UserError('提炼所需的授权或模型已变化')
      return (options.fetch ?? localModelFetch)(url, { ...init, redirect: 'error' })
    },
  })
  const manager = new MemoryManager(store, {
    embed,
    ...createMemoryModel({ manager: {
      complete: request => runRoleModel(options.systemRoles,profile,
        request.purpose === 'memory.extract' ? '提炼记忆' : request.purpose === 'memory.check' ? '核对记忆原文' : '比较记忆关系',
        models,request),
      discard: id => models.discard(id),
    }, config, signal, roleInstruction: [profile?.instructions ?? coreAgents.memory.instructions,special].filter(Boolean).join('\n\n') }),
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
