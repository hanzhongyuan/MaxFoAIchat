import type { TaskTurn } from '../app/automation/index.ts'
import type { PlainMessage } from '../app/sync/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { digest } from './config.ts'
import { isProject, type Rooms } from './rooms.ts'

/** Only the original direct assignment may open a public worker thread.
 * Follow the signed reply chain rather than trusting a title or a UI task id. */
function assignment(rooms: Rooms, group: string, sourceId: string, actor: string) {
  const room = rooms.room(group)
  if (!isProject(room) || room.ownerId !== rooms.accountId || room.asAgentId || room.staleMemberIds?.length ||
      !room.agentIds.includes(actor) || room.memberIds.length !== 1 || room.memberIds[0] !== rooms.accountId ||
      room.members.some(member => member.accountId !== rooms.accountId || member.asAgentId) ||
      !room.agentIds.every(id => rooms.state.agents.some(a => a.id === id && a.ownerId === rooms.accountId)) ||
      !rooms.state.agents.some(a => a.id === actor && a.ownerId === rooms.accountId && !a.manager)) return
  const message = rooms.deliveredMessage(room, sourceId)
  if (message.mode !== 'message' || message.senderId !== rooms.accountId || message.agentId ||
      message.revision !== room.revision || message.attachmentIds?.length ||
      !message.data || Object.keys(message.data).length !== 1 ||
      (message.data as { assignment?: string }).assignment !== actor) return
  return { room, message }
}

export function isTaskReply(rooms: Rooms, answer: PlainMessage, sourceId: string, actor: string) {
  if (!answer.replyTo || answer.senderId !== rooms.accountId || answer.status !== 'sent' ||
      answer.mode !== 'message' || answer.agentId || answer.attachmentIds?.length || answer.data ||
      !answer.text.trim() || answer.text.length > 8000) return false
  const original = assignment(rooms, answer.conversationId, sourceId, actor)
  if (!original || answer.revision !== original.room.revision) return false
  const question = rooms.deliveredMessage(original.room, answer.replyTo)
  return question.mode === 'message' && question.senderId === rooms.accountId && question.agentId === actor &&
    question.revision === original.room.revision && !question.data && !question.attachmentIds?.length &&
    question.seq > original.message.seq && question.seq < answer.seq
}

export async function postTaskTurn(rooms: Rooms, turn: TaskTurn, generated: (id: string) => void) {
  const { conversationId: group, sourceMessageId, agentId, replyMessageId, text } = turn
  const original = assignment(rooms, group, sourceMessageId, agentId)
  if (!original || !text.trim() || text.length > 600 ||
      sanitizeText(text, { source: 'model' }).status !== 'complete') return
  const { room } = original
  // A short document draft is still a draft. Only conversational Q&A goes
  // inline; otherwise a notification opens the full candidate for review.
  if (turn.kind === 'answer' && !replyMessageId &&
      !/[?？]|请问|天气|怎么样|如何|多少|哪[个里些]|为什么|能否|可不可以/u.test(original.message.text)) return
  if (replyMessageId && !isTaskReply(rooms, rooms.deliveredMessage(room, replyMessageId), sourceMessageId, agentId)) return
  const clientId = digest(JSON.stringify(['task-turn', group, turn.taskId, turn.runId, turn.kind]))
  const replyTo = replyMessageId ?? sourceMessageId
  generated(clientId)
  const post = await rooms.client.send(group, text, { clientId, agentId, replyTo, expectedRevision: room.revision })
  if (post.status !== 'sent' || post.senderId !== rooms.accountId || post.conversationId !== group ||
      post.revision !== room.revision || post.agentId !== agentId || post.clientId !== clientId ||
      post.text !== text || post.replyTo !== replyTo) throw new Error('群内任务答复未确认')
  return { id: post.id }
}
