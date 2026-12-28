import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { Cloud } from './protocol.ts'

// The entry lock is held only until a request has acquired its own read
// transaction. An operator closes entry first, then drains every in-flight
// transaction, even when other processes keep sending requests.
const entry = 'maintenance-entry.sqlite'
const state = 'maintenance.sqlite'

function open(root: string, name: string, timeout = 0) {
  if (name === entry) mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = resolve(root, name)
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('CLOUD_INVALID_CONFIG')
  return new DatabaseSync(path, { timeout })
}

function busy(error: unknown) {
  return error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
    (error.errcode & 255) === 5
}

// A dedicated rollback-journal database needs only one durable bit. Reading
// user_version also acquires the SHARED lock which BEGIN alone does not take.
function paused(db: DatabaseSync) {
  const value = db.prepare('PRAGMA user_version').get()?.user_version
  if ((value !== 0 && value !== 1) || db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') {
    throw new Error('CLOUD_INVALID_CONFIG')
  }
  return value === 1
}

function read(root: string, name: string) {
  const db = open(root, name)
  try {
    db.exec('PRAGMA query_only = ON; BEGIN')
    if (!paused(db)) return db
  } catch (error) {
    db.close()
    throw error
  }
  db.close()
}

function enter(root: string) {
  try {
    const admission = read(root, entry)
    if (!admission) return
    try {
      if (lstatSync(join(root, 'restore.pending'), { throwIfNoEntry: false })) return
      return read(root, state)
    } finally { admission.close() }
  } catch (error) {
    if (!busy(error)) throw error
  }
}

async function lock(root: string, name: string, deadline: number) {
  // A brief SQLite busy wait lets an entry writer retain PENDING under load.
  // The long-lived request locks must always be drained asynchronously.
  const db = open(root, name, name === entry ? 20 : 0)
  try {
    for (;;) {
      if (performance.now() >= deadline) throw new Error('CLOUD_BUSY')
      try {
        db.exec('BEGIN EXCLUSIVE')
        return db
      } catch (error) {
        if (!busy(error)) throw error
        await delay(20)
      }
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export async function runExclusive<T>(root: string,
  work: (gate: { paused: boolean, setPaused: (value: boolean) => void }) => Promise<T>): Promise<T> {
  const deadline = performance.now() + 5_000
  const admission = await lock(root, entry, deadline)
  try {
    if (paused(admission)) throw new Error('CLOUD_INVALID_CONFIG')
    const db = await lock(root, state, deadline)
    try {
      const initial = paused(db)
      let next = initial
      const result = await work({
        get paused() { return next },
        setPaused(value) { next = value },
      })
      if (next !== initial) db.exec(next ? 'PRAGMA user_version = 1' : 'PRAGMA user_version = 0')
      db.exec('COMMIT')
      return result
    } finally { db.close() }
  } finally { admission.close() }
}

export function isPaused(root: string): boolean {
  try {
    const db = enter(root)
    db?.close()
    return !db
  } catch { return true }
}

/** Never create business tables while an interrupted restore is pending. */
export async function initializeWhenAvailable(root: string, start: () => Promise<unknown>) {
  const db = enter(root)
  if (!db) return
  try { await start() } finally { db.close() }
}

async function admitted<T>(root: string, work: () => Promise<T>, unavailable: string): Promise<T> {
  let db: DatabaseSync | undefined
  try { db = enter(root) }
  catch { throw new Error(unavailable) }
  if (!db) throw new Error(unavailable)
  try { return await work() } finally { db.close() }
}

/** Online snapshots share the same lifetime rules as an ordinary request. */
export async function runShared<T>(root: string, work: () => Promise<T>): Promise<T> {
  return admitted(root, work, 'CLOUD_BUSY')
}

export function guardCloud(root: string, service: Cloud) {
  let closed = false
  async function run<T>(work: () => Promise<T>) {
    if (closed) throw new Error('CLOUD_UNAVAILABLE')
    return admitted(root, work, 'CLOUD_UNAVAILABLE')
  }
  const cloud: Cloud & { isPaused: () => boolean } = {
    isPaused: () => closed || isPaused(root),
    subscribe: listener => service.subscribe(listener),
    call: (...args) => run(() => service.call(...args)),
    authenticate: token => run(() => service.authenticate(token)),
  }
  return { cloud, close() { closed = true } }
}

export function readAdminIds(root: string, raw: string | undefined): string[] {
  if (raw?.trim()) return raw.split(',').map(id => id.trim()).filter(Boolean)
  try {
    const ids: unknown = JSON.parse(readFileSync(join(root, 'administrators.json'), 'utf8'))
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return ids
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
  }
  throw new Error('CLOUD_INVALID_CONFIG')
}
