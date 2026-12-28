import type { CopyPacket, CopyRef } from '../harness/copies/index.ts'
import type { ProjectGroup } from '../app/projects/index.ts'
import { digest } from './config.ts'
import { UserError } from './http.ts'

export interface RemovalTarget {
  conversationId: string
  taskId: string
  actorId: string
  id: string
  version: string
}
export interface RemovalRecord {
  kind: 'temporary-v1'
  seq: number
  reference: string
  position: number
}

interface Group { id: string, membershipId: string, data?: unknown, temporary?: unknown }
interface Body { contract: string, ownerId: string, projectId: string, groups: Group[] }
interface Entry { group: Group, packet: CopyPacket, task: ProjectGroup['tasks'][number] }

function check(value: unknown): asserts value {
  if (!value) throw new UserError('临时副本、任务归属或删除记录不完整，已暂停操作')
}
const hash = (...fields: unknown[]) => digest(JSON.stringify(fields))
const valid = (id: unknown) => typeof id === 'string' && !!id.trim()
const hex = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
const refFields = new Set(['id', 'accountId', 'deviceId', 'workId', 'runId', 'taskId', 'actorId', 'purpose',
  'sourceId', 'source', 'version', 'permissionRef', 'createdAt', 'step', 'range', 'dependencies', 'sync', 'expiresAt'])
const envelope = new Set(['schema', 'from', 'to', 'ref', 'kind', 'gaps'])

function inventory(body: Body, local = false) {
  check(body?.contract === 'maxfo.project.snapshot.1' && valid(body.ownerId) && valid(body.projectId) &&
    Array.isArray(body.groups) && body.groups[0]?.id === body.projectId)
  const entries = new Map<string, Entry>()
  const dependencies = new Set<string>()
  const rooms = new Set<string>()
  for (const group of body.groups) {
    check(valid(group?.id) && valid(group.membershipId) && !rooms.has(group.id))
    rooms.add(group.id)
    if (group.temporary === undefined) continue
    const snapshot = group.temporary as { contract: string, accountId: string, conversationId: string,
      from: string, packets: CopyPacket[] }
    const data = group.data as { contract: string, owner: string, id: string, project: ProjectGroup }
    check(snapshot?.contract === 'temporary/1' && snapshot.accountId === body.ownerId &&
      snapshot.conversationId === group.id && valid(snapshot.from) && Array.isArray(snapshot.packets) &&
      data?.contract === 'automation/1' && data.owner === body.ownerId && data.id === group.id &&
      data.project?.groupId === group.id && data.project.projectId === body.projectId &&
      data.project.ownerId === body.ownerId && Array.isArray(data.project.tasks))
    const tasks = new Map<string, Entry['task']>()
    for (const task of data.project.tasks) {
      // Same shared task scope as TaskModels.key and HostTemporary.
      const key = hash('task', body.ownerId, group.id, task?.id, true)
      check(valid(task?.id) && !tasks.has(key))
      tasks.set(key, task)
    }
    for (const packet of snapshot.packets) {
      const ref = packet?.ref
      const task = ref?.taskId && tasks.get(ref.taskId)
      check(task && packet.schema === 1 && packet.from === snapshot.from &&
        ['text', 'restricted', 'reference', 'expired', 'deleted', 'revoked'].includes(packet.kind) &&
        packet.to === hash('temporary/1', body.ownerId, ref.taskId) && ref.accountId === body.ownerId &&
        valid(ref.actorId) && valid(ref.id) && !entries.has(ref.id) &&
        Array.isArray(ref.dependencies) && ref.dependencies.every(valid) && Array.isArray(packet.gaps))
      if (ref.actorId !== task.assigneeId) {
        // A prior assignee's data is never transferred. The only permitted
        // proof is a terminal marker checked against the full removal ledger.
        check(Array.isArray(task.previousAssignees) && task.previousAssignees.includes(ref.actorId) &&
          (packet.kind === 'deleted' || local && (packet.kind === 'expired' || packet.kind === 'revoked')))
      }
      entries.set(ref.id, { group, packet, task })
      for (const dependency of ref.dependencies) dependencies.add(dependency)
    }
  }
  return { entries, dependencies }
}

// A new sender and an earlier expiry cannot change the identity of the original excerpt.
function reference(body: Body, group: Group, ref: CopyRef) {
  const range = ref.range
  check(ref.source === 'tool' && ref.sync === 'text' && range?.unit === 'line' &&
    Object.keys(ref).every(key => refFields.has(key)) &&
    Object.keys(range).every(key => ['unit', 'from', 'to'].includes(key)) &&
    Number.isSafeInteger(range.from) && range.from >= 1 && Number.isSafeInteger(range.to) && range.to >= range.from &&
    hex(ref.sourceId) && hex(ref.version) && hex(ref.workId) && ref.runId === ref.workId &&
    valid(ref.deviceId) && ref.id === hash(ref.workId, ref.runId, ref.workId) && !ref.dependencies.length &&
    ref.step === 0 && ref.purpose === undefined && ref.permissionRef === undefined &&
    Number.isSafeInteger(ref.createdAt) && ref.createdAt >= 0 &&
    (ref.expiresAt === undefined || Number.isSafeInteger(ref.expiresAt) && ref.expiresAt >= 0))
  return 'temporary-v1:' + hash('temporary-v1', body.projectId, group.id, group.membershipId, ref.accountId,
    ref.deviceId, ref.taskId, ref.actorId, ref.workId, ref.runId, ref.id, ref.sourceId, ref.version, range.from, range.to)
}

/** Only mutate the selected packet of a detached, authenticated snapshot. */
export function removeExcerpt(body: Body, target: RemovalTarget) {
  const { entries, dependencies } = inventory(body)
  const entry = entries.get(target?.id)
  if (!entry) throw new UserError('未找到已同步的这条摘录，请重新核对副本列表')
  if (dependencies.has(target.id)) throw new UserError('其他临时副本仍引用这条摘录，无法只移除这一条')
  const { group, packet, task } = entry
  const { ref, from, to } = packet
  if (task.status === 'cancelled') throw new UserError('任务已取消，无法通过此入口移除临时摘录')
  check(group.id === target.conversationId && task.id === target.taskId &&
    ['waiting', 'assigned', 'running', 'paused', 'submitted', 'accepted'].includes(task.status) &&
    ref.actorId === target.actorId && ref.version === target.version && packet.kind === 'text' && !packet.gaps.length &&
    (ref.expiresAt === undefined || ref.expiresAt > Date.now()) &&
    typeof packet.body?.text === 'string' && packet.body.text.trim() && packet.body.summary === '' &&
    Object.keys(packet.body).every(key => key === 'text' || key === 'summary') &&
    Object.keys(packet).every(key => envelope.has(key) || key === 'body' || key === 'digest') &&
    packet.digest === digest(JSON.stringify({ text: packet.body.text, summary: '' })))
  const key = reference(body, group, ref)
  const packets = (group.temporary as { packets: CopyPacket[] }).packets
  packets[packets.indexOf(packet)] = { schema: 1, from, to, ref, kind: 'deleted', gaps: [] }
  return { reference: key, sourceId: ref.sourceId, from: ref.range!.from, to: ref.range!.to }
}

function match(body: Body, records: readonly RemovalRecord[], local: boolean) {
  check(Array.isArray(records))
  const { entries, dependencies } = inventory(body, local)
  const pending = new Set<string>()
  const normalize: CopyPacket[] = []
  let position = 0
  for (const record of records) {
    check(record?.kind === 'temporary-v1' && record.seq === pending.size + 1 &&
      Number.isSafeInteger(record.position) && record.position > position && !pending.has(record.reference))
    pending.add(record.reference)
    position = record.position
  }
  for (const { group, packet, task } of entries.values()) {
    const { kind, ref } = packet
    if (kind !== 'deleted' && !(local && (kind === 'expired' || kind === 'revoked'))) continue
    const current = ref.actorId === task.assigneeId
    if (current && kind !== 'deleted' && (ref.source !== 'tool' || ref.sync !== 'text' || ref.range?.unit !== 'line')) continue
    const key = reference(body, group, ref)
    if (current && kind !== 'deleted' && !pending.has(key)) continue
    check(pending.delete(key) && !dependencies.has(ref.id) && packet.gaps.length === 0 &&
      Object.keys(packet).every(k => envelope.has(k)))
    if (kind !== 'deleted') normalize.push(packet)
  }
  check(!pending.size)
  return normalize
}

export function verifyRemovals(body: Body, records: readonly RemovalRecord[]) {
  match(body, records, false)
}

/** Outgoing copies only. Earlier local expiry or revocation remains authoritative in storage. */
export function normalizeRemovals(body: Body, records: readonly RemovalRecord[]) {
  for (const packet of match(body, records, true)) packet.kind = 'deleted'
  verifyRemovals(body, records)
}
