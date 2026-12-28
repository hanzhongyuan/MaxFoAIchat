import { checkRelayText } from '../app/sync/relay.ts'
import { checkModelConfig, ModelManager, type ModelConfig } from '../harness/model/index.ts'
import { SqliteStore, type Store } from '../kernel/store/index.ts'
import type { Settings } from '../shared/api.ts'
import { digest, localModelURL, type Installation } from './config.ts'
import { UserError } from './http.ts'
import { modelFor } from './prompts.ts'

interface RelayOptions {
  store: Store
  modelPort?: Installation['modelPort']
  settings: () => Settings
  modelId: string
  revision: string
  requestId: string
  prompt: string
  signal: AbortSignal
  authorized: () => boolean
}

const attempts = 'app.partners.relay.attempts'

/** Only the payer's Chat binding supplies the endpoint, model and effort. */
export function relayModel(settings: Settings, modelId: string): ModelConfig & { revision: string } {
  const config = modelFor(settings, 'chat')
  if (!['demo', 'local'].includes(settings.model.provider) || !config.revision || config.model !== modelId ||
      config.credentialRef !== undefined || checkModelConfig(config)) {
    throw new UserError('请在本机启用获准的对话模型并核对推理强度')
  }
  if (config.provider === 'openai-compatible') localModelURL(config.baseURL ?? '')
  return { ...config, revision: config.revision, acceptsTools: false, acceptsImages: false }
}

/** The cloud owns the cross-device claim. Locally commit a tombstone before
 * transport, including for calls which never return a receipt. The model
 * journal may contain the answer or a partial draft, so keep it in memory. */
export async function generateRelay(options: RelayOptions): Promise<string> {
  const { store, modelPort, settings, modelId, revision, requestId, prompt, signal, authorized } = options
  const config = relayModel(settings(), modelId)
  if (store.inTransaction || config.revision !== revision || !requestId.trim()) {
    throw new UserError('请核对本机代发授权、模型版本和本次摘录')
  }
  checkRelayText(prompt)
  const live = () => !signal.aborted && authorized() === true && relayModel(settings(), modelId).revision === revision
  const ref = digest(requestId)
  const journal = new SqliteStore()
  try {
    const models = new ModelManager(journal, {
      authorize: live, fetch: modelPort?.fetch, timeoutMs: modelPort?.timeoutMs ?? 180_000,
      simulate: () => '【本地演示候选稿】仅用于核对代发流程，未调用外部模型。\n' + prompt,
    })
    const result = await models.complete({
      requestId: ref, actorId: 'relay', workId: ref, purpose: 'partner.relay', config, signal,
      outputFormat: 'text', maxContinuations: 0, retryRejected: false,
      messages: [
        { role: 'system', content: '只根据本次获准的文字提供候选答复，标明缺失依据，不调用工具。' },
        { role: 'user', content: prompt },
      ],
      beforeAttempt: () => store.transaction(() => {
        if (store.get(attempts, ref) || !live()) return false
        store.set(attempts, ref, true)
        return true
      }),
    })
    const actual = models.attempts(ref)[0]?.providerModel
    if (result.kind !== 'answer' || result.callsMade !== 1 || (actual && actual !== modelId) || !live()) {
      throw new UserError('代发结果或授权待核对，未重复调用模型')
    }
    checkRelayText(result.text)
    return result.text
  } finally {
    journal.close()
  }
}
