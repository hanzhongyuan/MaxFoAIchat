import type { ModelRole, ModelSettings } from '../../src/shared/api.ts'
import type { ModelCatalog } from '../../src/shared/model-catalog.ts'
import type { FeatureProps } from './actions.ts'

export interface CatalogProps extends FeatureProps { catalog: ModelCatalog }

export const providers = { demo: '离线演示', local: '本机服务', api: 'API', codex: '本机 Codex' }
export const efforts = { default: '服务默认', low: '低', medium: '中', high: '高' } satisfies Record<ModelSettings['effort'], string>
export const roleNames = {
  chat: '日常对话', planning: '任务规划', memory: '记忆分析',
  knowledge: '知识精读', compression: '上下文压缩', review: '任务审查',
} satisfies Record<ModelRole, string>
