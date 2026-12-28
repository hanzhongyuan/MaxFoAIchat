import type { Store } from '../../kernel/store/index.ts'
import { capture, digest, locate, pathKey, safePath, writeNew } from './paths.ts'
import { required, type Records } from './records.ts'
import { ensure, WorkspaceError, type BackupPort, type Delivery, type RestoredItem,
  type RestoreItem, type SendIntent, type Transfer } from './types.ts'

/** Whitelist transfer metadata. A backup never needs the local root, originals or review text. */
function manifest(d: Delivery): Transfer {
  return { deliveryId: d.id, projectId: d.projectId, taskId: d.taskId,
    path: d.path, version: d.version, bytes: d.bytes }
}

const inFlight = new WeakMap<Store, Map<string, Promise<Delivery>>>()

export async function backup(r: Records, id: string, actorId: string, port: BackupPort) {
  r.outsideTransaction()
  const d = r.delivery(id)
  r.authorized(r.candidate(d.candidateId), actorId, 'backup', true)
  const jobs = inFlight.get(r.store) ?? new Map<string, Promise<Delivery>>()
  const pending = jobs.get(id)
  if (pending) return pending
  inFlight.set(r.store, jobs)
  const job = Promise.resolve().then(() => upload(r, id, actorId, port))
  jobs.set(id, job)
  try {
    return await job
  } finally {
    jobs.delete(id)
  }
}

async function upload(r: Records, id: string, actorId: string, port: BackupPort) {
  r.outsideTransaction()
  const d = r.delivery(id)
  const c = r.candidate(d.candidateId)
  const guard = () => {
    r.authorized(c, actorId, 'backup', true)
    r.root(c.bindingId)
  }
  guard()
  ensure(d.backup !== 'local' && d.operation !== 'delete', 'backup', '尚未勾选备份')
  if (d.backup === 'verified') return d
  const content = r.bytes(c)
  d.backup = 'uploading'
  r.set('delivery', d.id, d)
  try {
    if (!d.backupReceipt) {
      d.backupReceipt = required(await port.put(manifest(d), content))
      r.set('delivery', d.id, d)
    }
    guard()
    const remote = await port.get(manifest(d), d.backupReceipt)
    guard()
    ensure(remote.length === d.bytes && digest(remote) === d.version, 'integrity', '备份与交付版本不符')
    d.backup = 'verified'
    r.set('delivery', d.id, d)
    return d
  } catch (error) {
    if (r.delivery(id).backup !== 'verified') r.set('delivery', id, { ...d, backup: 'retry' })
    throw error
  }
}

export async function send(r: Records, id: string, actorId: string,
  dispatch: (item: Transfer & { recipient: string, operationId: string }, bytes: Buffer) => Promise<string>) {
  r.outsideTransaction()
  const intent = r.get<SendIntent>('send', id)
  ensure(intent, 'send', '需另行批准外发版本与收件人')
  const d = r.delivery(intent.deliveryId)
  r.guard({ actorId, action: 'send', taskId: d.taskId, path: d.path,
    recipient: intent.recipient, version: d.version }, true)
  ensure(intent.version === d.version, 'send', '外发批准与交付版本不符')
  if (intent.status !== 'approved') return intent
  const content = r.bytes(r.candidate(d.candidateId))
  // Mark an ambiguous external effect durably before yielding to the transport.
  intent.status = 'unknown'
  r.set('send', id, intent)
  const receipt = required(await dispatch({ ...manifest(d), operationId: id, recipient: intent.recipient }, content))
  const current = r.get<SendIntent>('send', id)
  ensure(current && (!current.receipt || current.receipt === receipt), 'receipt', '原操作已有其他回执')
  intent.status = 'sent'
  intent.receipt = receipt
  r.set('send', id, intent)
  return intent
}

/** Group both sides of file/file and file/directory aliases before creating anything. */
function conflicts(items: RestoreItem[]) {
  const invalid = new Set<number>()
  const occupied = new Map<string, number[]>()
  const blocked = new Set<number>()
  const ids = new Map<string, number>()
  for (const [i, item] of items.entries()) {
    try {
      const target = pathKey(safePath(item.destination ?? item.path))
      const seen = ids.get(required(item.id))
      if (seen !== undefined) { blocked.add(i); blocked.add(seen) }
      ids.set(item.id, i)
      const group = occupied.get(target) ?? []
      group.push(i)
      occupied.set(target, group)
    } catch { invalid.add(i) }
  }
  for (const [name, group] of occupied) {
    if (group.length > 1) group.forEach(i => blocked.add(i))
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      const parent = occupied.get(name.slice(0, slash))
      if (parent) {
        parent.forEach(i => blocked.add(i))
        group.forEach(i => blocked.add(i))
      }
    }
  }
  return { blocked, invalid }
}

interface RestoredObject {
  object: string
  path: string
  version: string
}

/** Input is an authorized manifest supplied by a verified device, not metadata from an archive. */
export function restore(r: Records, items: RestoreItem[], actorId: string,
  load: (item: RestoreItem) => Uint8Array | undefined): RestoredItem[] {
  r.outsideTransaction()
  const binding = r.root()
  const plan = structuredClone(items)
  const { blocked, invalid } = conflicts(plan)
  return plan.map((item, i): RestoredItem => {
    if (invalid.has(i)) return { ...item, status: 'invalid', reason: '无效对象或路径' }
    if (blocked.has(i)) return { ...item, status: 'conflict', reason: '恢复对象或目标路径冲突' }
    const path = safePath(item.destination ?? item.path)
    const key = JSON.stringify([binding.id, item.source, item.id, item.version])
    const guard = () => {
      r.guard({ actorId, action: 'restore', path, version: item.version }, true)
      r.root(binding.id)
    }
    try {
      guard()
      ensure(['original', 'backup', 'attachment'].includes(item.source) && /^[a-f0-9]{64}$/.test(item.version) &&
        Number.isSafeInteger(item.bytes) && item.bytes >= 0 && item.bytes <= r.limit,
      'manifest', '恢复清单无效')
      const existing = r.get<RestoredObject>('restored', key)
      if (existing) {
        const file = capture(locate(binding, path).full, r.limit)
        ensure(existing.path === path && file?.object === existing.object && file.version === existing.version,
          'conflict', '已恢复版本发生变化，请先核对')
        return { ...item, status: 'restored' }
      }
      const data = load(structuredClone(item))
      if (!data) return { ...item, status: 'missing', reason: '请补回所选版本' }
      const bytes = Buffer.from(data)
      ensure(bytes.length === item.bytes && digest(bytes) === item.version, 'manifest', '指定版本不完整')
      guard()
      const dest = locate(binding, path, true)
      // Exclusive creation, even after a successful preflight. Existing files are never replaced.
      const object = writeNew(dest.full, bytes)
      const verified = capture(locate(binding, path).full, r.limit)
      ensure(verified?.object === object && verified.version === item.version, 'conflict', '恢复结果待核对')
      r.set<RestoredObject>('restored', key, { path, object, version: item.version })
      return { ...item, status: 'restored',
        ...(item.destination && path !== item.path ? { reason: '已另存，相关链接和公式待核对' } : {}) }
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return { ...item, status: error.code === 'access' ? 'denied'
          : error.code === 'manifest' ? 'invalid' : 'conflict', reason: error.message }
      }
      return { ...item, status: 'conflict', reason: '目标被占用或无法写入' }
    }
  })
}
