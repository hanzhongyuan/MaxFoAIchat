import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Store } from '../../kernel/store/index.ts'
import { identity as fileIdentity, safePath, writeNew } from '../workspace/paths.ts'
import { hash, type FileDescriptor } from './codec.ts'

export interface RestoreEntry {
  descriptor: FileDescriptor
  messageId?: string
  /** A separately approved relative destination. No directory from the
   * encrypted sender-provided name is ever treated as an instruction. */
  relativePath?: string
}

export interface RestoreResult {
  id: string
  version: string
  relativePath: string
  status: 'restored' | 'already-restored' | 'conflict' | 'failed'
  reason?: string
  reviewLinks?: boolean
}
type Plan = { entry: RestoreEntry, parts: string[], conflict?: string }
const records = 'app.transfers.restored'
const fold = (name: string) => name.normalize('NFC').toUpperCase()
const inspect = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })

function allowed(name: string) {
  // Apply Windows-compatible names even when recovering on a case-sensitive host.
  try { safePath(name) } catch { return false }
  return !/[\\/]|~[0-9]+(?:\.|$)/.test(name)
}

function plan(entries: readonly RestoreEntry[]): Plan[] {
  const plans: Plan[] = entries.map(source => {
    const entry = structuredClone(source)
    const parts = entry.relativePath === undefined
      ? [entry.descriptor.name] : entry.relativePath.split(/[\\/]/)
    if (parts.length > 64 || !parts.every(allowed)) return {entry, parts, conflict: 'FILES_INVALID_PATH'}
    return {entry, parts}
  })
  const locations = new Map<string, Plan[]>()
  for (const item of plans) {
    if (item.conflict) continue
    const key = item.parts.map(fold).join('/')
    const existing = locations.get(key) ?? []
    existing.push(item)
    locations.set(key, existing)
  }
  for (const [path, group] of locations) {
    if (group.length > 1) for (const row of group) row.conflict = 'FILES_NAME_CONFLICT'
    let prefix = path
    while (prefix.includes('/')) {
      prefix = prefix.slice(0, prefix.lastIndexOf('/'))
      const other = locations.get(prefix)
      if (other) for (const row of [...group, ...other]) row.conflict = 'FILES_NAME_CONFLICT'
    }
  }
  return plans
}

// Pin the selected root's actual object. Operating-system mounts above it
// (including Windows app data redirects) are outside the restored namespace.
function directoryId(path: string, root = path): string {
  const ids: string[] = []
  for (;;) {
    const stat = inspect(path)
    if (!stat?.isDirectory() || stat.ino === 0n) throw new Error('FILES_DIRECTORY_CHANGED')
    ids.push([stat.dev, stat.ino, stat.birthtimeNs].join(':'))
    if (path === root) break
    if (dirname(path) === path) throw new Error('FILES_DIRECTORY_CHANGED')
    path = dirname(path)
  }
  return JSON.stringify(ids)
}

function noAlias(directory: string, segment: string) {
  if (readdirSync(directory).some(old => old !== segment && fold(old) === fold(segment))) {
    throw new Error('FILES_NAME_CONFLICT')
  }
}

/** Open a fresh object exclusively, even on media without hard links.
 * A plain rename could replace a file another program just created. */
function save(store: Store, accountId: string, root: string, identity: string, item: Plan, data: Buffer) {
  if (directoryId(root) !== identity) throw new Error('FILES_DIRECTORY_CHANGED')
  let dir = root
  const d = item.entry.descriptor
  for (const segment of item.parts.slice(0, -1)) {
    noAlias(dir, segment)
    dir = join(dir, segment)
    if (!inspect(dir)) mkdirSync(dir, {mode: 0o700})
    if (!inspect(dir)?.isDirectory()) throw new Error('FILES_NAME_CONFLICT')
  }
  const parent = directoryId(dir, root)
  const name = item.parts.at(-1)!
  noAlias(dir, name)
  const target = join(dir, name)
  const receipt = JSON.stringify([accountId, identity, target, d.id, d.version, d.sha256])
  const old = inspect(target)
  if (old) {
    const witness = store.get<string>(records, receipt)
    if (old.isFile() && old.nlink === 1n && old.size === BigInt(d.size) &&
        (witness === fileIdentity(old) || witness === [old.dev, old.ino, old.birthtimeNs].join(':')) &&
        hash(readFileSync(target)) === d.sha256) {
      return 'already-restored' as const
    }
    throw new Error('FILES_NAME_CONFLICT')
  }
  if (data.length !== d.size || hash(data) !== d.sha256) throw new Error('FILES_INTEGRITY')
  const verifyLocation = () => {
    if (directoryId(root) !== identity || directoryId(dir, root) !== parent) {
      throw new Error('FILES_DIRECTORY_CHANGED')
    }
    noAlias(dir, name)
  }
  verifyLocation()
  const opened = writeNew(target, data, object => {
    verifyLocation()
    // Record only ownership of this newly opened object. A retry must
    // independently check the exact bytes before considering it complete.
    store.set(records, receipt, object)
  })
  verifyLocation()
  const created = inspect(target)
  if (!created?.isFile() || created.nlink !== 1n || fileIdentity(created) !== opened ||
      created.size !== BigInt(d.size) || hash(readFileSync(target)) !== d.sha256) {
    throw new Error('FILES_INTEGRITY')
  }
  return 'restored' as const
}

export async function restore(
  store: Store, accountId: string, directory: string, entries: readonly RestoreEntry[],
  download: (entry: RestoreEntry) => Promise<Buffer>,
  beforeWrite?: (entry: RestoreEntry) => void,
) {
  if (!isAbsolute(directory) || /^[\\/]{2}/.test(directory)) throw new Error('FILES_INVALID_PATH')
  const root = resolve(directory)
  const identity = directoryId(root)
  const results: RestoreResult[] = []
  for (const item of plan(entries)) {
    const d = item.entry.descriptor
    const relativePath = item.parts.join('/')
    const base = { id: d.id, version: d.version, relativePath }
    try {
      if (item.conflict === 'FILES_INVALID_PATH') throw new Error(item.conflict)
      // Isolated encrypted parts are retained for both sides of a collision.
      // No previous successful restore or cached block bypasses authorization.
      const bytes = await download(item.entry)
      if (item.conflict) throw new Error(item.conflict)
      // Last synchronous host check after the transfer and its final authority check.
      beforeWrite?.(item.entry)
      const status = save(store, accountId, root, identity, item, bytes)
      results.push({ ...base, status, reviewLinks: relativePath !== d.name })
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const reason = (error as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'FILES_NAME_CONFLICT' :
        /^FILES_[A-Z_]+$/.test(message) ? message : 'FILES_RECOVERY_FAILED'
      const conflict = ['FILES_DIRECTORY_CHANGED', 'FILES_NAME_CONFLICT', 'FILES_INVALID_PATH'].includes(reason)
      results.push({ ...base, status: conflict ? 'conflict' : 'failed', reason })
    }
  }
  return results
}
