import { randomUUID } from 'node:crypto'
import type { PlainMessage } from '../app/sync/index.ts'
import { UserError } from './http.ts'
import { isProject, type Rooms } from './rooms.ts'

/** An explicit retry keeps the automation operation id across manager changes.
 * The host may acknowledge a former manager's post, never speak as that card. */
export async function postProjectMessage(rooms: Rooms, roomId: string, text: string, agentId?: string,
  clientId: string = randomUUID(), replyTo?: string) {
  const { client, accountId } = rooms
  const room = rooms.room(roomId)
  const sender = agentId ?? room.managerId
  const manager = sender === room.managerId
  if (replyTo !== undefined && (!manager || !replyTo.trim())) throw new UserError('仅管理员可回复已核实的公开问题')
  const checkRoom = () => {
    const current = rooms.room(roomId)
    const actor = rooms.state.agents.find(a => a.id === sender)
    if (!isProject(current) || current.asAgentId || current.ownerId !== accountId || !current.memberIds.includes(accountId) ||
        current.staleMemberIds?.length || client.session.accountId !== accountId ||
        current.membershipId !== room.membershipId || current.revision !== room.revision ||
        !actor || actor.ownerId !== accountId || !current.agentIds.includes(actor.id) ||
        !!actor.manager !== manager || manager && (actor.shared || current.managerId !== sender ||
          current.managerGeneration !== room.managerGeneration)) {
      throw new UserError('本群发言授权已变化，请重新核对')
    }
  }
  const checkPost = (m: PlainMessage, card: string | undefined) => {
    if (!card || m.agentId !== card || m.senderId !== accountId || m.clientId !== clientId ||
        m.conversationId !== roomId || m.mode !== 'message' || m.text !== text ||
        m.replyTo !== replyTo || m.attachmentIds?.length || m.data !== undefined ||
        (m.status !== 'queued' || m.revision !== 0) && m.revision !== room.revision) {
      throw new UserError('原消息与本群发布内容或授权范围不一致')
    }
  }

  checkRoom()
  let result: PlainMessage
  const previous = manager && (room.managerGeneration ?? 1) > 1 ? await client.ownPost(room, clientId) : undefined
  if (previous) {
    const { agentId: prior } = previous
    checkPost(previous, prior)
    if (prior !== sender) {
      const evidence = await client.call<{ valid: boolean }>('chat.isRetiredManager', {
        conversationId: roomId, membershipId: room.membershipId, revision: room.revision, agentId: prior,
      })
      if (evidence?.valid !== true) throw new UserError('无法核实原消息由本群管理员发布')
    }
    const verified = previous.status === 'unknown' ? await client.reconcile(clientId) : previous
    checkRoom()
    checkPost(verified, prior)
    if (verified.status === 'sent') return { id: verified.id, clientId: verified.clientId }
    if (verified.status !== 'queued') throw new UserError('发布尚未收到回执')
    result = await client.retryManagerPost(room, verified, replyTo)
  } else {
    checkRoom()
    result = await client.send(roomId, text, { clientId, agentId: sender, expectedRevision: room.revision, replyTo })
  }
  if (result.status !== 'sent') throw new UserError('发布尚未收到回执')
  checkPost(result, sender)
  return { id: result.id, clientId: result.clientId }
}
