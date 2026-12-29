import { SqliteStore, type Store } from '../../../../kernel/store/index.ts'
import type { ContextScope } from '../../../context/types.ts'

export function scope(): ContextScope {
  return {
    workId: 'work', runId: 'run', actorId: 'writer', taskId: 'task', audience: ['writer'],
    model: 'offline', protocol: 'v1', window: 4096, reserve: 512,
  }
}

export async function withContext(check: (store: Store, ctx: ContextScope) => void | Promise<void>) {
  const store = new SqliteStore()
  try { await check(store, scope()) }
  finally { store.close() }
}
