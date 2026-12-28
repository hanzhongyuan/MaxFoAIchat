import type { ModelManager, ModelRequest, ModelResponse } from '../harness/model/index.ts'
import type { SystemRolePort, SystemRoleProfile } from '../shared/system-roles.ts'

/** Record one logical invocation. Retries and continuations remain the
 * model manager's responsibility. No prompts, answers or URLs go to history. */
export async function runRoleModel(roles: SystemRolePort | undefined, profile: SystemRoleProfile | undefined,
  operation: string, models: Pick<ModelManager,'complete'>, request: ModelRequest): Promise<ModelResponse> {
  if (!roles || !profile) return models.complete(request)
  const { config, signal } = request
  const finish = roles.begin(profile.id, {
    operation, version: profile.version,
    kind: config.provider === 'deterministic' ? 'local' : 'model',
    ...(config.provider !== 'deterministic' && {model:config.model,effort:config.reasoningEffort ?? 'default'}),
  })
  let outcome: Parameters<typeof finish>[0] = 'failed'
  try {
    const result = await models.complete(request)
    if (result.kind === 'answer' || result.kind === 'tools') outcome = 'succeeded'
    else if (result.kind === 'unknown') outcome = 'interrupted'
    return result
  } finally {
    finish(signal?.aborted ? 'cancelled' : outcome)
  }
}
