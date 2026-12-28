import { ProjectService, type CloseItem } from '../app/projects/index.ts'
import type { PlainMessage } from '../app/sync/index.ts'
import type { Decision } from '../cloud/control/effects.ts'
import { digest } from './config.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

const hash = (...parts: unknown[]) => digest(JSON.stringify(parts))

// An accepted message has a new server id, sequence and timestamp. Bind the
// original envelope fields, without copying body or attachment names to the project.
function messageRevision(m: PlainMessage) {
  return hash(m.conversationId, m.clientId, m.senderId, m.agentId, m.revision, m.mode,
    m.authoredAt, m.replyTo, m.attachmentIds ?? [], m.text, m.data)
}

/** Only a send with an uncertain outcome belongs on the project checklist.
 * Offline drafts and personal simulated mail have no project effect to settle. */
export function pendingMessages(rooms: Rooms, groupIds: string[]): CloseItem[] {
  const { client, accountId } = rooms
  const scope = new Set(groupIds)
  const roots = new Set<string>()
  for (const id of scope) {
    const room = rooms.room(id)
    if (room.ownerId !== accountId || room.asAgentId || !room.memberIds.includes(accountId) ||
      !(room.kind === 'project' && !room.parentId || room.kind === 'task' && room.parentId)) {
      throw new UserError('请核对项目群和任务小群的归属')
    }
    roots.add(room.parentId ?? room.id)
  }
  const [root] = roots
  if (!client.session.trusted || client.session.accountId !== accountId ||
    roots.size !== 1 || !scope.has(root)) throw new UserError('请核对项目群主与结项范围')
  return client.outbox().filter(m => m.status === 'unknown' && m.senderId === accountId &&
    scope.has(m.conversationId) && m.mode !== 'history').map(m => {
    const revision = messageRevision(m)
    return { groupId: m.conversationId, id: 'message:' + m.clientId, kind: 'external',
      label: '群消息回执待核对 · ' + revision.slice(0, 10), revision, action: 'reconcile' }
  })
}

async function originalReceipt(rooms: Rooms, item: CloseItem, queued: () => Set<string>) {
  const { client, accountId } = rooms
  const { id, groupId, revision } = item
  if (id.startsWith('message:')) {
    const clientId = id.slice('message:'.length)
    // SyncClient.refresh already queried every unknown envelope. Read only
    // the accepted copy here. A missing receipt never authorizes another send.
    if (queued().has(clientId)) return
    const m = await client.reconcile(clientId)
    if (m.status === 'sent' && m.senderId === accountId && m.clientId === clientId &&
      m.conversationId === groupId && messageRevision(m) === revision) {
      return { outcome: 'sent' as const, receipt: hash(revision, 'sent', m.id, m.seq) }
    }
  } else if (id.startsWith('effect:')) {
    const decisionId = id.slice('effect:'.length)
    const d = await client.call<Decision & { maySend: boolean, releaseRevision?: string }>(
      'control.decision', { projectId: groupId, decisionId })
    if (d.decisionId === decisionId && d.status === 'RELEASED_TO_SEND' && d.maySend === false &&
      d.releaseRevision === revision && d.sender?.accountId === accountId && d.receipt &&
      ['completed', 'rejected'].includes(d.receipt.result) && /^[a-f0-9]{64}$/.test(d.receipt.evidenceHash)) {
      return { outcome: d.receipt.result, receipt: hash(revision, d.receipt.result, d.receipt.evidenceHash) }
    }
  }
}

/** Called after a live roster and message refresh. No timers or dispatch path. */
export async function reconcileClosed(rooms: Rooms, live: () => boolean) {
  if (!live()) return
  const { client, accountId } = rooms
  const store = client.store
  const current = () => {
    if (!live()) return false
    try { return client.store === store && client.session.trusted && client.session.accountId === accountId }
    catch { return false }
  }
  if (!current()) return
  const service = new ProjectService(store)
  let outbox: Set<string> | undefined
  const queued = () => outbox ??= new Set(client.outbox().map(m => m.clientId))
  for (const group of service.listGroups()) {
    if (group.status !== 'closed' || group.ownerId !== accountId || !group.closedItems?.length) continue
    const room = rooms.state.conversations.find(r => r.id === group.groupId)
    if (!room || room.asAgentId || room.ownerId !== accountId || !room.memberIds.includes(accountId) ||
      (room.parentId ?? room.id) !== group.projectId) continue
    for (const operation of group.obligations) {
      if (operation.kind !== 'external' || operation.status !== 'checking') continue
      const item = group.closedItems.find(i => i.groupId === group.groupId && i.id === operation.id &&
        i.kind === 'external' && i.action === 'reconcile')
      if (!current()) return
      if (!item) continue
      // A timeout or missing local history leaves just this operation open.
      const result = await originalReceipt(rooms, item, queued).catch(() => undefined)
      if (!current()) return
      if (!result) continue
      const latest = service.getGroup(group.groupId)
      if (latest.status === 'closed' && latest.closedItems?.some(i =>
        i.kind === 'external' && i.id === item.id && i.revision === item.revision)) {
        service.recordReceipt(group.groupId, item.id, result.receipt, result.outcome)
      }
    }
  }
}
