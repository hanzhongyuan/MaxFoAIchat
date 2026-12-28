import type { Store } from '../kernel/store/index.ts'

/** Replay private drafts through the real memory manager without advancing the
 * signed-history cursor or letting speculative decisions into its durable ledger.
 * Only touched keys are copied. A failed proposal rolls back its entire change. */
export function memoryOverlay(base: Store): Store {
  const removed = Symbol()
  type Changes = Map<string, unknown>
  const changes = new Map<string, Changes>()
  const undo: (() => void)[] = []
  let depth = 0
  function write(bucket: string, key: string, value: unknown) {
    const rows = changes.get(bucket) ?? new Map<string, unknown>()
    changes.set(bucket, rows)
    if (depth) {
      const prior = rows.get(key)
      undo.push(rows.has(key) ? () => rows.set(key, prior) : () => rows.delete(key))
    }
    rows.set(key, value)
  }
  function get<T>(bucket: string, key: string): T | undefined {
    const rows = changes.get(bucket)
    if (!rows?.has(key)) return base.get<T>(bucket, key)
    const value = rows.get(key)
    return value === removed ? undefined : structuredClone(value as T)
  }
  function entries<T>(bucket: string): [string, T][] {
    const rows = new Map(base.entries<T>(bucket))
    for (const [key, value] of changes.get(bucket) ?? []) {
      if (value === removed) rows.delete(key)
      else rows.set(key, structuredClone(value as T))
    }
    return [...rows]
  }
  return {
    get inTransaction() { return depth > 0 },
    get, entries,
    list: <T>(bucket: string) => entries<T>(bucket).map(([, value]) => value),
    set: (bucket, key, value) => write(bucket, key, structuredClone(value)),
    delete(bucket, key) {
      if (get(bucket, key) === undefined) return false
      write(bucket, key, removed)
      return true
    },
    transaction(fn) {
      const start = undo.length
      depth++
      try { return fn() }
      catch (error) {
        while (undo.length > start) undo.pop()!()
        throw error
      } finally {
        if (!--depth) undo.length = 0
      }
    },
    close() { changes.clear() },
  }
}
