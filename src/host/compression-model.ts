import { harnessFunction } from '../harness/parts/index.ts'
import { ContextBuilder, ContextUnavailable, type ContextBlock, type ContextOptions, type ContextScope, type ContextSource } from '../harness/context/index.ts'
import { ModelManager } from '../harness/model/index.ts'
import { AgentLoop, LoopGuard } from '../harness/runtime/index.ts'
import type { ApprovalWait } from '../harness/runtime/approval-wait.ts'
import { SqliteStore, type Store } from '../kernel/store/index.ts'
import type { Settings } from '../shared/api.ts'
import { coreAgents } from '../shared/system-agents.ts'
import { digest, type Installation } from './config.ts'
import { localModelFetch, modelFor } from './prompts.ts'
import type { SystemRolePort } from '../shared/system-roles.ts'
import { runRoleModel } from './role-invocation.ts'

export const contextReserve = 4096

interface PersonalHistory {
  approvalWait?: ApprovalWait
  systemRoles?: SystemRolePort
  workId: string
  actorId: string
  accountId: string
  signal: AbortSignal
  settings: () => Settings
  contextWindow: () => number
  port?: Installation['modelPort']
  authorize: () => Promise<boolean>
  current: () => boolean
  materials: readonly ContextBlock[]
}

// The runtime supplies a local excerpt for every historical turn. Only release
// the shortened ones to the existing optimizer. Short turns remain free.
class HistoryBuilder extends ContextBuilder {
  override build(ctx: ContextScope, source: ContextSource) {
    const history = (blocks: readonly ContextBlock[]) => blocks.map(block =>
      block.kind === 'completed' && block.historyRole && block.summary !== block.text
        ? { ...block, summary: undefined } : block)
    return super.build(ctx, typeof source === 'function' ? () => history(source()) : history(source))
  }
}

function builtinConversationBuilder(store: Store, base: ContextOptions, access?: PersonalHistory) {
  if (!access || !access.settings().model.roles.includes('compression')) return new ContextBuilder(store, base)
  const { settings, workId, actorId, accountId, signal, port, materials } = access
  const config = modelFor(settings(), 'compression')
  if (config.provider === 'deterministic') return new ContextBuilder(store, base)
  const profile = access.systemRoles?.profile('compression')
  const policy = profile?.customized ? digest(JSON.stringify([config.revision,profile.instructions])) : config.revision
  const guard = new LoopGuard(store, Date.now, access.approvalWait)
  const purpose = 'context.compress'
  let failed = false
  const selection = () => {
    try { return modelFor(settings(), 'compression').revision }
    catch { return undefined }
  }
  return new HistoryBuilder(store, {
    ...base,
    compressionModel: { model: config.model, protocol: config.provider, policy,
      get window() { return access.contextWindow() }, reserve: contextReserve,
      instruction: profile?.instructions ?? coreAgents.compression.instructions },
    revision: ctx => {
      // The archive key is fixed for this run. A changed role must not make an
      // old cached summary eligible when a tool returns and context is rebuilt.
      if (selection() !== config.revision) throw new ContextUnavailable([{ blocking: true, reason: 'compression' }])
      return digest(JSON.stringify([base.revision?.(ctx), policy]))
    },
    authorize: (ctx, ref, action) => {
      if (!base.authorize?.(ctx, ref, action)) return false
      // The optimizer may also consider retrieved knowledge or experience.
      // Neither is a turn. Memory references remain dependencies, never inputs.
      if (action === 'retain' && ref.scope && !materials.some(m =>
        m.kind === 'memory' && m.scope === ref.scope && m.id === ref.id && m.version === ref.version)) return false
      return ctx.purpose !== 'compress' || (ctx.policy === policy && !failed && !signal.aborted)
    },
    summarize: async (segment, ctx, id, request) => {
      const original = AgentLoop.snapshot(store, workId)
      const basis = base.revision?.(ctx)
      const current = () => {
        const run = AgentLoop.snapshot(store, workId)
        return !failed && !signal.aborted && run?.status === 'running' && run.main && !run.taskId &&
          run.phase === 'model' && run.runId === ctx.runId && run.actorId === actorId &&
          run.revision === original?.revision && selection() === config.revision &&
          basis === base.revision?.(ctx) && access.current()
      }
      const requestId = digest(JSON.stringify([purpose, workId, id]))
      try {
        if (!original || ctx.workId !== workId || ctx.actorId !== actorId || ctx.taskId ||
            ctx.audience.length !== 1 || ctx.audience[0] !== accountId || ctx.purpose !== 'compress' ||
            segment.kind !== 'completed' || segment.scope || request.tools.length ||
            !current() || !await access.authorize() || !current()) throw new Error()
        // The archive owns all retained text. The persistent loop budget records
        // the transmission even if the helper disconnects or its response is lost.
        const journal = new SqliteStore()
        try {
          const models = new ModelManager(journal, {
            fetch: (url, init) => (port?.fetch ?? localModelFetch)(url, { ...init, redirect: 'error' }),
            credential: port?.credential, timeoutMs: port?.timeoutMs ?? 180_000,
            authorize: req => req.requestId === requestId && req.purpose === purpose &&
              req.config.revision === config.revision && !req.tools?.length && current(),
          })
          const result = await runRoleModel(access.systemRoles,profile,'压缩对话片段',models,{
            actorId, workId, requestId, signal, purpose, messages: request.messages,
            config: { ...config, acceptsTools: false, acceptsImages: false },
            outputFormat: 'text', retryRejected: false, maxContinuations: 0,
            beforeAttempt: (_, stage) => stage === 'initial' && current() &&
              guard.reserve({ workId, batchId: original.batchId, runId: ctx.runId }, 'compression', requestId).send,
          })
          const actual = models.attempts(requestId)[0]?.providerModel
          if (!current() || result.kind !== 'answer' || result.callsMade !== 1 ||
              (actual && actual !== config.model)) throw new Error()
          return result.text.trim()
        } finally { journal.close() }
      } catch (error) {
        failed = true
        throw error
      }
    },
  })
}

export const conversationBuilder = harnessFunction('conversationBuilder', builtinConversationBuilder, import.meta.url)
