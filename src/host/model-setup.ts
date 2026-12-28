import type { Store } from '../kernel/store/index.ts'
import type { Input, Settings } from '../shared/api.ts'
import { codexEndpoint, logEvent, record, saveSettings, settings, string, validateSettings,
  type Installation } from './config.ts'
import { UserError } from './http.ts'
import { hasModelBinding, saveModelBinding } from './model-connection.ts'
import { repairModelCatalog } from './model-catalog.ts'

/** Only the signed-in device owns this connection. No request is sent to a
 * model provider while recording a configuration. */
export async function configureModel(store: Store, install: Installation, accountId: string,
  input: Input, current: () => boolean): Promise<Settings> {
  const spec = record(input.model)
  if (spec.provider !== 'api' && spec.provider !== 'codex' && spec.provider !== 'local') {
    throw new UserError('请选择 API 或本机 Codex')
  }
  const key = input.apiKey === undefined ? undefined : string(input.apiKey, 8192, true).trim()
  if (key && spec.provider !== 'api') throw new UserError('本机模式不需要 API 密钥')
  if (spec.provider === 'codex' && spec.endpoint !== codexEndpoint) throw new UserError('请重新选择本机 Codex')
  const before = settings(store, install, accountId)
  if (before.model.routes && hasModelBinding(store, install, accountId, before.model)) {
    throw new UserError('模型配置已更新，请在模型或岗位页面调整')
  }
  const next = validateSettings({ ...before, model: spec })
  if (!next.model.roles.includes('chat')) throw new UserError('请为日常对话配置模型')
  if (spec.provider === 'codex') {
    const { codexAvailable } = await import('./local-codex.ts')
    if (!await (install.modelPort?.codexAvailable ?? codexAvailable)()) throw new UserError('未检测到已登录的本机 Codex，请安装并登录后重试')
  }
  if (!current()) throw new UserError('请先重新登录')
  store.transaction(() => {
    if (JSON.stringify(settings(store, install, accountId)) !== JSON.stringify(before)) {
      throw new UserError('设置已在其他窗口更新，请重新打开后确认')
    }
    if (before.model.routes) next.model = repairModelCatalog(store, install, accountId, next.model, key)
    else saveModelBinding(store, install, accountId, next.model, key)
    saveSettings(store, next)
    logEvent(store, '配置模型服务', '完成')
  })
  return next
}
