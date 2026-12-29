import type { AppState } from '../../src/shared/api.ts'
import { coreAgents } from '../../src/shared/system-agents.ts'
import { memberName, type MemberIndex } from '../view.ts'

// Group managers and regular agents have profile IDs. A specialist model
// can also record its system role as the actor, e.g. tools or compression.
export function actorName(state: AppState, members: MemberIndex, id: string, fallback?: string) {
  if (members.agents.has(id)) return memberName(state, id, members)
  if (Object.hasOwn(coreAgents, id)) return coreAgents[id as keyof typeof coreAgents].name
  return fallback || id
}
