import type { Dispute, ProjectGroup, ProjectService, ProjectTask } from '../projects/index.ts'
import type { Access } from '../../harness/tasks/index.ts'
import type { Input } from '../../shared/api.ts'
import { check, text, type ProjectMessageSource } from './contracts.ts'

/** The scheduler can only mirror an acceptance already made in this project
 * transaction. Its requestChanges operation shares the 'accept' permission. */
export function managerAcceptance(group: ProjectGroup, request: Access): boolean {
  const { action, actorId, task, detail, scopeId, subjectId } = request
  if (action !== 'accept' || group.status !== 'active' || scopeId !== group.groupId ||
    actorId !== group.adminId || actorId === group.ownerId || !task?.acceptance || task.retired ||
    task.scopeId !== scopeId || task.id !== subjectId || task.sourceId !== group.ownerId ||
    !detail || typeof detail !== 'object' || !('evidence' in detail) || !('version' in detail) ||
    Object.keys(detail).length !== 2) return false
  const current = group.tasks.find(t => t.id === task.id)
  const accepted = current?.accepted
  return current?.status === 'accepted' && !current.blockers.length &&
    accepted?.reviewerId === actorId && accepted.version === detail.version && accepted.evidence === detail.evidence &&
    current.submission?.version === accepted.version && task.candidate?.ref === current.submission.result &&
    task.candidate.version === accepted.version && task.assignee === (current.partner ? group.ownerId : current.assigneeId) &&
    task.assignmentRev === current.previousAssignees.length + 1
}

function version(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, '请核对目标版本')
  return value
}

function ids(value: unknown, label: string) {
  check(Array.isArray(value), '请核对' + label)
  const result = value.map(id => text(id, label))
  check(new Set(result).size === result.length, label + '不能重复')
  return result
}

function verified(input: Input, message: ProjectMessageSource | undefined, humans: string[]) {
  check(message && humans.includes(message.authorId) &&
    (input.messageId === undefined || message.id === input.messageId), '请核对本群真人原消息及成员资格')
  text(message.id, '原消息编号')
  text(message.text, '原消息', 16000)
  return message
}

export function propose(projects: ProjectService, group: ProjectGroup, humans: string[],
  requestId: string, input: Input, message?: ProjectMessageSource) {
  check(input.authorId === undefined && input.actorId === undefined, '不能代替其他成员提交目标')
  const source = message || input.messageId !== undefined ? verified(input, message, humans) : undefined
  check(!source || input.goal === undefined, '引用成员发言不能改写原文')
  return projects.proposeGoal(group.groupId, source?.authorId ?? group.ownerId, {
    id: source?.id ?? requestId, goal: source?.text ?? text(input.goal, '目标', 16000),
    baseVersion: version(input.baseVersion),
    affected: input.affected === undefined ? undefined : ids(input.affected, '受影响任务'),
  })
}

export function goalDecision(group: ProjectGroup, input: Input) {
  const keep = input.keep === undefined ? undefined : ids(input.keep, '保留任务')
  const tasks = new Set(group.tasks.map(t => t.id))
  check(!keep || keep.every(id => tasks.has(id)), '保留的任务不在当前群')
  return { ids: ids(input.ids, '待裁定目标'), goal: text(input.goal, '目标', 16000),
    expectedVersion: version(input.expectedVersion), keep }
}

export function reviewEvidence(group: ProjectGroup, dispute: Dispute, humans: string[],
  input: Input, message?: ProjectMessageSource) {
  const source = verified(input, message, humans)
  check(input.evidence === undefined && input.reviewerId === undefined && input.authorId === undefined,
    '复核必须使用复核人的原始发言')
  check(typeof input.resolved === 'boolean', '请确认复核是否已解决分歧')
  const opened = group.events.find(event => event.kind === 'dispute' && event.ref === dispute.id)
  check(opened && (source.createdAt === undefined || source.createdAt >= opened.at), '请选取争议提出后的复核发言')
  return { source, resolved: input.resolved }
}

/** Continue from the latest draft using all revision rulings from the most recent prior submission that has any. */
export function revisionInstructions(group: ProjectGroup, task: ProjectTask) {
  const previous = task.priorSubmissions.at(-1)
  if (!previous) return
  const eligible = group.disputes.filter(d => d.taskId === task.id && d.status === 'resolved' && d.needsRevision)
  const versions = new Set(eligible.map(d => d.version))
  let rulings: typeof eligible = []
  for (let i = task.priorSubmissions.length - 1; i >= 0; i--) {
    const submission = task.priorSubmissions[i]
    if (!submission || !versions.has(submission.version)) continue
    rulings = eligible.filter(d => d.version === submission.version)
    break
  }
  if (!rulings.length) return
  return { previous, decision: rulings.map(d => d.decision).join('\n\n'), instructions: rulings.map(d => [
    '争议事项\n' + d.issue, d.review && '独立复核依据\n' + d.review, '群主裁定与修订要求\n' + d.decision,
  ].filter(Boolean).join('\n')).join('\n\n') }
}
