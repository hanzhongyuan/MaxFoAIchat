import { basename } from 'node:path'
import { ProjectService, type ProjectGroup, type ProjectTask } from '../app/projects/index.ts'
import { details, docs } from '../app/automation/transfer.ts'
import { hash, taskKey, type Version } from '../app/automation/contracts.ts'
import { Workspace, digest } from '../app/workspace/index.ts'
import type { FileDescriptor } from '../app/transfers/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Rooms } from './rooms.ts'

const day = 86_400_000
export interface BackupExpiry { at: number, expiresAt: number, basis: string }
export interface ExpiryGroup { id: string, membershipId: string, data?: unknown, temporary?: unknown }
export type ExpiryLimits = Map<string, Map<string, number>>
interface Retention { copyRetention?: { days: number | null } }
function daysFor(detail: Retention | undefined, defaultDays: number) {
  const days = detail?.copyRetention?.days ?? defaultDays
  return Number.isSafeInteger(days) && days >= 0 && days <= 3650 ? days : undefined
}

// Bind only a shorter lifetime. This private envelope can never create an
// acceptance, a project delivery, a restored file or a new right to read.
function basis(group: ProjectGroup, membership: string, task: ProjectTask, doc: Version | undefined,
  file: FileDescriptor, at: number, expiresAt: number) {
  if (!doc || !task.submission || !task.accepted || task.status !== 'accepted' ||
      task.accepted.reviewerId !== group.ownerId || task.submission.version !== doc.version ||
      task.accepted.version !== doc.version || file.version !== file.sha256 || doc.digest !== file.sha256 ||
      digest(doc.text) !== file.sha256 || Buffer.byteLength(doc.text) !== file.size ||
      file.kind !== 'backup' || !file.deliveryId || file.ownerId !== group.ownerId) return
  return hash(['backup-expiry/1', group.ownerId, group.projectId, group.groupId, membership,
    task.id, task.assigneeId, task.submission, task.accepted, doc.runId, file.id, file.manifestHash,
    file.deliveryId, file.sha256, file.size, at, expiresAt])
}

/** Called only after the explicit upload of immutable bytes from the local workspace. */
export function backupExpiry(store: Store, membership: string, id: string, taskId: string,
  file: FileDescriptor, retentionDays: number): BackupExpiry | undefined {
  if (!file.deliveryId) return
  const group = new ProjectService(store).getGroup(id)
  const task = group.tasks.find(t => t.id === taskId)
  if (!task?.submission || task.deliveryReceipt !== file.deliveryId) return
  const delivery = new Workspace(store, { projectId: id, ownerId: group.ownerId }).delivery(file.deliveryId)
  if (delivery.taskId !== taskId || delivery.projectId !== id || delivery.operation !== 'create' ||
      delivery.acceptedBy !== group.ownerId || delivery.approvedBy !== group.ownerId ||
      delivery.evidence !== task.accepted?.evidence || delivery.version !== file.sha256 ||
      delivery.bytes !== file.size || basename(delivery.path) !== file.name ||
      delivery.receipt.operationId !== file.deliveryId || delivery.backup !== 'uploading') return
  const end = group.events.find(e => e.kind === 'delivered' && e.taskId === taskId &&
    e.actorId === group.ownerId && e.ref === file.deliveryId)
  const days = daysFor(store.get<Retention>(details, taskKey(id, taskId)), retentionDays)
  if (!end || !Number.isSafeInteger(end.at) || days === undefined) return
  const at = end.at
  const expiresAt = at + days * day
  const doc = store.get<Version>(docs, task.submission.result)
  const proof = basis(group, membership, task, doc, file, at, expiresAt)
  if (proof) return { at, expiresAt, basis: proof }
}

/** Prepare limits only for tasks in the incoming project snapshot. The caller
 * rechecks the live head and imports the validated packet before using them. */
export async function backupLimits(rooms: Rooms, workspaceDeviceId: string, groups: ExpiryGroup[],
  retentionDays: number) {
  const limits: ExpiryLimits = new Map()
  const candidates = new Map<string, { group: ProjectGroup, membership: string,
    docs: Map<string, Version>, links: Map<string, Retention> }>()
  for (const { id, membershipId, temporary, data } of groups) {
    const packet = data as { project?: ProjectGroup, documents?: [string, Version][], links?: [string, Retention][] }
    const group = packet?.project
    if (temporary && group?.ownerId === rooms.accountId && group.groupId === id &&
        group.projectId === groups[0]?.id && Array.isArray(group.tasks) &&
        group.tasks.some(task => task.accepted && !task.deliveryReceipt)) {
      candidates.set(id, { group, membership: membershipId, docs: new Map(packet.documents), links: new Map(packet.links) })
    }
  }
  if (!candidates.size) return { limits, unavailable: false }
  let unavailable = false
  const records = await rooms.backupRecords()
  for (const { conversationId, taskId, file, expiry, senderDeviceId } of records.values()) {
    const info = candidates.get(conversationId)
    if (!info || !expiry || senderDeviceId !== workspaceDeviceId) continue
    const task = info.group.tasks.find(t => t.id === taskId)
    const days = daysFor(info.links.get(taskId), retentionDays)
    if (!task?.submission || task.deliveryReceipt || days === undefined) continue
    const { at, expiresAt } = expiry
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(expiresAt) || expiresAt < at ||
        expiresAt - at > 3650 * day || typeof expiry.basis !== 'string' ||
        expiry.basis !== basis(info.group, info.membership, task, info.docs.get(task.submission.result),
          file, at, expiresAt)) continue
    try { await rooms.files.inspect(file) } catch { unavailable = true; continue }
    const group = limits.get(conversationId) ?? new Map<string, number>()
    group.set(taskId, Math.min(expiresAt, at + days * day, group.get(taskId) ?? Infinity))
    limits.set(conversationId, group)
  }
  return { limits, unavailable }
}
