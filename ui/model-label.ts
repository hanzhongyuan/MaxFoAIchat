import type { ModelRole, ModelSettings } from '../src/shared/api.ts'
import { activeModelRole, modelSelection } from '../src/shared/model-catalog.ts'

/** Labels only. Commands and grants retain the exact configured model ID. */
export function modelName(provider: ModelSettings['provider'] | undefined, name: string) {
  return provider === 'codex' && name === 'codex-default' ? '本机 Codex' : name
}

export function activeModel(model: ModelSettings | undefined, role: ModelRole) {
  if (model && activeModelRole(model, role)) return modelSelection(model, role)
}

export function chatModelLabel(model: ModelSettings, demo = '离线演示模型') {
  const selected = activeModel(model, 'chat')
  if (!selected) return '日常对话未启用'
  if (selected.provider === 'demo') return demo
  return modelName(selected.provider, selected.model)
}

export function analysisModelLabel(model: ModelSettings | undefined, role: 'memory' | 'review') {
  const selected = activeModel(model, role)
  if (!selected || selected.provider === 'demo' || !selected.model?.trim()) return
  const { provider, model:name } = selected
  if (provider === 'codex') return name === 'codex-default' ? '本机 Codex' : '本机 Codex「' + name + '」'
  const purpose = role === 'memory' ? '记忆模型' : '审查模型'
  return (provider === 'api' ? 'API ' : '本机') + purpose + '「' + name + '」'
}

export function planningModelLabel(model: ModelSettings | undefined) {
  return taskModelLabel(model, 'planning')
}

export function experienceModelLabel(model: ModelSettings | undefined) {
  return taskModelLabel(model, 'experience')
}

function taskModelLabel(model: ModelSettings | undefined, role: 'planning' | 'experience') {
  const selected = activeModel(model, role)
  if (!selected || selected.provider === 'demo') return
  const { provider, model:name } = selected
  if (provider === 'api') return 'API · ' + name
  if (provider === 'codex' && name !== 'codex-default') return '本机 Codex · ' + name
  return modelName(provider, name)
}
