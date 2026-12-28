import { randomUUID } from 'node:crypto'
import { affectedTasks, checkDependencies, dispatcher, fingerprint, getTask, owner, required, requireThat } from './rules.ts'
import type { PlanInput, ProjectGroup, ProjectOptions, ProjectPlan, ProjectTask, Submission } from './types.ts'
import { claimPeriod } from './schedules.ts'

export interface Change {
  group: ProjectGroup
  root: ProjectGroup
  options: ProjectOptions
  now: number
  emit: (kind: string, actor: string, text: string, taskId?: string, ref?: string) => void
}

export function publish(change: Change, actor: string, input: PlanInput): ProjectPlan {
  const { group, now, emit } = change
  dispatcher(group, actor)
  const id = required(input.id ?? randomUUID())
  const existing = group.plans.find(p => p.id === id)
  if (existing) {
    requireThat(fingerprint(input.steps) === fingerprint(existing.steps)
      && (!input.title || input.title === existing.title)
      && (!input.goalVersion || input.goalVersion === existing.goalVersion), '计划编号与内容冲突')
    return existing
  }
  requireThat(input.goalVersion === undefined || input.goalVersion === group.goalVersion, '需核对目标版本')
  requireThat(Array.isArray(input.steps) && input.steps.length > 0, '计划缺少工作')
  // A pending plan may be rejected as a unit without stranding another plan.
  const unavailable = new Set(group.tasks.filter(t =>
    t.status === 'cancelled' || t.blockers.includes('计划待审批')).map(t => t.id))
  requireThat(!input.steps.some(step => step.dependsOn?.some(dep => unavailable.has(dep))),
    '不能引用其他计划中待审批或已撤销的前置工作')
  claimPeriod(change, actor, input)
  const plan: ProjectPlan = {
    id, title: required(input.title ?? group.goal, '计划'), publishedAt: now, authorId: actor,
    goalVersion: group.goalVersion, status: group.reviewPlans ? 'review' : 'published',
    taskIds: [], steps: structuredClone(input.steps),
  }
  const steps = input.steps.map(step => {
    const taskId = required(step.id ?? randomUUID())
    if (step.origin) {
      required(step.origin.messageId)
      required(step.origin.partId)
      const original = group.tasks.find(t => t.origin?.messageId === step.origin?.messageId
        && t.origin?.partId === step.origin?.partId)
      requireThat(!original, '该要求已有工作引用，请沿用原任务 ' + original?.id)
    }
    requireThat(step.assigneeId !== group.adminId, '管理岗位不承接业务')
    if (step.dueAt !== undefined) requireThat(Number.isFinite(step.dueAt), '交付时间无效')
    const task: ProjectTask = {
      id: taskId, planId: id, title: required(step.title, '任务'), assigneeId: step.assigneeId ?? '',
      dispatcherId: actor, dependsOn: [...new Set((step.dependsOn ?? []).map(dep => required(dep)))],
      criteria: required(step.criteria ?? group.goal, '验收条件'), formal: step.formal === true,
      materials: [...new Set((step.materials ?? []).map(ref => required(ref)))],
      status: 'waiting', blockers: [], attempt: 1, lastActivity: now, previousAssignees: [], priorSubmissions: [],
    }
    if (step.dueAt !== undefined) task.dueAt = step.dueAt
    if (step.origin) task.origin = { ...step.origin }
    group.tasks.push(task)
    plan.taskIds.push(taskId)
    const recipient = group.members.find(m => m.id === task.assigneeId)?.name ?? '待推荐'
    return task.title + '（1 人，' + recipient + '）'
  })
  checkDependencies(group.tasks)
  group.plans.push(plan)
  emit('plan', actor, plan.title + ' · ' + steps.join('、')
    + (plan.status === 'review' ? '，等待审批' : ''), undefined, id)
  return plan
}

export function updateTask(task: ProjectTask, now: number) {
  task.lastActivity = now
  delete task.nudgedAt
}

function rememberSubmission(change: Change, task: ProjectTask) {
  if (task.partner) {
    endInvitation(change, task.partner.grantId)
    task.partnerHistory ??= []
    task.partnerHistory.push(task.partner)
    delete task.partner
  }
  if (task.submission) task.priorSubmissions.push(task.submission)
  delete task.submission
  delete task.accepted
}

export function revise(change: Change, actor: string, taskId: string, reason: string) {
  const task = getTask(change.group, taskId)
  dispatcher(change.group, actor)
  requireThat(task.submission && !task.deliveryReceipt && task.status === 'submitted', '仅可退回待验收成果')
  requireThat(!change.group.disputes.some(d => d.taskId === taskId && d.status !== 'resolved'), '尚有专业分歧')
  rememberSubmission(change, task)
  task.status = 'waiting'
  task.attempt++
  updateTask(task, change.now)
  change.emit('revision', actor, required(reason, '修订要求'), taskId)
  // A downstream candidate derived from a withdrawn version cannot automatically
  // become valid when the new version is accepted. Keep prior evidence and recheck.
  for (const id of affectedTasks(change.group, [taskId])) {
    if (id === taskId) continue
    const dependent = getTask(change.group, id)
    if (dependent.status === 'cancelled') continue
    if (dependent.deliveryReceipt) {
      change.emit('correction-required', actor, '已交付版本使用了旧资料，需另建修订。', id)
      continue
    }
    if (['submitted', 'accepted', 'running'].includes(dependent.status)) {
      rememberSubmission(change, dependent)
      dependent.status = 'waiting'
      dependent.attempt++
      updateTask(dependent, change.now)
      change.emit('input-withdrawn', actor, '上游版本已撤回，需重新核对。', id, taskId)
    }
  }
  return task
}

export function validateSubmission(task: ProjectTask, submission: Submission) {
  required(submission.version, '成果版本')
  required(submission.evidence, '依据')
  required(submission.result, '候选结果')
  requireThat(!task.priorSubmissions.some(s => s.version === submission.version), '修订须使用新版本')
}

export function retire(change: Change, task: ProjectTask) {
  task.status = 'cancelled'
  task.attempt++
  for (const proposal of change.group.invitations.filter(i => i.taskId === task.id && i.status !== 'rejected')) {
    endInvitation(change, proposal.id)
  }
  change.emit('retired', change.group.adminId, '已撤下当前安排，保留原记录', task.id)
}

export function retireLocal(change: Change, taskId: string, actor: string, expected: { version: string } | { attempt: number }) {
  const { group } = change
  owner(group, actor)
  const task = getTask(group, taskId)
  if ('version' in expected) {
    requireThat(task.status === 'submitted' && !task.accepted && !task.deliveryReceipt, '仅可撤下待验收候选')
    requireThat(task.submission?.version === required(expected.version, '成果版本'), '候选版本不符')
  } else {
    requireThat(task.status === 'paused' && task.pause && !task.submission && !task.accepted && !task.deliveryReceipt,
      '仅可撤下已暂停且未提交的工作')
    requireThat(task.attempt === expected.attempt, '暂停代次不符')
  }
  const local = group.members.some(m => m.id === task.assigneeId &&
    (m.id === group.ownerId || (m.kind === 'agent' && m.ownerId === group.ownerId)))
  requireThat(!task.partner && !task.partnerHistory?.length && local, '仅可撤下本机工作')
  const disputed = group.disputes.filter(d => d.status !== 'resolved').map(d => d.taskId)
  requireThat(!affectedTasks(group, disputed).has(taskId), '尚有专业分歧')
  retire(change, task)
  return task
}

export function endInvitation(change: Change, id: string) {
  const { group } = change
  const invitation = group.invitations.find(i => i.id === id)
  if (!invitation || invitation.status === 'ended') return
  const joined = invitation.status === 'joined'
  invitation.status = 'ended'
  if (!joined) return
  if (!group.invitations.some(i => i.candidate.id === invitation.candidate.id && i.status === 'joined')) {
    group.members = group.members.filter(m => m.id !== invitation.candidate.id)
  }
  change.emit('collaboration-ended', group.adminId, '本次协作已结束', invitation.taskId, invitation.id)
}

export function checkApproval(group: ProjectGroup, actor: string, task: ProjectTask, options: ProjectOptions) {
  if (actor === group.ownerId || actor === group.adminId) return
  requireThat(actor !== task.assigneeId && group.members.some(m => m.id === actor)
    && options.canReview?.(group, actor, task) === true, '无验收权限')
}
