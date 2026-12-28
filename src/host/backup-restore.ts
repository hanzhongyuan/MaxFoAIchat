import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { Workspace, type Binding, type Delivery } from '../app/workspace/index.ts'
import { capture, locate, locateRoot, pathKey, safePath } from '../app/workspace/paths.ts'
import type { FileDescriptor } from '../app/transfers/index.ts'
import type { Input } from '../shared/api.ts'
import type { BackupRestoreItem, BackupRestorePlan } from '../shared/backup-restore.ts'
import { digest, record } from './config.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

const folder = '换机恢复'
const destinations = 'host.backup.destinations'
type Source = { file: FileDescriptor, conversationId: string, taskId: string }
type Status = BackupRestoreItem['status']
type Baseline = { status: Status, token?: string }
interface Decision {
  fingerprint: string
  status: Status
  baseline: string
  destination?: string
}
interface Plan {
  planId: string
  root: Binding
  target?: Binding
  identityVersion: number
  items?: Map<string, Decision>
}
const plans = new WeakMap<Rooms, Plan>()
const stale = () => new UserError('恢复清单或目标目录已变化，请重新预览')
const invalid = () => new UserError('请只为清单中的冲突选择新文件名，保留原后缀且不要填写路径')
export function cancelBackupRestore(rooms: Rooms) { plans.delete(rooms) }

function fileName(name: unknown): name is string {
  if (typeof name !== 'string' || /[\\/\p{Cc}\p{Cf}]|~[0-9]+(?:\.|$)/u.test(name)) return false
  try { return safePath(name) === name } catch { return false }
}

function choices(input: Input, items: Map<string, Decision>) {
  const result = new Map<string, string>()
  if (input.confirmed !== true) throw new UserError('请先确认恢复清单和本机目录')
  const list = input.renames === undefined ? [] : input.renames
  if (!Array.isArray(list) || list.length > items.size) throw invalid()
  for (const value of list) {
    const row = record(value)
    if (typeof row.id !== 'string' || !fileName(row.name) || result.has(row.id)) throw invalid()
    const prior = items.get(row.id)
    if (Object.keys(row).some(key => !['name', 'id'].includes(key)) || !prior ||
        (prior.status !== 'conflict' && row.name !== prior.destination)) throw invalid()
    result.set(row.id, row.name)
  }
  return result
}

function target(root: Binding) {
  const path = locate(root, folder).full
  return lstatSync(path, { throwIfNoEntry: false }) ? locateRoot(path) : undefined
}

function currentTarget(plan: Plan, create = false) {
  const existing = target(plan.root)
  if (existing?.identity !== plan.target?.identity || existing?.root !== plan.target?.root) throw stale()
  if (!existing && create) {
    mkdirSync(join(plan.root.root, folder), { mode: 0o700 })
    plan.target = target(plan.root)
    if (!plan.target) throw stale()
  }
  return plan.target
}

function compareFile(path: string, bytes: number, version: string, object?: string): Baseline {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!stat) return { status: 'missing' }
  // A different length already proves divergence. Still bind the decision
  // to the observed object so a second edit invalidates an approved rename.
  if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bytes)) {
    return { status: 'conflict', token: [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.size].join('/') }
  }
  const local = capture(path, bytes)
  if (!local) return { status: 'conflict' }
  const same = local.version === version && (object === undefined || local.object === object)
  return { status: same ? 'same' : 'conflict', token: JSON.stringify([local.object, local.version]) }
}

/** Only a local, receipt-linked revision chain proves order. A matching title,
 * a generation in an unrelated project or a later filesystem date cannot. */
function original(rooms: Rooms, root: Binding, source: Source): Baseline {
  const { conversationId: projectId, taskId, file } = source
  const ws = new Workspace(rooms.client.store, { ownerId: rooms.accountId, projectId })
  const binding = ws.binding()
  if (binding?.identity !== root.identity || binding.root !== root.root) return { status: 'missing' }
  const all = ws.deliveries()
  const first = all.find(d => d.id === file.deliveryId)
  if (!first) return { status: 'missing' }
  if (first.taskId !== taskId || first.projectId !== projectId || first.version !== file.sha256 ||
      first.bytes !== file.size || basename(first.path) !== file.name ||
      first.backupReceipt && first.backupReceipt !== file.id) return { status: 'conflict' }
  const visited = new Set<string>()
  let delivery: Delivery = first
  for (;;) {
    if (visited.has(delivery.id) || delivery.operation === 'delete' || delivery.projectId !== projectId) {
      return { status: 'conflict' }
    }
    visited.add(delivery.id)
    const children = all.filter(d => d.revisionOf === delivery.id)
    if (!children.length) break
    if (children.length > 1) return { status: 'conflict' }
    delivery = children[0]
  }
  try {
    const candidate = ws.candidate(delivery.candidateId)
    const entry = locate(binding, delivery.path)
    if (candidate.bindingId !== binding.id || candidate.deliveryId !== delivery.id ||
        candidate.parentIdentity !== entry.parentIdentity || candidate.version !== delivery.version) {
      return { status: 'conflict' }
    }
    const local = compareFile(entry.full, delivery.bytes, delivery.version, delivery.receipt.object)
    if (delivery === first) return local
    return { status: local.status === 'same' ? 'newer' : 'conflict', token: JSON.stringify([delivery.id, local]) }
  } catch { return { status: 'conflict' } }
}

function existing(directory: Binding | undefined, name: string, file: FileDescriptor): Baseline {
  if (!directory) return { status: 'missing' }
  try {
    return compareFile(locate(directory, name).full, file.size, file.sha256)
  } catch { return { status: 'conflict' } }
}

function compare(rooms: Rooms, plan: Plan, source: Source, name: string) {
  const local = original(rooms, plan.root, source)
  const copy = existing(plan.target, name, source.file)
  const status = local.status === 'newer' || local.status === 'same' ? local.status
    : copy.status === 'missing' ? local.status : copy.status
  return { status, baseline: digest(JSON.stringify([local, copy])) }
}

interface Row {
  source: Source
  view: BackupRestoreItem
  decision: Decision
  name: string
  priorName: string
  renamed: boolean
  key: string
}

/** This is a file-only operation. Private receipts identify a single backed-up
 * delivery. files.inspect checks its own current revocation even on cache hits.
 * Project lease records, attachments and local execution state are never imported. */
export async function backupRestore(rooms: Rooms, workspace: string, live: () => boolean,
  action: 'restore.preview' | 'restore.apply', input: Input): Promise<BackupRestorePlan> {
  const { client, accountId } = rooms
  const { deviceId, identityVersion } = client.session
  const apply = action === 'restore.apply'
  const fields = apply ? ['requestId', 'planId', 'confirmed', 'renames'] : ['requestId']
  if (Object.keys(input).some(key => !fields.includes(key))) throw invalid()
  const root = locateRoot(workspace)
  if (!apply) plans.set(rooms, { planId: randomUUID(), root, target: target(root), identityVersion })
  const plan = plans.get(rooms)
  if (!plan || plan.root.root !== root.root || plan.root.identity !== root.identity ||
      apply && (plan.planId !== input.planId || !plan.items)) throw stale()
  const current = () => {
    const s = client.session
    if (!live() || !s.trusted || s.locked || s.accountId !== accountId || s.deviceId !== deviceId ||
        s.identityVersion !== plan.identityVersion || plans.get(rooms) !== plan) throw stale()
  }
  current()
  currentTarget(plan)
  const renames = apply && plan.items ? choices(input, plan.items) : new Map<string, string>()
  const result: BackupRestorePlan = { planId: plan.planId, accountId, deviceId,
    directory: join(root.root, folder), partial: false, items: [] }
  const rows = new Map<string, Row>()
  const occupied = new Map<string, Row>()
  const records = await rooms.backupRecords()
  for (const source of records.values()) {
    current()
    const { file } = source
    const { id, version, name, size } = file
    const fingerprint = digest(JSON.stringify(source))
    const prior = plan.items?.get(id)
    if (apply && prior?.fingerprint !== fingerprint || !fileName(name) ||
        file.kind !== 'backup' || file.ownerId !== accountId || !file.deliveryId ||
        /^[a-f0-9]{64}$/.test(version) && version !== file.sha256) {
      result.partial = true
      continue
    }
    try { await rooms.files.inspect(file) }
    catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('FILES_')) throw error
      result.partial = true
      continue
    }
    current()
    const key = JSON.stringify([accountId, deviceId, identityVersion, root.identity, fingerprint])
    const saved = client.store.get<string>(destinations, key)
    const extension = extname(name).toLowerCase()
    const priorName = saved && fileName(saved) && extname(saved).toLowerCase() === extension ? saved : name
    const selected = renames.get(id)
    const output = selected ?? priorName
    if (selected && (extname(selected).toLowerCase() !== extension ||
        pathKey(selected) === pathKey(priorName) && selected !== prior?.destination)) throw invalid()
    const renamed = !!selected && selected !== priorName
    const probe = compare(rooms, plan, source, priorName)
    let status = probe.status
    if (renamed && status !== 'same' && status !== 'newer') {
      status = probe.baseline === prior?.baseline && existing(plan.target, output, file).status === 'missing'
        ? 'missing' : 'conflict'
    } else if (prior && status === 'missing' &&
        (!['failed', 'missing'].includes(prior.status) || probe.baseline !== prior.baseline)) {
      status = 'conflict'
    }
    const view: BackupRestoreItem = { id, version, size, name, status,
      ...(priorName !== name && { destination: priorName, reviewLinks: true }) }
    const decision = { fingerprint, status, baseline: probe.baseline, destination: view.destination }
    const row = { source, view, decision, name: output, priorName, renamed, key }
    rows.set(id, row)
    const alias = pathKey(output)
    const collision = occupied.get(alias)
    if (collision) {
      for (const r of [collision, row]) if (r.view.status === 'missing') r.view.status = 'conflict'
    } else occupied.set(alias, row)
  }
  if (plan.items && plan.items.size !== rows.size) result.partial = true
  current()
  currentTarget(plan)
  const next = new Map<string, Decision>()
  for (const row of rows.values()) {
    const { view, source, name, priorName, decision } = row
    if (apply && view.status === 'missing') {
      const directory = currentTarget(plan, true)!
      const [receipt] = await rooms.files.restoreMany(directory.root, [{ descriptor: source.file, relativePath: name }], () => {
        current()
        currentTarget(plan)
        if (compare(rooms, plan, source, priorName).baseline !== decision.baseline ||
            existing(directory, name, source.file).status !== 'missing') throw new Error('FILES_NAME_CONFLICT')
      })
      current()
      currentTarget(plan)
      if (receipt.status === 'failed' && ['FILES_FORBIDDEN', 'FILES_REVOKED', 'FILES_RECEIPT_MISMATCH'].includes(receipt.reason ?? '')) {
        result.partial = true
        continue
      }
      view.status = receipt.status === 'already-restored' ? 'same' : receipt.status
      if (view.status === 'restored' || view.status === 'same') {
        if (row.renamed) client.store.set(destinations, row.key, name)
        if (name !== view.name) {
          view.destination = name
          view.reviewLinks = true
        }
      } else {
        decision.baseline = compare(rooms, plan, source, priorName).baseline
        if (view.status === 'failed') {
          result.partial = true
          if (row.renamed) view.status = 'conflict'
        }
      }
    }
    next.set(view.id, { ...decision, status: view.status, destination: view.destination })
    result.items.push(view)
  }
  current()
  plan.items = next
  return result
}
