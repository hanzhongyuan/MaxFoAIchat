import type { ProjectAutomation, SchedulerComponent } from '../app/automation/index.ts'
import { MemoryManager, type MemoryContext, type MemoryRevision } from '../harness/memory/index.ts'
import type { Store } from '../kernel/store/index.ts'
import { UserError } from './http.ts'

export type ComponentSelection = SchedulerComponent
export type ProjectComponents = Pick<ProjectAutomation, 'schedulerComponent' | 'replaceSchedulerComponent'>
export interface ComponentReplacement {
  scheduler: ProjectComponents
  authorize(): Promise<boolean>
  current(): boolean
}

/** Reorder only the already authorized hybrid hits. Do not run a second search,
 * discard linked exceptions or let recency displace an exact or pinned match. */
class RecentMemory extends MemoryManager {
  override lookup(ctx: MemoryContext, query: string, limit = 10) {
    const result = super.lookup(ctx, query, limit)
    const fixed = (row: MemoryRevision) => row.text === query || row.id === query || row.activity === 'pinned'
    result.items.sort((a, b) => Number(fixed(b)) - Number(fixed(a)) ||
      (fixed(a) ? 0 : b.recordedAt - a.recordedAt))
    return result
  }
}

export function memoryImplementation({ implementation }: ComponentSelection) {
  return implementation === 'scan' ? MemoryManager : RecentMemory
}

/** Only use the encrypted membership partition supplied by MemoryLibrary. */
export function memorySelection(store: Store): ComponentSelection {
  const row = store.get<ComponentSelection>('components', 'current')
  if (row === undefined) return { implementation: 'scan', generation: 0 }
  if (!row || (row.implementation !== 'scan' && row.implementation !== 'priority') ||
    !Number.isSafeInteger(row.generation) || row.generation < 1) throw new UserError('无法读取本群的记忆组件版本')
  return row
}

export function sameComponents(left: ComponentSelection, right: ComponentSelection) {
  return left.implementation === right.implementation && left.generation === right.generation
}

export function componentView({ implementation, generation }: ComponentSelection) {
  return { implementation, generation, memory: implementation === 'scan' ? 'hybrid' as const : 'recent' as const }
}
