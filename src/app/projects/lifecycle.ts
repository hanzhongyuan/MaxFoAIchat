import { type Change, retire, endInvitation } from './plan.ts'
import { affectedTasks, fingerprint, getTask, member, owner, required, requireThat, taskDone } from './rules.ts'
import type { CloseItem, GoalChange, ProjectGroup } from './types.ts'

export function proposeGoal(change: Change, actor: string, request: Pick<GoalChange, 'id' | 'goal' | 'baseVersion' | 'affected'>) {
  const { group, emit } = change
  const author = member(group, actor)
  required(request.goal)
  required(request.id)
  requireThat(Number.isSafeInteger(request.baseVersion) && request.baseVersion >= 1
    && request.baseVersion <= group.goalVersion, '未知目标版本')
  const previous = group.goals.find(g => g.id === request.id)
  if (previous) {
    requireThat(previous.authorId === actor && previous.goal === request.goal && previous.baseVersion === request.baseVersion
      && fingerprint(previous.affected ?? []) === fingerprint(request.affected ?? []), '变更编号冲突')
    return previous
  }
  if (request.affected) {
    requireThat(request.affected.length, '请说明影响范围')
    for (const id of request.affected) getTask(group, id)
  }
  const authorized = author.kind === 'human' && (actor === group.ownerId || group.editors.includes(actor))
  const proposal: GoalChange = {
    id: request.id, goal: request.goal, baseVersion: request.baseVersion, authorId: actor,
    affected: request.affected?.slice(), status: authorized ? 'pending' : 'suggested',
  }
  if (authorized) {
    const alternatives = group.goals.filter(g => g.baseVersion === proposal.baseVersion
      && g.status !== 'suggested' && g.status !== 'resolved' && g.goal !== proposal.goal)
    if (alternatives.length || request.baseVersion !== group.goalVersion) {
      for (const other of alternatives) other.status = 'conflict'
      proposal.status = 'conflict'
    }
  }
  group.goals.push(proposal)
  emit('goal-' + proposal.status, actor, proposal.status === 'conflict'
    ? '目标存在分歧，请群主裁定。' : '收到目标调整要求，待核实。', undefined, proposal.id)
  return proposal
}

export interface Decision {
  ids: string[]
  expectedVersion: number
  goal: string
  /** Explicitly keep work that still applies. Other affected plans are retired. */
  keep?: string[]
}

export function decideGoal(change: Change, actor: string, decision: Decision) {
  const { group, emit } = change
  const selected = group.goals.filter(g => decision.ids.includes(g.id))
  requireThat(selected.length && selected.length === decision.ids.length, '目标变更记录不齐')
  requireThat(group.goalVersion === decision.expectedVersion, '目标版本已变化')
  if (actor !== group.ownerId) {
    requireThat(group.editors.includes(actor) && selected.every(g =>
      g.authorId === actor && g.status === 'pending' && g.goal === decision.goal), '争议或他人目标须由群主裁定')
  }
  requireThat(selected.every(g => g.status !== 'resolved'), '目标要求已裁定')
  const relevant = new Set(selected.map(g => g.baseVersion))
  requireThat(group.goals.every(g => !relevant.has(g.baseVersion) || !['pending', 'conflict'].includes(g.status)
    || decision.ids.includes(g.id)), '同版尚有新要求，需一并核对')
  const goal = required(decision.goal)
  if (goal !== group.goal) {
    const affected = new Set(selected.flatMap(g => Array.from(affectedTasks(group, g.affected))))
    const removed = new Set([...affected].filter(id => !decision.keep?.includes(id)))
    for (const task of group.tasks) {
      if (!removed.has(task.id) && task.status !== 'cancelled') {
        requireThat(task.dependsOn.every(id => !removed.has(id)), '保留的任务仍依赖已撤步骤')
      }
    }
    for (const task of group.tasks) {
      if (!removed.has(task.id) || task.status === 'cancelled' || task.deliveryReceipt) continue
      retire(change, task)
    }
    for (const plan of group.plans) {
      if (plan.taskIds.every(id => getTask(group, id).status === 'cancelled')) plan.status = 'retired'
    }
    group.goal = goal
  }
  group.goalVersion++
  for (const proposal of selected) {
    proposal.status = 'resolved'
    proposal.decision = { ownerId: actor, goal, version: group.goalVersion }
  }
  emit('goal-decision', actor, '当前目标为' + goal, undefined, decision.ids.join(','))
  return group
}

export function closeItems(groups: ProjectGroup[], additional: CloseItem[] = []) {
  const items: CloseItem[] = []
  const grants = new Set(additional.filter(i => i.kind === 'grant').map(i => JSON.stringify([i.groupId, i.id])))
  for (const group of groups) {
    const groupId = group.groupId
    for (const task of group.tasks) {
      if (taskDone(task) || task.status === 'cancelled') continue
      items.push({
        groupId, id: task.id, kind: 'task', label: task.title, revision: fingerprint(task),
        action: task.submission ? 'preserve' : 'stop',
      })
    }
    for (const invite of group.invitations) {
      if (!['ended', 'rejected'].includes(invite.status)) {
        // Receiving a candidate records its original grant as a local invitation.
        // Its linked approval sheet already represents both sides of that revocation.
        if (grants.has(JSON.stringify([groupId, invite.id])) &&
          group.tasks.some(t => t.id === invite.taskId && t.partner?.grantId === invite.id)) continue
        items.push({ groupId, id: invite.id, kind: 'invitation', label: invite.candidate.name,
          revision: fingerprint(invite), action: 'revoke' })
      }
    }
    for (const obligation of group.obligations) {
      if (obligation.status === 'active' || obligation.status === 'checking') {
        const kind = obligation.kind
        items.push({ groupId, id: obligation.id, kind, label: obligation.label, revision: fingerprint(obligation),
          action: kind === 'external' ? 'reconcile' : kind === 'grant' ? 'revoke' : 'stop' })
      }
    }
  }
  return items
}

/** Retain unchanged decisions. A different or newly discovered item always requires review. */
export function compareChecklist(current: CloseItem[], confirmed: CloseItem[]) {
  const key = ({ groupId, kind, id }: CloseItem) => JSON.stringify([groupId, kind, id])
  const existing = new Map(confirmed.map(item => [key(item), item]))
  const matched: CloseItem[] = []
  const pending: CloseItem[] = []
  for (const item of current) {
    const choice = existing.get(key(item))
    if (choice?.revision !== item.revision || choice.label !== item.label) {
      pending.push(item)
      continue
    }
    const canPreserve = item.kind === 'task' || item.kind === 'periodic'
    requireThat(choice.action === item.action || (canPreserve && choice.action === 'preserve'),
      '待核对的操作必须保留，临时授权需撤销')
    matched.push({ ...item, action: choice.action })
  }
  return { matched, pending }
}

export function closeGroup(change: Change, actor: string) {
  const { group, emit } = change
  owner(group, actor)
  for (const task of group.tasks) {
    if (!taskDone(task) && task.status !== 'cancelled') retire(change, task)
  }
  for (const i of group.invitations) {
    if (i.status !== 'rejected') endInvitation(change, i.id)
  }
  for (const item of group.obligations) {
    if (item.status === 'active') item.status = item.kind === 'external' ? 'checking' : 'closed'
  }
  group.status = 'closed'
  emit('closed', actor, '项目已结项，未决外部操作仍需核对。')
}
