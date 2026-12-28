import type { ChatState, ConversationView } from '../cloud/chat/types.ts'
import type { Input } from '../shared/api.ts'
import { id, integer, string } from './config.ts'
import { UserError } from './http.ts'
import type { Rooms } from './rooms.ts'

const fields = new Set(['conversationId', 'sourceConversationId', 'sourceMessageId', 'requestId',
  'summary', 'confirmDisclosure', 'sourceSeq', 'sourceRevision', 'targetRevision'])
const changed = '会话成员或权限已变化，请刷新后重新确认转发范围。'
const unavailable = '只能转发本人以真人身份发送且当前可见的原消息摘要。'

function human(room: ConversationView, accountId: string) {
  return room.memberIds.includes(accountId) && !room.asAgentId && room.kind !== 'agent' &&
    (room.kind !== 'ai' || room.ownerId === accountId) && !room.staleMemberIds?.includes(accountId)
}

/** A sequence is only a lookup hint. Match the server id in the authenticated
 * cache for this admission, never renderer text, an outbox row or a reply id. */
function original(rooms: Rooms, room: ConversationView, messageId: string, sourceSeq: unknown) {
  const seq = sourceSeq === undefined ? undefined : integer(sourceSeq, 1, Number.MAX_SAFE_INTEGER - 1)
  const cursor = rooms.client.cursor(room.id)
  // The signed first screen can be visible before the older gap is filled.
  // Don't advance the read cursor or fetch the whole transcript to quote it.
  if ((seq ?? rooms.client.latest(room.id)?.seq ?? 0) > cursor) {
    const item = rooms.client.recent(room.id, 500).find(m => m.id === messageId && (seq === undefined || m.seq === seq))
    if (item || seq !== undefined) return item
  }
  let before = (seq ?? cursor) + 1
  for (;;) {
    const page = rooms.client.page(room, before, seq === undefined ? 64 : 1)
    const message = page.messages.find(m => m.id === messageId)
    if (message && (seq === undefined || message.seq === seq)) return message
    const next = page.messages[0]?.seq
    if (seq !== undefined || !page.hasMore || !next || next >= before) return
    before = next
  }
}

/** A new, explicitly disclosed text envelope. The source is used solely for
 * authorization. Assignments, grants and attachments stay in the source room. */
export async function forward(rooms: Rooms, input: Input) {
  const { client, accountId } = rooms
  const session = client.session
  if (!session.trusted || session.locked || session.accountId !== accountId) throw new UserError(changed)
  if (input.confirmDisclosure !== true) throw new UserError('请先确认允许向目标会话披露这份摘要。')
  if (Object.keys(input).some(k => !fields.has(k))) throw new UserError('转发只允许文字摘要，不能附带其他操作。')
  const source = rooms.room(input.sourceConversationId)
  const target = rooms.room(input.conversationId)
  if (source.id === target.id) throw new UserError('请选择另一个会话接收摘要。')
  if (!human(source, accountId)) throw new UserError(unavailable)
  if (!human(target, accountId)) throw new UserError('请选择本人有权以真人身份发言的目标会话。')
  if ((input.sourceRevision !== undefined && input.sourceRevision !== source.revision) ||
      (input.targetRevision !== undefined && input.targetRevision !== target.revision)) throw new UserError(changed)
  const clientId = id(input.requestId)
  const summary = string(input.summary, 2000)
  const message = original(rooms, source, id(input.sourceMessageId), input.sourceSeq)
  if (!message || message.conversationId !== source.id || message.status !== 'sent' ||
      message.senderId !== accountId || message.agentId) throw new UserError(unavailable)
  if (message.mode !== 'message') {
    if (message.mode !== 'history' || message.agentId !== undefined || message.data !== undefined ||
        message.replyTo !== undefined || !((message.seq ?? 0) > 0) ||
        (message.attachmentIds !== undefined && (!Array.isArray(message.attachmentIds) || message.attachmentIds.length !== 0)) ||
        source.kind !== 'ai' || source.ownerId !== accountId || source.memberIds.length !== 1 ||
        source.memberIds[0] !== accountId || source.agentIds?.length !== 1 ||
        !rooms.state.agents.some(agent => agent.id === source.agentIds?.[0] &&
          agent.ownerId === accountId && !agent.manager)) throw new UserError(unavailable)
  }

  const state = await client.call<ChatState>('chat.state')
  if (client.session.token !== session.token) throw new UserError(changed)
  for (const room of [source, target]) {
    const live = state.conversations.find(r => r.id === room.id)
    if (!live || !human(live, accountId) || (room === target && live.staleMemberIds?.length) || live.kind !== room.kind ||
        live.membershipId !== room.membershipId || live.revision !== room.revision) throw new UserError(changed)
  }
  // The server rechecks source visibility at commit. Pin the reviewed audience
  // through key lookup, signing, and any later explicit retry of the envelope.
  const sent = await client.forward(target.id, summary, {
    sourceConversationId: source.id, sourceMessageId: message.id, confirmDisclosure: true,
  }, { clientId, expectedRevision: target.revision }).catch((error: unknown) => {
    if (error instanceof Error && ['SYNC_AUDIENCE_CHANGED', 'SYNC_MEMBERSHIP_CHANGED', 'SYNC_STALE_ROOM',
      'CHAT_MEMBERSHIP_STALE', 'CHAT_REVISION_STALE'].includes(error.message)) throw new UserError(changed)
    throw error
  })
  if (sent.status === 'unknown') throw new UserError('摘要发送回执待核对，请查看待发箱，避免重复转发。')
  if (sent.status === 'queued') throw new UserError('摘要尚未发出，请在恢复连接后前往待发箱核对。')
  return sent
}
