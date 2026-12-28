import type { AppState, Conversation, Kind, TaskView } from '../src/shared/api.ts'
import type { Page } from './host.ts'

export type CreateType = Kind | 'friend' | 'newAgent' | 'link'
export const kindNames: Record<Kind, string> = {
  direct: '真人私聊', ai: '智能体', agent: 'AI 互聊', group: '真人群聊', project: 'AI 项目群', task: '任务小群'
}
export const taskLabels: Record<TaskView['status'], string> = {
  waiting: '等待中', assigned: '已派发', running: '进行中', paused: '已暂停',
  submitted: '待验收', accepted: '已验收', cancelled: '已取消', delivered: '已交付', failed: '需处理'
}

export function pageFor(kind: Kind): Page {
  return kind === 'project' || kind === 'group' || kind === 'task' ? 'groups' : kind
}

export function isProject(c: Conversation) { return c.kind === 'project' || c.kind === 'task' }

export function nameFor(state: AppState, id: string): string {
  if (id === state.session?.accountId) return state.session.username
  const agent = state.agents.find(a => a.id === id)
  if (agent) return agent.ownerId === state.session?.accountId ? agent.name : agent.name + '@' + agent.ownerName
  return state.friends.find(f => f.accountId === id)?.username ?? '群成员'
}

export function titleFor(state: AppState, c: Conversation) {
  if (c.kind === 'ai' && c.agentIds[0] && state.agents.some(a => a.id === c.agentIds[0])) {
    return nameFor(state, c.agentIds[0])
  }
  if (c.kind === 'agent' && c.agentIds.length === 2) {
    return c.agentIds.map(id => nameFor(state, id)).join(' ⇄ ')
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
