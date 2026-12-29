import { SqliteStore } from '../../../../kernel/store/index.ts'
import type { Dispatch, SchedulerOptions, TaskSpec } from '../../../tasks/index.ts'

export async function withProjectStore(run: (db: SqliteStore) => void | Promise<void>) {
  const db = new SqliteStore()
  try { await run(db) } finally { db.close() }
}

export function projectOptions(): SchedulerOptions {
  return { scopeId: 'project', now: () => 300, authorize: () => true }
}

export function task(id: string, options: Partial<TaskSpec> = {}): TaskSpec {
  return { id, assignee: 'writer', requirement: '核对本月销售额', ...options }
}

export function round(...tasks: TaskSpec[]): Dispatch {
  return { sourceId: 'owner', requestId: 'dispatch-1', roundId: 'december', tasks }
}
