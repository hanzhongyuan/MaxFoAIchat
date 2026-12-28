import type { Agent, AppState, Conversation, Kind, ProjectView, TaskView } from '../src/shared/api.ts'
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

export function needsSupplement(task:TaskView) {
  return task.status==='failed' && task.canSupplement===true && !!task.pauseId
}

export function taskStatusLabel(task:TaskView) {
  return needsSupplement(task) ? '受阻待补充' : taskLabels[task.status]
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
    (needsSupplement(task) || (task.status==='submitted' || task.status==='awaitingReply') && !!task.version && !!task.text) &&
    !task.modelSelectionRequired && !task.promptSelectionRequired && !task.blockers?.length && !task.impact?.reaccept &&
    !['原交付待核对','已关联修订任务','外部协作候选，请核实授权后验收','项目记忆已变化，请核对并修订','前置成果已修订，请重新核对相关工作'].includes(task.reason ?? '') &&
    task.assigneeId!==chat.managerId && chat.agentIds.includes(task.assigneeId) &&
    state.agents.some(a=>a.id===task.assigneeId && a.ownerId===session.accountId && !a.manager)
}

export function nameFor(state: AppState, id: string): string {
  if (id === state.session?.accountId) return state.session.username
  const agent = state.agents.find(a => a.id === id)
  if (agent) return agent.ownerId === state.session?.accountId ? agent.name : agent.name + '@' + agent.ownerName
  return state.friends.find(f => f.accountId === id)?.username ?? '群成员'
}

// Compare all visible cards before filtering or sorting. Display tags never become IDs or @ commands.
export function memberLabel(state: AppState, id: string) {
  const agent = state.agents.find(a => a.id === id)
  if (!agent) return { name: nameFor(state,id), owner:'', tag:'' }
  const owner = agent.ownerId === state.session?.accountId ? '' : '@' + agent.ownerName
  const peers = agent.manager ? [] : state.agents.filter(a =>
    !a.manager && a.id !== id && a.ownerId === agent.ownerId && a.name === agent.name)
  const suffix = id.slice(-8)
  const tag = peers.length ? '（' + (peers.some(a => a.id.endsWith(suffix)) ? id : suffix) + '）' : ''
  return { name:agent.name, owner, tag }
}

export function memberName(state: AppState, id: string) {
  const { name, owner, tag } = memberLabel(state,id)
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

export function titleFor(state: AppState, c: Conversation) {
  if (c.kind === 'ai' && c.agentIds[0] && state.agents.some(a => a.id === c.agentIds[0])) {
    return memberName(state, c.agentIds[0])
  }
  if (c.kind === 'agent' && c.agentIds.length === 2) {
    return c.agentIds.map(id => memberName(state, id)).join(' ⇄ ')
  }
  if (c.kind === 'direct') {
    const friend = state.friends.find(f => c.memberIds.includes(f.accountId))
    if (friend) return friend.username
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
