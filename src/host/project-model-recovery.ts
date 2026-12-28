import type { Store } from '../kernel/store/index.ts'
import type { ModelOptions, ModelRequest } from '../harness/model/index.ts'
import { AgentLoop } from '../harness/runtime/index.ts'
import { codexEndpoint, digest } from './config.ts'
import { codexAvailable, interruptedCodexProposal } from './local-codex.ts'

const spent = 'app.models.codexProposalReplay'

interface Recovery {
  store: Store
  scope: string
  runId: string
  request: ModelRequest
  enabled: () => boolean
  current: () => boolean
  authorize: () => Promise<boolean>
  available?: () => Promise<boolean>
  checking: () => void
  admitted: () => void
}

/** Retry just the interrupted text/proposal turn. The app already owns the
 * tool receipts. No tool, native web search, action or old plan is replayed.
 * The normal model ledger and the task's single allowance commit together. */
export function projectModelRecovery(ctx: Recovery) {
  const { request, store, runId, scope } = ctx
  if (!request.taskId || request.config.baseURL !== codexEndpoint || request.config.credentialRef ||
      request.purpose !== 'answer' || request.outputFormat === 'json' || !request.beforeAttempt ||
      request.messages.some(m => m.images?.length) || !ctx.enabled() || store.get(spent, scope)) return

  const { beforeAttempt } = request
  const current = () => {
    try {
      if (request.signal?.aborted || !ctx.enabled() || store.get(spent, scope) || !ctx.current()) return false
      const state = AgentLoop.snapshot(store, request.workId)
      return state?.status === 'running' && state.actorId === request.actorId && state.taskId === request.taskId &&
        state.runId === runId && state.modelRequest === request.requestId && !state.inputs.length &&
        !state.text && !state.draft && !store.get('app.replies', request.workId) &&
        state.operations.every(op => op.effect === 'read' && op.stage === 'settled')
    } catch { return false }
  }
  if (!current()) return
  const options: ModelOptions = {
    interruptedProposal: interruptedCodexProposal,
    async allowRegeneration(_, previous, signal) {
      if (previous.issue !== 'proposal-interrupted' || signal.aborted || !current()) return false
      ctx.checking()
      if (!await (ctx.available ?? codexAvailable)() || signal.aborted || !current() ||
          !await ctx.authorize() || signal.aborted || !current()) return false
      return request.tools?.length ? { proposalOnly: request.tools.map(t => t.ref) } : true
    },
  }
  const inputVersion = digest(JSON.stringify([request.requestId, request.config, request.messages, request.tools]))
  const guarded: ModelRequest = {
    ...request, regeneration: { scope, inputVersion },
    beforeAttempt(id, purpose) {
      if (purpose !== 'regenerate') return beforeAttempt(id, purpose)
      // The original callback validates the manifest, current definitions and
      // budget again. Failure consumes neither the allowance nor a new call.
      if (!current() || !beforeAttempt(id, purpose)) return false
      store.set(spent, scope, true)
      ctx.admitted()
      return true
    },
  }
  return { options, request: guarded }
}
