import type { ProjectAutomation, SchedulerComponent } from '../app/automation/index.ts'
import { MemoryManager, type MemoryContext } from '../harness/memory/index.ts'
import { orderMemoryHits } from '../harness/memory/order.ts'
import { inOrder } from '../harness/parts/order.ts'
import type { Store } from '../kernel/store/index.ts'
import { UserError } from './http.ts'

export type ComponentSelection = SchedulerComponent
export type ProjectComponents = Pick<ProjectAutomation, 'schedulerComponent' | 'replaceSchedulerComponent'>
export interface ComponentReplacement {
  scheduler: ProjectComponents
  authorize(): Promise<boolean>
  current(): boolean
}

function orderedMemory(mode: ComponentSelection['implementation']) {
  return class extends MemoryManager {
    override lookup(ctx: MemoryContext, query: string, limit = 10) {
      const result = super.lookup(ctx, query, limit)
      const hits = result.items.map(({ id, text, activity, recordedAt }) =>
        ({ id, text, pinned: activity === 'pinned', recordedAt }))
      return { ...result, items: inOrder(result.items, orderMemoryHits(hits, query, mode)) }
    }
  }
}

const memoryManagers = { scan: orderedMemory('scan'), priority: orderedMemory('priority') }

export function memoryImplementation({ implementation }: ComponentSelection) {
  return memoryManagers[implementation]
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
