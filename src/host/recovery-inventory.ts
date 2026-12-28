import { basename } from 'node:path'
import { ProjectService } from '../app/projects/index.ts'
import type { FileDescriptor } from '../app/transfers/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { Input, ProjectView } from '../shared/api.ts'
import type { RecoveryInventory, RecoveryItem } from '../shared/recovery-inventory.ts'
import { digest } from './config.ts'
import { UserError } from './http.ts'
import { attachmentDescriptor, isProject, type Rooms } from './rooms.ts'
import type { HostTemporary } from './temporary.ts'

interface Options {
  project: (conversationId: string) => ProjectView | undefined
  temporary: Pick<HostTemporary, 'recoverySources'>
  canRun: (conversationId: string) => boolean
}

const binding = (room: string, task: string, delivery: string) => JSON.stringify([room, task, delivery])
const visible = (room: ConversationView, accountId: string) => !room.asAgentId && !room.staleMemberIds?.length &&
  room.memberIds.includes(accountId) && room.members.some(m => m.accountId === accountId && !m.asAgentId)
const validName = (value: string) => typeof value === 'string' && value.trim() && value.length <= 255 &&
  !/[\\/:\p{Cc}\p{Cf}]/u.test(value) && value !== '.' && value !== '..'

function sources(conversationId: string, refs: Awaited<ReturnType<HostTemporary['recoverySources']>>) {
  const rows = new Map<string, RecoveryItem>()
  for (const { taskId, sourceId, version, range, expiresAt } of refs) {
    const id = digest(JSON.stringify([conversationId, taskId, sourceId, version]))
    const row: RecoveryItem = rows.get(id) ?? {
      kind: 'source', status: 'missing-original', id, name: '工作区原件', conversationId, taskId, version, ranges: [],
    }
    if (expiresAt !== undefined) row.expiresAt = Math.min(row.expiresAt ?? expiresAt, expiresAt)
    if (range) row.ranges!.push(range)
    rows.set(id, row)
  }
  for (const row of rows.values()) {
    const merged: NonNullable<RecoveryItem['ranges']> = []
    for (const range of row.ranges!.sort((a, b) => a.from - b.from)) {
      const prior = merged.at(-1)
      if (prior && range.from <= prior.to + 1) prior.to = Math.max(prior.to, range.to)
      else merged.push({ ...range })
    }
    row.ranges = merged
  }
  return [...rows.values()]
}

/** The first screen of a new device can be newer than its contiguous cursor. Check both
 * portions without filling the gap, joining them into a transcript or marking anything read. */
function* history(rooms: Rooms, room: ConversationView, result: RecoveryInventory) {
  const { client } = rooms
  const cursor = Math.min(room.lastSeq, client.cursor(room.id))
  if (cursor < room.lastSeq) {
    result.partial = true
    client.page(room, 1, 1) // Assert this admission before reading a locally verified suffix.
    yield client.recent(room.id, 100).filter(m => m.seq > cursor && m.seq <= room.lastSeq)
  }
  let before = cursor + 1
  while (before > 1) {
    const page = client.page(room, before, 100)
    yield page.messages
    if (!page.hasMore) break
    before = page.messages[0].seq
  }
}

/** Account-private backups, signed message attachments and project receipts have distinct authorities.
 * No caller-supplied path, file reference, decryption key or task selection is accepted. */
export async function recoveryInventory(rooms: Rooms, options: Options, input: Input): Promise<RecoveryInventory> {
  if (Object.keys(input).some(key => key !== 'requestId')) throw new UserError('恢复清单只核对本账号已有记录')
  const { client, accountId } = rooms
  const { deviceId, identityVersion } = client.session
  const current = () => {
    const session = client.session
    if (!session.trusted || session.locked || session.accountId !== accountId || session.deviceId !== deviceId ||
        session.identityVersion !== identityVersion) throw new UserError('请重新解锁本设备并核对账号')
  }
  current()
  const result: RecoveryInventory = { accountId, deviceId, items: [], partial: false }
  const projects = new ProjectService(client.store)
  const backups = new Map<string, RecoveryItem>()
  async function inspect(file: FileDescriptor, conversationId: string, messageId?: string) {
    if (!validName(file.name)) {
      result.partial = true
      return
    }
    try {
      const status = await rooms.files.inspect(file, { messageId })
      const { kind, id, name, size, version, sha256 } = file
      return { kind, id, name, size, version, sha256, status, conversationId, ...(messageId && { messageId }) }
    } catch (error) {
      // Revoked objects and invalid bindings must not reappear from an earlier cache.
      if (!(error instanceof Error) || !error.message.startsWith('FILES_')) throw error
      result.partial = true
    }
  }
  for (const { file, conversationId, taskId } of (await rooms.backupRecords()).values()) {
    if (/^[a-f0-9]{64}$/.test(file.version) && file.version !== file.sha256) {
      result.partial = true
      continue
    }
    const row = await inspect(file, conversationId)
    if (row) backups.set(binding(conversationId, taskId, file.deliveryId!), { ...row, taskId })
  }
  result.items.push(...backups.values())
  for (const room of rooms.state.conversations) {
    if (room.asAgentId) continue
    if (!visible(room, accountId)) {
      result.partial = true
      continue
    }
    const conversationId = room.id
    const rows: RecoveryItem[] = []
    try {
      for (const page of history(rooms, room, result)) {
        const messages = page.filter(m => m.attachmentIds?.length && m.status === 'sent' && m.mode === 'message')
        for (let offset = 0; offset < messages.length; offset += 3) {
          const batch = await Promise.all(messages.slice(offset, offset + 3).map(message => {
            const file = attachmentDescriptor(message)
            if (!file || message.attachmentIds!.length !== 1 || message.conversationId !== conversationId) {
              result.partial = true
              return
            }
            return inspect(file, conversationId, message.id)
          }))
          for (const row of batch) if (row) rows.push(row)
        }
      }
    } catch (error) {
      if (!(error instanceof Error) ||
          !['SYNC_STALE_ROOM', 'SYNC_ROOM_FORBIDDEN', 'SYNC_HISTORY_GAP'].includes(error.message)) throw error
      result.partial = true
      continue
    }
    if (isProject(room) && room.ownerId === accountId) {
      const project = options.project(conversationId)
      if (project?.conversationId === conversationId) {
        const group = projects.getGroup(conversationId)
        const receipts = new Map(group.tasks.map(t => [t.id, t]))
        for (const task of project.tasks) {
          if (task.status !== 'delivered') continue
          const receipt = receipts.get(task.id)
          const id = receipt?.deliveryReceipt
          if (group.ownerId !== accountId || !id || !task.path || !task.version || task.version !== receipt.accepted?.version ||
            typeof task.text !== 'string' || !validName(basename(task.path))) {
            result.partial = true
            continue
          }
          const name = basename(task.path)
          const sha256 = digest(task.text)
          const backup = backups.get(binding(conversationId, task.id, id))
          if (backup && backup.name === name && backup.sha256 === sha256 && backup.version === sha256 &&
              backup.size === Buffer.byteLength(task.text)) {
            backup.projectVersion = task.version
            continue
          }
          if (backup) result.partial = true
          rows.push({ kind: 'delivery', status: 'version-only', id, name, conversationId,
            taskId: task.id, version: task.version, sha256 })
        }
        if (!options.canRun(conversationId)) result.partial = true
        else if (project.tasks.some(t => t.status !== 'cancelled')) {
          try { rows.push(...sources(conversationId, await options.temporary.recoverySources(conversationId))) }
          catch (error) {
            if (!(error instanceof UserError)) throw error
            result.partial = true
          }
        }
      } else result.partial = true
    }
    const latest = rooms.state.conversations.find(r => r.id === conversationId)
    if (latest?.membershipId === room.membershipId && latest.revision === room.revision && visible(latest, accountId)) {
      result.items.push(...rows)
    } else result.partial = true
  }
  current()
  result.items = result.items.filter(item => item.expiresAt === undefined || item.expiresAt > Date.now())
  return result
}
