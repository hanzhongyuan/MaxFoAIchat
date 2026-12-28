import type { TaskTurn } from '../app/automation/index.ts'
import type { PlainMessage } from '../app/sync/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import { digest } from './config.ts'
import { isProject, type Rooms } from './rooms.ts'

/** Either a signed direct assignment or a verified local manager receipt can
 * open a worker thread. The latter can only reference plain owner text. */
function assignment(rooms: Rooms, group: string, sourceId: string, actor: string, byManager:boolean) {
  const room = rooms.room(group)
  if (!isProject(room) || room.ownerId !== rooms.accountId || room.asAgentId || room.staleMemberIds?.length ||
      !room.agentIds.includes(actor) || room.memberIds.length !== 1 || room.memberIds[0] !== rooms.accountId ||
      room.members.some(member => member.accountId !== rooms.accountId || member.asAgentId) ||
      !room.agentIds.every(id => rooms.state.agents.some(a => a.id === id && a.ownerId === rooms.accountId)) ||
      !rooms.state.agents.some(a => a.id === actor && a.ownerId === rooms.accountId && !a.manager)) return
  const message = rooms.deliveredMessage(room, sourceId)
  if (message.mode !== 'message' || message.senderId !== rooms.accountId || message.agentId ||
      message.revision !== room.revision || message.attachmentIds?.length) return
  if (byManager ? message.data !== undefined : !message.data || Object.keys(message.data).length !== 1 ||
      (message.data as { assignment?: string }).assignment !== actor) return
  return { room, message }
}

export function isTaskReply(rooms: Rooms, answer: PlainMessage, sourceId: string, actor: string, byManager=false) {
  if (!answer.replyTo || answer.senderId !== rooms.accountId || answer.status !== 'sent' ||
      answer.mode !== 'message' || answer.agentId || answer.attachmentIds?.length || answer.data ||
      !answer.text.trim() || answer.text.length > 8000) return false
  const original = assignment(rooms, answer.conversationId, sourceId, actor, byManager)
  if (!original || answer.revision !== original.room.revision) return false
  const question = rooms.deliveredMessage(original.room, answer.replyTo)
  return question.mode === 'message' && question.senderId === rooms.accountId && question.agentId === actor &&
    question.revision === original.room.revision && !question.data && !question.attachmentIds?.length &&
    question.seq > original.message.seq && question.seq < answer.seq
}

export async function postTaskTurn(rooms: Rooms, turn: TaskTurn, generated: (id: string) => void, byManager=false) {
  const { conversationId: group, sourceMessageId, agentId, replyMessageId, text } = turn
  const original = assignment(rooms, group, sourceMessageId, agentId, byManager)
  if (!original || !text.trim() || text.length > (turn.kind === 'answer' ? 4000 : 600) ||
      sanitizeText(text, { source: 'model' }).status !== 'complete') return
  const { room } = original
  // Keep documents in task details. Ordinary Q&A can be posted only to
  // the verified audience that asked, unless the sender requested privacy.
  const chain = turn.replyChain ?? (replyMessageId ? [replyMessageId] : [])
  if (chain.at(-1) !== replyMessageId) return
  const prompts = [original.message.text]
  for (const id of chain) {
    const reply = rooms.deliveredMessage(room, id)
    if (!isTaskReply(rooms, reply, sourceMessageId, agentId, byManager)) return
    prompts.push(reply.text)
  }
  const request = prompts.join('\n')
  if (/(?:不(?:要|用|许|需)?|别|禁止|勿).{0,12}(?:群里|群内|发群|回群|发到群|公开|在群|回复到群)|(?:只|仅).{0,6}(?:私下|私信|私聊|给我看|任务详情)/u.test(request)) return
  const wantsReply = /(?:在|直接|请).{0,10}(?:本群|群里|群内).{0,8}(?:回复|回答|发出|贴出)/u.test(request)
  if (turn.kind === 'answer' && !wantsReply) {
    if (/分析报告|调研报告|研究报告|撰写|写一份|创建文档|生成文件/u.test(request)) return
    if (!replyMessageId && !/[?？]|请问|天气|预报|气温|下雨|温度|降雨|weather|怎么样|如何|多少|哪[个里些]|为什么|能否|可不可以/iu.test(request)) return
  }
  const clientId = digest(JSON.stringify(['task-turn', group, turn.taskId, turn.runId, turn.kind]))
  const replyTo = replyMessageId ?? sourceMessageId
  const matches = (m: PlainMessage) => m.senderId === rooms.accountId && m.conversationId === group &&
    m.agentId === agentId && m.clientId === clientId && m.text === text && m.replyTo === replyTo &&
    m.mode === 'message' && m.data === undefined && !m.attachmentIds?.length &&
    (m.revision === room.revision || m.status !== 'sent' && m.revision === 0)
  const previous = rooms.client.localPost(clientId)
  if (previous && !matches(previous)) return
  turn.signal?.throwIfAborted()
  generated(clientId)
  // A second send() would merely return the queued draft. sendQueued()
  // checks the original audience and reconciles an unknown receipt first.
  if (!previous) rooms.client.enqueue(room, text, { clientId, agentId, replyTo, expectedRevision: room.revision })
  const post = await rooms.client.sendQueued(clientId, turn.signal)
  if (post.status !== 'sent' || !matches(post)) throw new Error('群内任务答复未确认')
  return { id: post.id }
}
