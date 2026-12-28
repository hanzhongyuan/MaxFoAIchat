import type { AppState, Conversation, Input, Message } from '../../src/shared/api.ts'
import type { FileTextCopy, FileTextOptions, FileTextResult, FileTextReview, FileTextSelection } from '../../src/shared/file-text.ts'
import { directoryError } from '../directory-grant/index.ts'

export type Action = 'options' | 'request' | 'select' | 'grant' | 'delegate' | 'revoke' | 'submit' |
  'preview' | 'accept' | 'commit' | 'reconcile' | 'restore' | 'share' | 'read'
export type Run = (action: Action, input: Input, display?: (result: unknown) => void) => Promise<void>

export function fileScope(state: AppState, me: string, chat: Conversation) {
  const { session, devices, activeId, online } = state
  const project = state.projects.find(p => p.conversationId === chat.id)
  if (!online || !session || session.locked || session.accountId !== me ||
    !Array.isArray(devices) || !devices.some(d => d.current && d.id === session.deviceId && d.trusted && !d.revoked) ||
    chat.kind !== 'project' || chat.parentId || activeId !== chat.id || chat.asAgentId ||
    (project?.status === 'closed' && chat.ownerId !== me) || !chat.memberIds.includes(me) ||
    !chat.members?.some(m => m.accountId === me && !m.asAgentId)) return
  const control = project?.control
  return JSON.stringify([session.accountId, session.deviceId, chat.id, chat.ownerId, chat.revision, chat.memberIds, chat.members,
    project?.status, control?.holderId, control?.paused, control?.pending, control?.transfer, control?.canRun,
    state.settings?.workspace, devices.map(d => [d.id, d.trusted, d.revoked])])
}

export function filePathError(path: string) {
  if (!path) return ''
  if (directoryError(path)) return '请填写工作区内文件的相对路径，例如 周报/进展.md。'
  return /\.(md|txt)$/i.test(path) ? '' : '请选择已有的 .md 或 .txt 文件。'
}

export function eligibleReplies(history: Message[], chat: Conversation, me: string) {
  const plain = history.filter(m => m.conversationId === chat.id && m.seq > 0 && m.status === 'sent' &&
    !m.agentId && !m.manager && !m.assigneeId && !m.forwarded && !m.attachment && m.text.trim())
  const prompts = new Map(plain.filter(m => m.senderId === chat.ownerId).map(m => [m.id, m]))
  return plain.filter(m => m.mine && m.senderId === me && m.replyTo && (prompts.get(m.replyTo)?.seq ?? Infinity) < m.seq).reverse()
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

export function asOptions(result: unknown, owner: boolean, me: string, deviceId: string) {
  const data = result as FileTextOptions
  if (typeof data?.canSelect !== 'boolean' || !Array.isArray(data.grants) || !Array.isArray(data.applications) ||
    !Array.isArray(data.submissions) || !Array.isArray(data.pending) ||
    (data.closed !== undefined && (data.closed !== true || !owner)) ||
    (!owner && (data.canSelect || data.pending.length || data.submissions.length || data.applications.length)) ||
    data.grants.some(g => !validId(g?.grantId) || !validId(g.fileCode) || !validId(g.accountId) || !validId(g.deviceId) ||
      !['delegate', 'submit', 'read'].includes(g.role) || !Number.isSafeInteger(g.expiresAt) ||
      g.mine !== (g.accountId === me && g.deviceId === deviceId) || (!owner && !g.mine)) ||
    data.applications.some(a => !validId(a?.applicationId) || !validId(a.accountId) || !validId(a.deviceId) ||
      !['read', 'write'].includes(a.right) || !Number.isSafeInteger(a.expiresAt)) ||
    data.submissions.some(s => !validId(s?.replyId) || !validId(s.taskId) || !validId(s.accountId) || !validId(s.fileCode)) ||
    data.pending.some(p => !validId(p?.id) || !validId(p.version) || !validId(p.path) || filePathError(p.path))) {
    throw new Error('未能核实本机的文件权限，请刷新。')
  }
  return data
}

export function asCopy(result: unknown, version: string) {
  const copy = result as FileTextCopy
  if (!validId(version) || copy?.version !== version || typeof copy.text !== 'string') {
    throw new Error('未能核实这份只读版本，请刷新。')
  }
  return copy
}

export function deliveryStatus(result: unknown) {
  const receipt = result as FileTextResult
  if (receipt?.status === 'delivered' && validId(receipt.deliveryId)) return '已写入文件。回执 ' + receipt.deliveryId
  if (receipt?.status === 'aborted') return '本次写入已中止。'
  if (receipt?.status === 'restored') return '原件已恢复到原路径，候选未交付。'
  return '写入结果待核对。请刷新后核对原操作，避免重复写入。'
}

export type Restore = NonNullable<FileTextResult['restore']>

/** Bind the confirmation to the reviewed local attempt. Never forward unrelated response fields. */
export function restorePreview(result: unknown, pending: FileTextOptions['pending'][number]) {
  const receipt = result as FileTextResult
  if (receipt?.restore === undefined) return
  const item = receipt.restore
  if (receipt.status !== 'pending' || receipt.deliveryId || !item || item.id !== pending.id ||
    item.version !== pending.version || item.path !== pending.path || !validId(item.baseVersion) ||
    item.baseVersion === pending.version || !validId(item.operationId) || !validId(item.attemptId) || !validId(item.token)) {
    throw new Error('原件与待核对的写入记录不一致，无法恢复。')
  }
  const { id, version, path, baseVersion, operationId, attemptId, token } = item
  return { id, version, path, baseVersion, operationId, attemptId, token } satisfies Restore
}

export function asSelection(result: unknown, path: string) {
  const file = result as FileTextSelection
  if (!validId(file?.selectionId) || !validId(file.fileCode) || file.path !== path || !validId(file.version) || typeof file.text !== 'string') {
    throw new Error('所选文件或版本不一致，请重新选择。')
  }
  return file
}

export function asReview(result: unknown, file: FileTextSelection, entry: FileTextOptions['submissions'][number],
  previous?: FileTextReview, evidence?: string) {
  const row = result as FileTextReview
  if (!validId(row?.id) || !validId(row.deviceId) || !validId(row.version) || typeof row.text !== 'string' ||
    row.baseText !== file.text || row.path !== file.path || row.baseVersion !== file.version ||
    entry.fileCode !== file.fileCode || row.replyId !== entry.replyId || row.taskId !== entry.taskId || row.accountId !== entry.accountId ||
    (row.evidence !== undefined && !validId(row.evidence)) ||
    (previous && (row.id !== previous.id || row.version !== previous.version || row.text !== previous.text ||
      row.deviceId !== previous.deviceId || !evidence || row.evidence !== evidence))) {
    throw new Error('候选与所选文件、提交人或验收版本不一致，请重新核对。')
  }
  return row
}
