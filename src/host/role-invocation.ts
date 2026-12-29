import type { ModelManager, ModelRequest, ModelResponse } from '../harness/model/index.ts'
import type { SystemRolePort, SystemRoleProfile } from '../shared/system-roles.ts'
import { withRoleFlow } from './task-flow.ts'
import { roleDetail } from './role-detail.ts'

/** One local receipt for a logical invocation. Display text is kept out of
 * model requests, including retries, continuations and tool exchanges. */
export async function runRoleModel(roles: SystemRolePort | undefined, profile: SystemRoleProfile | undefined,
  operation: string, models: Pick<ModelManager,'complete'>, request: ModelRequest,
  local?: { demand?: string }): Promise<ModelResponse> {
  if (!roles || !profile) return models.complete(request)
  const { config, signal } = request
  const detail = roleDetail(profile, request, local?.demand)
  const finish = roles.begin(profile.id, {
    operation, version: profile.version, demand: detail.demand,
    kind: config.provider === 'deterministic' ? 'local' : 'model',
    ...(config.provider !== 'deterministic' && {model:config.model,effort:config.reasoningEffort ?? 'default'}),
  })
  let outcome: Parameters<typeof finish>[0] = 'failed'
  let response: string | undefined
  try {
    const result = await withRoleFlow(finish,()=>models.complete(request))
    if (result.kind === 'answer' || result.kind === 'tools') {
      outcome = 'succeeded'
      if (!signal?.aborted) response = detail.returned(result)
    } else if (result.kind === 'unknown') outcome = 'interrupted'
    return result
  } finally {
    finish(signal?.aborted ? 'cancelled' : outcome, signal?.aborted ? undefined : response)
  }
}
