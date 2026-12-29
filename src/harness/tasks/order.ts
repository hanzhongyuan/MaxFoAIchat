import { harnessFunction } from '../parts/index.ts'

export interface ReadyTask { id: string, title: string, assigneeId: string, dueAt?: number }

/** The project has already selected eligible tasks. Return their IDs in dispatch order. */
function builtinOrderReadyTasks(tasks: readonly ReadyTask[], mode: 'scan' | 'priority'): string[] {
  const rows = mode === 'scan' ? tasks : tasks.toSorted((a, b) =>
    (a.dueAt ?? Number.MAX_SAFE_INTEGER) - (b.dueAt ?? Number.MAX_SAFE_INTEGER))
  return rows.map(row => row.id)
}

export const orderReadyTasks = harnessFunction('orderReadyTasks', builtinOrderReadyTasks, import.meta.url)
