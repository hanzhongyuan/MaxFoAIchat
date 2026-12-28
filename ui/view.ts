import type { Agent, AppState, Conversation, Input, Kind, ManagerReviewView, Person, ProjectView, TaskView } from '../src/shared/api.ts'
import type { Page } from './host.ts'

export type CreateType = Kind | 'friend' | 'newAgent' | 'link'
export const kindNames: Record<Kind, string> = {
  direct: '真人私聊', ai: '智能体', agent: 'AI 互聊', group: '真人群聊', project: 'AI 项目群', task: '任务小群'
}
export const taskLabels: Record<TaskView['status'], string> = {
  waiting: '等待中', assigned: '已派发', running: '进行中', paused: '已暂停',
  awaitingReply: '等你补充', submitted: '待验收', accepted: '已验收', cancelled: '已取消', delivered: '已交付', failed: '需处理'
}

export function pageFor(kind: Kind): Page {
  return kind === 'project' || kind === 'group' || kind === 'task' ? 'groups' : kind
}

export function isProject(c: Conversation) { return c.kind === 'project' || c.kind === 'task' }

export function canViewDeliveries(state:AppState, chat:Conversation) {
  const user=state.session
  return !!user && !user.locked && isProject(chat) && state.activeId===chat.id &&
    chat.ownerId===user.accountId && !chat.asAgentId && !chat.viewerMembershipStale &&
    Array.isArray(chat.memberIds) && chat.memberIds.includes(user.accountId)
}

export function needsSupplement(task:TaskView) {
  return task.status==='failed' && task.canSupplement===true && !!task.pauseId
}

const managerLabels: Record<ManagerReviewView['state'], string> = {
  pending:'等待 AI 管理员验收', reviewing:'AI 管理员验收中', revising:'已退回补做',
  awaitingReply:'等你补充', blocked:'验收受阻', delivered:'已交付'
}

// Rework and questions refer to the previous submission. A receipt or retry
// for an old candidate must never be applied to the next one.
export function taskReview(task:TaskView) {
  const review=task.managerReview
  if (!review) return
  if (review.state==='revising') return ['assigned','waiting','running'].includes(task.status) ? review : undefined
  if (review.state==='awaitingReply') return task.status==='awaitingReply' ? review : undefined
  if (!task.version || review.version!==task.version) return
  if (review.state==='delivered') return task.status==='delivered' ||
    task.status==='accepted' && task.reason==='原交付待核对' ? review : undefined
  if (task.status==='submitted' || task.status==='accepted') return review
}

export function taskStatusLabel(task:TaskView, project?:ProjectView) {
  if (project?.managerReview && task.reason==='原交付待核对') return '文件待核对'
  const review=taskReview(task)
  if (review) return managerLabels[review.state]
  if (project?.managerReview && task.status==='submitted') return managerLabels.pending
  return needsSupplement(task) ? '受阻待补充' : taskLabels[task.status]
}

export function taskReason(task:TaskView, project:ProjectView) {
  if (!project.managerReview) return task.reason
  if (task.reason==='外部协作候选，请核实授权后验收') return
  if (task.reason==='自动交付未完成，请核对后手动交付') return '工作区自动保存未完成，可另存到工作区。'
  if (task.reason==='原交付待核对') return '请核对工作区文件的写入结果。'
  if (task.reason!==taskReview(task)?.reason) return task.reason
}

export function managerWorking(task:TaskView) {
  const review=taskReview(task)
  return review ? ['pending','reviewing','revising'].includes(review.state) : task.status==='submitted'
}

/** Both reply entry points require the current owner's local execution authority. */
export function canReplyToTask(state:AppState, chat:Conversation, project:ProjectView, task:TaskView) {
  const { session } = state
  const { control } = project
  return !!session && !session.locked && isProject(chat) && chat.ownerId===session.accountId &&
    !chat.asAgentId && !chat.viewerMembershipStale && !!chat.memberIds?.includes(session.accountId) &&
    project.conversationId===chat.id && project.status==='active' && !project.progressPending &&
    !!control?.canRun && !control.paused && !control.pending && !control.transfer &&
    (!control.holderId || control.holderId===session.deviceId) &&
    (needsSupplement(task) || (task.status==='submitted' && !project.managerReview || task.status==='awaitingReply') && !!task.version && !!task.text) &&
    !task.modelSelectionRequired && !task.promptSelectionRequired && !task.blockers?.length && !task.impact?.reaccept &&
    !['原交付待核对','已关联修订任务','外部协作候选，请核实授权后验收','项目记忆已变化，请核对并修订','前置成果已修订，请重新核对相关工作'].includes(task.reason ?? '') &&
    task.assigneeId!==chat.managerId && chat.agentIds.includes(task.assigneeId) &&
    state.agents.some(a=>a.id===task.assigneeId && a.ownerId===session.accountId && !a.manager)
}

/** Build inside the consuming computed property so a replacement snapshot or a
 * reactive edit refreshes the whole directory. Plain callers need no cache. */
export function indexMembers(state: AppState) {
  const agents = new Map<string, Agent>()
  const friends = new Map<string, { person: Person, order: number }>()
  const rooms = new Map<string, Conversation>()
  const names = new Map<string, Set<string>>()
  const tags = new Map<string, string>()
  for (const room of state.conversations ?? []) rooms.set(room.id, room)
  for (const person of state.friends ?? []) {
    if (!friends.has(person.accountId)) friends.set(person.accountId, { person, order: friends.size })
  }
  for (const agent of state.agents ?? []) {
    if (!agents.has(agent.id)) agents.set(agent.id, agent)
    if (agent.manager) continue
    const key = JSON.stringify([agent.ownerId, agent.name])
    let group = names.get(key)
    if (!group) names.set(key, group = new Set())
    group.add(agent.id)
  }
  for (const ids of names.values()) {
    if (ids.size < 2) continue
    const counts = new Map<string, number>()
    // Short IDs also collide with the tail of a longer ID.
    const widths = new Set(Array.from(ids, id => Math.min(8, id.length)))
    for (const id of ids) for (const width of widths) {
      if (width > id.length) continue
      const tail = id.slice(-width)
      counts.set(tail, (counts.get(tail) ?? 0) + 1)
    }
    for (const id of ids) {
      const suffix = id.slice(-8)
      tags.set(id, '（' + (counts.get(suffix)! > 1 ? id : suffix) + '）')
    }
  }
  return { agents, friends, rooms, tags }
}
export type MemberIndex = ReturnType<typeof indexMembers>

export function nameFor(state: AppState, id: string, index?: MemberIndex): string {
  if (id === state.session?.accountId) return state.session.username
  const agent = index ? index.agents.get(id) : state.agents.find(a => a.id === id)
  if (agent) return agent.ownerId === state.session?.accountId ? agent.name : agent.name + '@' + agent.ownerName
  if (index) return index.friends.get(id)?.person.username ?? '群成员'
  return state.friends.find(f => f.accountId === id)?.username ?? '群成员'
}

// Compare all visible cards before filtering or sorting. Display tags never become IDs or @ commands.
export function memberLabel(state: AppState, id: string, index?: MemberIndex) {
  const agent = index ? index.agents.get(id) : state.agents.find(a => a.id === id)
  if (!agent) return { name: nameFor(state,id,index), owner:'', tag:'' }
  const owner = agent.ownerId === state.session?.accountId ? '' : '@' + agent.ownerName
  if (index) return { name:agent.name, owner, tag:agent.manager ? '' : index.tags.get(id) ?? '' }
  const peers = agent.manager ? [] : state.agents.filter(a =>
    !a.manager && a.id !== id && a.ownerId === agent.ownerId && a.name === agent.name)
  const suffix = id.slice(-8)
  const tag = peers.length ? '（' + (peers.some(a => a.id.endsWith(suffix)) ? id : suffix) + '）' : ''
  return { name:agent.name, owner, tag }
}

export function memberName(state: AppState, id: string, index?: MemberIndex) {
  const { name, owner, tag } = memberLabel(state,id,index)
  return name + owner + tag
}

export function privateChatStatus(state: AppState, agent: Agent) {
  if (agent.ownerId === state.session?.accountId) return ''
  if (!state.online || typeof agent.canChat !== 'boolean') return '私聊待确认'
  return agent.canChat ? '可私聊' : '私聊未授权'
}

// Older clouds still decide at chat creation. An absent flag never renders as permission.
export function canRequestPrivateChat(state: AppState, agent: Agent) {
  return !agent.manager && (agent.ownerId === state.session?.accountId ||
    (agent.shared && state.online && (agent.canChat === true || agent.canChat === undefined)))
}

function uniqueMatch<T>(rows: readonly T[], matches: (row:T) => boolean): T | undefined {
  if (!Array.isArray(rows)) return
  let result: T | undefined
  for (const row of rows) if (matches(row)) {
    if (result !== undefined) return
    result = row
  }
  return result
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id === id.trim()
}

// Expected IDs have already been checked for duplicates. The wire order may differ.
function sameIds(actual: string[], expected: string[]) {
  return Array.isArray(actual) && actual.length === expected.length && expected.every(id => actual.includes(id))
}

/** Only reuse an unambiguous, currently authorized conversation. On any doubt
 * leave the request intact for the host's normal creation and permission checks. */
export function existingPrivateChat(state: AppState, input: Input): Conversation | undefined {
  const me = state.session?.accountId
  if (!validId(me) || state.session?.locked || state.initializing) return
  const { kind, memberIds = [], agentIds = [] } = input
  if (Object.keys(input).some(k => !['kind','memberIds','agentIds','requestId'].includes(k)) ||
      !Array.isArray(memberIds) || !Array.isArray(agentIds)) return
  const audience = [me]
  let represented: string | undefined
  if (kind === 'direct') {
    if (memberIds.length !== 1 || !validId(memberIds[0]) || memberIds[0] === me || agentIds.length) return
    audience.push(memberIds[0])
  } else if (kind === 'ai' || kind === 'agent') {
    if (memberIds.length || agentIds.length !== (kind === 'ai' ? 1 : 2) || new Set(agentIds).size !== agentIds.length) return
    let own = false
    for (const id of agentIds) {
      if (!validId(id)) return
      const card = uniqueMatch(state.agents, a => a.id === id)
      if (!card || card.manager || !validId(card.ownerId)) return
      if (card.ownerId === me) own = true
      else {
        if (card.shared !== true || (kind === 'ai' && card.canChat !== true)) return
        audience.push(card.ownerId)
        // In a shared AI chat only the card owner's seat represents the bot.
        if (kind === 'ai') represented = card.ownerId
      }
    }
    if (kind === 'agent') {
      if (!own) return
      const link = uniqueMatch(state.links, l => sameIds([l.fromAgentId, l.toAgentId], agentIds))
      if (!link || !validId(link.id) || link.status !== 'accepted') return
    }
  } else return
  if (audience.length > 1 && (state.online !== true || !uniqueMatch(state.friends, f => f.accountId === audience[1]))) return
  if (state.identityNotices?.some(n => audience.includes(n.accountId))) return
  const chat = uniqueMatch(state.conversations, c => c.kind === kind &&
    sameIds(c.agentIds, agentIds) && sameIds(c.memberIds, audience))
  if (!chat || !validId(chat.id) || chat.viewerMembershipStale || chat.asAgentId !== undefined ||
      chat.parentId || chat.managerId || chat.creatorAgentId || !audience.includes(chat.ownerId) ||
      (kind === 'ai' && chat.ownerId !== me)) return
  if (chat.members !== undefined && (!Array.isArray(chat.members) ||
      !sameIds(chat.members.map(m => m.accountId), audience) ||
      chat.members.some(m => m.asAgentId !== (m.accountId === represented ? agentIds[0] : undefined)))) return
  return uniqueMatch(state.conversations, c => c.id === chat.id)
}

export function titleFor(state: AppState, c: Conversation, index?: MemberIndex) {
  if (c.kind === 'ai' && c.agentIds[0] && (index ? index.agents.has(c.agentIds[0]) : state.agents.some(a => a.id === c.agentIds[0]))) {
    return memberName(state, c.agentIds[0], index)
  }
  if (c.kind === 'agent' && c.agentIds.length === 2) {
    return c.agentIds.map(id => memberName(state, id, index)).join(' ⇄ ')
  }
  if (c.kind === 'direct') {
    if (index) {
      let first
      for (const id of c.memberIds) {
        const candidate = index.friends.get(id)
        if (candidate && (!first || candidate.order < first.order)) first = candidate
      }
      if (first) return first.person.username
    } else {
      const friend = state.friends.find(f => c.memberIds.includes(f.accountId))
      if (friend) return friend.username
    }
  }
  return c.title || kindNames[c.kind]
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour:'2-digit',minute:'2-digit',hourCycle:'h23' })
export function timeOfDay(at: number) { return clock.format(at) }

export function dateLabel(at: number, compact = false) {
  if (!at) return ''
  const d = new Date(at)
  const today = new Date()
  if (d.toDateString() === today.toDateString()) return compact ? timeOfDay(at) : '今天'
  today.setDate(today.getDate() - 1)
  if (d.toDateString() === today.toDateString()) return '昨天'
  return d.toLocaleDateString('zh-CN', {
    month: 'numeric', day: 'numeric', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined
  })
}

export function fileSize(size: number) {
  if (size < 1024) return size + ' B'
  if (size < 1024 ** 2) return Math.ceil(size / 1024) + ' KB'
  return (size / 1024 ** 2).toFixed(1) + ' MB'
}

export function attachmentLabels(messages: readonly Pick<import('../src/shared/api.ts').Message, 'id'|'conversationId'|'seq'|'status'|'attachment'>[]): Map<string,string> {
  const groups = new Map<string, Set<string>>()
  const entries: { id: string, seq: number, ids: Set<string> }[] = []
  for (const { id, conversationId, seq, status, attachment } of messages) {
    if (!attachment || !Number.isSafeInteger(seq) || seq <= 0 || (status !== undefined && status !== 'sent')) continue
    const key = JSON.stringify([conversationId, attachment.name.normalize('NFC').toLowerCase()])
    let ids = groups.get(key)
    if (!ids) {
      ids = new Set<string>()
      groups.set(key, ids)
    }
    if (ids.has(id)) continue
    ids.add(id)
    entries.push({ id, seq, ids })
  }
  const labels = new Map<string, string>()
  for (const { id, seq, ids } of entries) {
    if (ids.size >= 2) labels.set(id, '消息 #' + seq)
  }
  return labels
}

export function countText(n: number) { return n > 99 ? '99+' : String(n) }

export function downloadAttachment(name: string, base64: string) {
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.download = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || '附件'
  link.href = url
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 30000)
}

export function listenNarrow(max: number) {
  return window.matchMedia('(max-width: ' + max + 'px)')
}
