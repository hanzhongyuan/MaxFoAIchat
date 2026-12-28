import type { ModelSettings } from '../src/shared/api.ts'

/** Labels only. Commands and grants retain the exact configured model ID. */
export function modelName(provider: ModelSettings['provider'] | undefined, name: string) {
  return provider === 'codex' && name === 'codex-default' ? '本机 Codex' : name
}

export function chatModelLabel(model: ModelSettings, demo = '离线演示模型') {
  if (model.provider === 'demo') return demo
  if (!model.roles.includes('chat')) return '日常对话未启用'
  return modelName(model.provider, model.overrides?.chat?.model ?? model.model)
}

export function analysisModelLabel(model: ModelSettings | undefined, role: 'memory' | 'review') {
  if (!model || model.provider === 'demo' || !model.roles.includes(role)) return
  const name = model.overrides?.[role]?.model ?? model.model
  if (!name?.trim()) return
  if (model.provider === 'codex') return name === 'codex-default' ? '本机 Codex' : '本机 Codex「' + name + '」'
  const purpose = role === 'memory' ? '记忆模型' : '审查模型'
  return (model.provider === 'api' ? 'API ' : '本机') + purpose + '「' + name + '」'
}
