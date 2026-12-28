import type { Store } from '../kernel/store/index.ts'
import type { ModelOptions, ModelRequest, ModelResponse } from '../harness/model/index.ts'
import type { Settings } from '../shared/api.ts'
import { customizationOf } from '../shared/customization.ts'
import { codexEndpoint, digest, logEvent, type Installation } from './config.ts'
import { codexAvailable, codexProjectTimeout, interruptedCodexProposal } from './local-codex.ts'

interface RoleRecovery {
  store: Store
  settings: () => Settings
  port?: Installation['modelPort']
  current: () => boolean
  authorize: () => Promise<boolean>
  operation: string
  reconnecting?: () => void
}

/** A dispatch, suitability check or acceptance decision can only return text.
 * Running a tool, admitting a member or publishing an answer happens later.
 * Grant one replacement to this decision only, never to a remote HTTP error. */
export function roleRecovery(ctx: RoleRecovery) {
  const enabled = () => customizationOf(ctx.store.get<Settings>('app.settings','current') ?? ctx.settings()).autoRegenerate
  const live = () => ctx.current() && enabled()
  const eligible = (req: ModelRequest) => req.config.baseURL === codexEndpoint && !req.config.credentialRef &&
    !req.tools?.length && !req.messages.some(m => m.role === 'tool' || m.calls?.length || m.callId || m.images?.length)
  const timeoutMs = ctx.port?.timeoutMs ?? codexProjectTimeout + 15_000
  const options: ModelOptions = {
    interruptedProposal: interruptedCodexProposal,
    async allowRegeneration(req, previous, signal) {
      if (previous.issue !== 'proposal-interrupted' || !eligible(req) || signal.aborted || !live()) return false
      ctx.reconnecting?.()
      if (!await (ctx.port?.codexAvailable ?? codexAvailable)() || signal.aborted || !live()) return false
      return await ctx.authorize() && !signal.aborted && live()
    },
  }
  return {
    options,
    timeoutMs,
    prepare(req: ModelRequest): ModelRequest {
      if (!eligible(req) || !live()) return req
      const inputVersion = digest(JSON.stringify([req.requestId, req.config, req.messages]))
      return {
        ...req,
        deadline: req.deadline ?? Date.now() + timeoutMs * 2,
        regeneration: { scope: req.requestId, inputVersion },
        beforeAttempt(id, kind) {
          if (kind !== 'regenerate') return req.beforeAttempt?.(id, kind) ?? true
          if (!live() || req.signal?.aborted || req.beforeAttempt?.(id, kind) === false) return false
          logEvent(ctx.store, ctx.operation + '恢复生成', '原请求结果未知，可能重复计费')
          return true
        },
      }
    },
  }
}

/** Structured replies still require one valid generation. Only a locally
 * attested interruption followed by a complete answer permits two sends. */
export function singleDecision(result: ModelResponse) {
  return result.callsMade === 1 || (result.callsMade === 2 && result.possibleDuplicateCharge === true)
}
