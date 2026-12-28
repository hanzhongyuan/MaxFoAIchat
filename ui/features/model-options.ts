import { allModelRoles, type ModelRole, type ModelSettings } from '../../src/shared/api.ts'
import { inheritedModelRoles, type ModelAssignments, type ModelCatalog } from '../../src/shared/model-catalog.ts'
import { coreAgents } from '../../src/shared/system-agents.ts'
import type { FeatureProps } from './actions.ts'

export interface CatalogProps extends FeatureProps { catalog: ModelCatalog }

export const providers = { demo: '离线演示', local: '本机服务', api: 'API', codex: '本机 Codex' }
export const efforts = { default: '服务默认', low: '低', medium: '中', high: '高' } satisfies Record<ModelSettings['effort'], string>
export const roleNames = Object.fromEntries(
  allModelRoles.map(id => [id, coreAgents[id].name])
) as Record<ModelRole, string>

/** Follow the parent in the current draft without persisting a copy of its assignment. */
export function roleAssignment(assignments: ModelAssignments, role: ModelRole) {
  const parent = inheritedModelRoles[role]
  return assignments[role] ?? (parent && assignments[parent])
}
