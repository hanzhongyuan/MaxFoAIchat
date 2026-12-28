import { createHash } from 'node:crypto'
import type {
  Candidate, Collaboration, Invitation, Member, ProjectGroup, ProjectOptions, ProjectTask,
} from './types.ts'

export function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function required(value: string, label = '编号'): string {
  requireThat(typeof value === 'string' && value.trim(), label + '不能为空')
  return value
}

export function fingerprint(value: unknown): string {
  // Key ordering in input objects must not turn a retry into a new request.
  const canonical = JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item)
  return createHash('sha256').update(canonical).digest('hex')
}

export function getTask(group: ProjectGroup, id: string): ProjectTask {
  const task = group.tasks.find(t => t.id === id)
  requireThat(task, '任务不存在')
  return task
}

export function owner(group: ProjectGroup, actor: string) {
  requireThat(group.ownerId === actor, '需真人群主确认')
}

export function dispatcher(group: ProjectGroup, actor: string) {
  requireThat(group.ownerId === actor || group.adminId === actor, '需原派工方处理')
}

export function member(group: ProjectGroup, id: string): Member {
  const found = group.members.find(m => m.id === id)
  requireThat(found, '不在本群')
  return found
}

export function insertMember(group: ProjectGroup, m: Member, fromInvitation = false) {
  required(m.id)
  required(m.name, '姓名')
  requireThat(m.kind === 'agent' || m.kind === 'human', '成员类型无效')
  requireThat(m.id !== group.adminId, '管理岗位独立')
  requireThat(!m.ownerId || m.kind === 'agent', '真人无需绑定智能体主人')
  if (m.kind === 'agent' && (m.ownerId ?? group.ownerId) !== group.ownerId) {
    requireThat(fromInvitation, '外部智能体须通过授权邀请')
  }
  const person: Member = { id: m.id, name: m.name, kind: m.kind }
  if (m.kind === 'agent') person.ownerId = required(m.ownerId ?? group.ownerId)
  const existing = group.members.find(x => x.id === person.id)
  if (existing) {
    requireThat(existing.kind === person.kind && existing.ownerId === person.ownerId, '成员身份冲突')
    existing.name = person.name
  } else {
    group.members.push(person)
  }
}

export function rankCandidates(group: ProjectGroup, people: Candidate[]): Candidate[] {
  const eligible = people.filter(p => p.fit > 0 && p.availability > 0 && p.id !== group.adminId)
  const local = eligible.filter(p => group.members.some(m => m.id === p.id))
  const score = (p: Candidate) =>
    p.fit * 5 + p.context + p.availability + p.quality - p.load
  return (local.length ? local : eligible).sort((a, b) =>
    score(b) - score(a) || a.id.localeCompare(b.id))
}

/** Kahn's algorithm avoids recursive calls on deep imported plans. */
export function checkDependencies(tasks: ProjectTask[]) {
  const counts = new Map(tasks.map(t => [t.id, t.dependsOn.length]))
  const downstream = new Map<string, ProjectTask[]>()
  requireThat(counts.size === tasks.length, '重复任务编号')
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      requireThat(counts.has(dep), '依赖任务不存在')
      const next = downstream.get(dep) ?? []
      next.push(task)
      downstream.set(dep, next)
    }
  }
  const queue = tasks.filter(t => !t.dependsOn.length)
  for (let i = 0; i < queue.length; i++) {
    for (const next of downstream.get(queue[i].id) ?? []) {
      const count = counts.get(next.id)! - 1
      counts.set(next.id, count)
      if (count === 0) queue.push(next)
    }
  }
  requireThat(queue.length === tasks.length, '计划依赖成环')
}

export function affectedTasks(group: ProjectGroup, ids: string[] | undefined): Set<string> {
  const affected = new Set(ids ?? group.tasks.map(t => t.id))
  const downstream = new Map<string, string[]>()
  for (const task of group.tasks) {
    for (const id of task.dependsOn) {
      const next = downstream.get(id) ?? []
      next.push(task.id)
      downstream.set(id, next)
    }
  }
  for (const id of affected) for (const next of downstream.get(id) ?? []) affected.add(next)
  return affected
}

export function invitationFor(group: ProjectGroup, task: ProjectTask): Invitation | undefined {
  return group.invitations.find(i => i.taskId === task.id && i.candidate.id === task.assigneeId && i.status === 'joined')
}

export function checkAccess(
  group: ProjectGroup, root: ProjectGroup, invitation: Invitation, task: ProjectTask,
  options: ProjectOptions, now: number,
): { missing: string[]; permit?: Collaboration } {
  const permit = options.authorize?.(group, invitation, task)
  const missing: string[] = []
  if (group.status !== 'active' || root.status !== 'active' || group.goalVersion !== invitation.goalVersion ||
    root.goalVersion !== invitation.projectGoalVersion ||
    [group, root].some(g => g.goals.some(c => c.status === 'conflict' || c.status === 'pending'))) {
    missing.push('目标与项目状态')
  }
  if (options.stillSuitable && options.stillSuitable(group, invitation) !== true) missing.push('候选人')
  if (permit?.expiresAt !== undefined && !(permit.expiresAt > now)) missing.push('有效期限')
  if (permit?.invite !== true) missing.push('邀请')
  if (permit?.collaborate !== true) missing.push('协作')
  const history = permit?.history
  if (history !== 'all' && (!Array.isArray(history) || !group.memoryRevisions.every(id => history.includes(id)))) {
    missing.push('群记忆及历次修订')
  }
  if (!Array.isArray(permit?.materials) || !task.materials.every(id => permit.materials!.includes(id))) {
    missing.push('任务资料')
  }
  if (!permit?.payment?.payerId?.trim() || permit.payment.modelId !== invitation.modelId
    || (invitation.payerId && invitation.payerId !== permit.payment.payerId)) {
    missing.push('付款与模型')
  }
  return { missing, permit }
}

export function taskDone(task: ProjectTask) {
  return task.status === 'accepted' && (!task.formal || !!task.deliveryReceipt)
}

/** Recompute eligibility before any operation. Authorization is never derived from a stored status. */
export function refresh(group: ProjectGroup, root: ProjectGroup, options: ProjectOptions, now: number, persist = false) {
  const tasks = new Map(group.tasks.map(t => [t.id, t]))
  const plans = new Map(group.plans.map(p => [p.id, p]))
  const members = new Map(group.members.map(m => [m.id, m]))
  const frozen = new Set<string>()
  for (const scope of group === root ? [root] : [group, root]) {
    for (const request of scope.goals) {
      if (request.status !== 'pending' && request.status !== 'conflict') continue
      for (const id of affectedTasks(group, scope === group ? request.affected : undefined)) frozen.add(id)
    }
  }
  const disputes = affectedTasks(group, group.disputes.filter(d => d.status !== 'resolved').map(d => d.taskId))
  for (const task of group.tasks) {
    const reasons = task.blockers = [] as string[]
    if (task.status === 'cancelled') continue
    if (group.status !== 'active' || root.status !== 'active') reasons.push('项目未运行')
    if (frozen.has(task.id)) reasons.push('目标待裁定')
    if (disputes.has(task.id)) reasons.push('专业分歧待复核')
    if (task.pause) reasons.push('主动暂停')
    if (task.unavailable) reasons.push('执行者无法继续')
    if (plans.get(task.planId)?.status !== 'published') reasons.push('计划待审批')
    if (task.dependsOn.some(id => !taskDone(tasks.get(id)!))) reasons.push('等待前置成果')
    // Acceptance ends a temporary assignment. Revoking a member must not erase the accepted result.
    if (task.status === 'accepted') continue
    if (task.partner) {
      // This is a remote result. The local executor allowlist neither authorizes
      // nor disqualifies it. Acceptance must separately recheck the live grant.
      if (task.partner.expiresAt <= now || task.partner.goalVersion !== group.goalVersion
        || task.partner.projectGoalVersion !== root.goalVersion ||
        group.invitations.some(i => i.id === task.partner!.grantId && i.status !== 'joined')) {
        reasons.push('需重新核对外部协作授权')
      }
      continue
    }
    if (task.partnerHistory?.length) reasons.push('返工需重新授权')
    const assigned = members.get(task.assigneeId)
    if (!assigned) reasons.push('等待人选')
    else if (assigned.kind === 'agent' && assigned.ownerId !== group.ownerId) {
      const invitation = invitationFor(group, task)
      if (!invitation) reasons.push('缺少本次协作授权')
      else reasons.push(...checkAccess(group, root, invitation, task, options, now).missing)
    }
    if (options.canWork && options.canWork(group, task) !== true) reasons.push('等待工作授权')
    if (task.status === 'waiting' || task.status === 'assigned') {
      const next = reasons.length ? 'waiting' : 'assigned'
      if (persist && next === 'assigned' && task.status !== next) task.lastActivity = now
      task.status = next
    }
  }
}

export function ready(task: ProjectTask) {
  requireThat(!task.blockers.length, task.blockers.join('、'))
}

export function executor(task: ProjectTask, actor: string, attempt?: number) {
  requireThat(actor === task.assigneeId && actor, '原执行者已失效或无权执行')
  if (attempt !== undefined || task.attempt > 1) {
    requireThat(task.attempt === attempt, '执行代次失效')
  }
}
