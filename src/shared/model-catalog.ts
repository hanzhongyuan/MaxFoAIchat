import type { ModelReconnect, ModelRole, ModelSettings } from './api.ts'

type Connection = Pick<ModelSettings, 'provider' | 'endpoint'>
export interface ModelProfile extends Connection {
  id: string
  /** Random public version after replacing a service or key, never derived from a secret. */
  connectionId?: string
  name: string
  model: string
  effort: ModelSettings['effort']
}
export type ModelAssignments = Partial<Record<ModelRole, {
  profileId: string
  /** Omit to follow this profile's default, including future edits. */
  effort?: ModelSettings['effort']
}>>
export interface ModelTest {
  reconnecting?: ModelReconnect
  profileId: string
  status: 'running' | 'success' | 'failed' | 'demo'
  message: string
  elapsedMs?: number
}
export interface ModelCatalog {
  revision: string
  profiles: ModelProfile[]
  assignments: ModelAssignments
  /** Current window only. Excluded from storage and the catalog revision. */
  tests?: ModelTest[]
}
export interface ModelRoute extends Connection {
  profileId: string
  connectionId?: string
}
export type ModelSelection = Connection & Pick<ModelSettings,'model'|'effort'> & {profileId?:string,connectionId?:string}

export const inheritedModelRoles: Readonly<Partial<Record<ModelRole, ModelRole>>> = {
  manager: 'chat',
  experience: 'planning',
  tools: 'chat',
}

/** Inheritance reuses an existing grant. An explicit assignment always takes precedence. */
export function activeModelRole(model:ModelSettings, requested:ModelRole):ModelRole|undefined {
  const role = model.roles.includes(requested) ? requested : inheritedModelRoles[requested]
  if (!role || !model.roles.includes(role)) return
  // A partial catalog entry must not borrow the primary connection.
  if (model.routes) {
    const route = model.routes[role]
    if (!route?.profileId || !route.provider || !route.endpoint || (role !== 'chat' && !model.overrides?.[role])) return
  }
  return role
}

/** Select a role's connection, including old single-service installations.
 * Callers must check activeModelRole before authorizing an operation. */
export function modelSelection(model:ModelSettings, requested:ModelRole):ModelSelection {
  const role = activeModelRole(model, requested) ?? requested
  const route = model.routes?.[role]
  const selected = model.overrides?.[role] ?? model
  return {
    provider: route?.provider ?? model.provider,
    endpoint: route?.endpoint ?? model.endpoint,
    ...(route && {profileId:route.profileId}),
    ...(route?.connectionId && {connectionId:route.connectionId}),
    model: selected.model,
    effort: selected.effort,
  }
}
