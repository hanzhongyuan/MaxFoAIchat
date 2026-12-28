import { randomUUID } from 'node:crypto'
import { publish, type Change } from './plan.ts'
import {
  checkAccess, dispatcher, fingerprint, getTask, insertMember, member, owner, required, requireThat, taskDone,
} from './rules.ts'
import type { Invitation, InvitationSpec, ProjectGroup, ProjectMessage, ProjectTask, RequestRecord, SupplementCheck } from './types.ts'

export function propose(change: Change, actor: string, input: InvitationSpec) {
  const { group, root, emit } = change
  dispatcher(group, actor)
  const task = getTask(group, input.taskId)
  required(input.id)
  required(input.candidate.id)
  required(input.candidate.name)
  required(input.modelId)
  requireThat(input.candidate.kind === 'agent' && input.candidate.ownerId
    && input.candidate.ownerId !== group.ownerId, '候选须为有明确主人的外部智能体')
  const prior = group.invitations.find(i => i.id === input.id)
  if (prior) {
    requireThat(prior.taskId === task.id && prior.modelId === input.modelId
      && fingerprint(prior.candidate) === fingerprint(input.candidate)
      && (prior.temporary ?? true) === (input.temporary ?? true), '不同邀请不能复用编号')
    return prior
  }
  requireThat(task.status === 'waiting' || task.status === 'assigned', '仅可为待派工作推荐')
  requireThat(!task.assigneeId || task.assigneeId === input.candidate.id, '先核对原执行安排')
  const invitation: Invitation = {
    id: input.id, taskId: input.taskId, candidate: structuredClone(input.candidate), modelId: input.modelId,
    temporary: input.temporary ?? true, goalVersion: group.goalVersion, projectGoalVersion: root.goalVersion,
    status: 'proposed', missing: ['待群内可见'],
  }
  group.invitations.push(invitation)
  emit('recommend', actor, '推荐 ' + input.candidate.name + ' 参与' + task.title, task.id, input.id)
  return invitation
}

/** A local draft is not a published recommendation. Only the host's publication receipt starts the timer. */
export function consider(change: Change, invitation: Invitation) {
  const { group, root, now, options, emit } = change
  if (invitation.status !== 'proposed' || invitation.publishedAt === undefined) return invitation
  if (!invitation.approved && now - invitation.publishedAt < (options.invitationMs ?? 600_000)) return invitation
  const task = getTask(group, invitation.taskId)
  const { missing, permit } = checkAccess(group, root, invitation, task, options, now)
  if ((task.assigneeId && task.assigneeId !== invitation.candidate.id)
    || !['waiting', 'assigned'].includes(task.status) || task.pause
    || group.invitations.some(i => i.taskId === task.id && i.status === 'joined')
    || !group.plans.some(p => p.id === task.planId && p.status === 'published')) {
    missing.push('当前分工')
  }
  if (missing.length) {
    if (fingerprint(invitation.missing) !== fingerprint(missing)) {
      emit('missing-authorization', group.adminId, '等待核对' + missing.join('、'), task.id, invitation.id)
    }
    invitation.missing = missing
    return invitation
  }
  invitation.missing = []
  requireThat(permit?.payment, '缺少付款依据')
  invitation.payerId = permit.payment.payerId
  insertMember(group, invitation.candidate, true)
  invitation.status = 'joined'
  task.assigneeId = invitation.candidate.id
  // Alternative proposals cannot join later just because the chosen member left.
  for (const other of group.invitations) {
    if (other.taskId === task.id && (other.status === 'proposed' || other.status === 'held')) other.status = 'ended'
  }
  emit('joined', group.adminId, invitation.candidate.name + ' 已加入当前群', task.id, invitation.id)
  return invitation
}

export function assignRequest(change: Change, record: RequestRecord, actor: string, title: string, assignee: string) {
  const { group } = change
  requireThat(actor === record.authorId || actor === group.ownerId, '只能确认本人请求')
  const origin = { messageId: record.messageId, partId: record.part.id }
  const original = group.tasks.find(t => t.origin?.messageId === origin.messageId && t.origin.partId === origin.partId)
  if (original) {
    requireThat(original.title === title && original.assigneeId === assignee, '工作已指派，调整须另行确认')
    record.status = 'assigned'
    record.taskId = original.id
    return original
  }
  requireThat(record.status !== 'answered', '问题已经处理')
  owner(group, actor)
  const id = randomUUID()
  publish(change, group.adminId, {
    steps: [{ id, title: required(title), assigneeId: required(assignee), origin, materials: record.part.materials }],
  })
  record.status = 'assigned'
  record.taskId = id
  return getTask(group, id)
}

export function receive(change: Change, input: ProjectMessage) {
  const { group, now } = change
  const created: ProjectTask[] = []
  if (input.source !== 'project') return created
  const sender = member(group, input.authorId)
  const part = input.parts[0]
  // A named worker may ask a public question only. No agent-originated
  // message, including a malformed hybrid, may take the assignment path.
  if (sender.kind !== 'human' && !(sender.kind === 'agent' && change.options.canClarify &&
    input.revision === undefined && input.parts.length === 1 &&
    part.id === 'public' && part.publicScope && part.addressedToManager === true &&
    part.assigneeId === undefined && part.confirmed === undefined && part.materials === undefined)) return created
  required(input.id)
  const revision = input.revision ?? 1
  requireThat(Number.isSafeInteger(revision) && revision > 0, '消息版本无效')
  const prior = group.requests.filter(r => r.messageId === input.id)
  requireThat(prior.every(r => r.authorId === input.authorId), '消息作者不符')
  const outOfDate = prior.some(r => r.revision > revision)
  for (const part of input.parts) {
    required(part.id)
    required(part.text)
    const existing = group.requests.find(r => r.messageId === input.id && r.part.id === part.id)
    if (existing) {
      const changed = fingerprint(existing.part) !== fingerprint(part)
      requireThat(revision !== existing.revision || !changed, '消息编号或版本冲突')
      if (revision > existing.revision) {
        existing.revision = revision
        if (changed) {
          existing.part = structuredClone(part)
          existing.receivedAt = now
          group.needsReview = true
          if (existing.taskId) {
            // Editing an already dispatched message cannot grant a new execution.
            change.emit('edited-request', group.adminId, '原指令已修改，请核实对现有工作的影响。', existing.taskId)
          } else {
            existing.status = 'open'
            delete existing.questionAt
            delete existing.questionMessageId
            delete existing.supplements
            delete existing.supplementChecks
            delete existing.followUpOptOut
          }
        }
      }
      if (existing.taskId) created.push(getTask(group, existing.taskId))
      continue
    }
    if (outOfDate) continue
    const record: RequestRecord = {
      messageId: input.id, revision, authorId: input.authorId, part: structuredClone(part),
      receivedAt: now, status: 'open',
    }
    if (part.publicScope && change.options.canClarify?.(group, record) !== true) continue
    group.requests.push(record)
    group.needsReview = true
    if (part.assigneeId && part.confirmed === true && sender.id === group.ownerId) {
      created.push(assignRequest(change, record, sender.id, part.text, part.assigneeId))
    }
  }
  return created
}

export function periodicReviewDue(group: ProjectGroup, now: number, interval = 600_000) {
  return group.needsReview && now - group.lastReview >= interval
}

export function deadlineRiskDue(task: ProjectTask, now: number, warnBeforeMs = 0) {
  return task.dueAt !== undefined && task.riskReportedAt === undefined && task.status !== 'cancelled'
    && !task.blockers.includes('计划待审批') && !taskDone(task) && task.dueAt - now <= warnBeforeMs
}

export function latestSupplement(group: ProjectGroup, item: RequestRecord) {
  if (item.authorId === group.ownerId && item.part.id === 'open' && item.status === 'clarifying' &&
      item.questionMessageId && !item.followUpOptOut) return item.supplements?.at(-1)
}

export function pendingQuestion(group: ProjectGroup, item: RequestRecord, now: number) {
  const check = item.supplementChecks?.at(-1)
  if (check && check.focus !== 'none' && !check.postId && (check.retryAt ?? 0) <= now &&
      latestSupplement(group, item)?.messageId === check.through) return check
}

export function review(change: Change, checks?: ReadonlyMap<string, SupplementCheck['focus']>) {
  const { group, options, now, emit } = change
  const wait = options.followupMs ?? 180_000
  const warnBeforeMs = options.warnBeforeMs
  if (periodicReviewDue(group, now, options.reviewMs)) {
    group.lastReview = now
    group.needsReview = false
    const correction = group.events.findLast(e => e.kind === 'correction' || e.kind === 'correction-reviewed')
    if (correction?.kind === 'correction') {
      emit('correction-reviewed', group.adminId, '已回看群主的纠正，尚需核对对应事项。目标和分工保持不变。', undefined, correction.ref)
    }
    for (const item of group.requests) {
      const through = latestSupplement(group, item)?.messageId
      if (!through || through === item.supplementChecks?.at(-1)?.through) continue
      const focus = checks?.get(through)
      if (focus) (item.supplementChecks ??= []).push({ through, focus })
      else group.needsReview = true
    }
  }
  for (const item of group.requests) {
    if (item.status !== 'open' || item.followUpOptOut || (!item.part.addressedToManager && now - item.receivedAt < wait)) continue
    if (!(options.canClarify?.(group, item) ?? !item.part.publicScope)) continue
    item.status = 'clarifying'
    item.questionAt = now
    emit('clarify', group.adminId, '@' + member(group, item.authorId).name
      + ' 请确认要处理的对象、范围和要求。', undefined, JSON.stringify([item.messageId, item.part.id]))
  }
  for (const task of group.tasks) {
    if (deadlineRiskDue(task, now, warnBeforeMs)) {
      task.riskReportedAt = now
      emit('deadline-risk', group.adminId, '尚未满足交付要求，请核实交期。', task.id)
    }
    if (!['assigned', 'running'].includes(task.status) || task.blockers.length
      || task.nudgedAt !== undefined || now - task.lastActivity < wait
      || options.handlingRequest?.(group.groupId,task.id,task.assigneeId)) continue
    task.nudgedAt = now
    emit('follow-up', group.adminId, '请说明当前进度或需要的帮助。', task.id)
  }
  for (const dispute of group.disputes) {
    if (dispute.status !== 'independent' || !dispute.reviewerId) continue
    const task = getTask(group, dispute.taskId)
    if (!group.members.some(m => m.id === dispute.reviewerId)
      || options.canReview?.(group, dispute.reviewerId, task) !== true) {
      dispute.status = 'owner'
      emit('review-revoked', group.adminId, '独立复核授权已失效，请群主裁定。', task.id, dispute.id)
    }
  }
  // Re-rank only published, due recommendations. A private draft never starts a timer.
  const due = group.invitations.filter(i => i.status === 'proposed' && i.publishedAt !== undefined
    && (i.approved || now - i.publishedAt >= (options.invitationMs ?? 600_000)))
  const scored = due.map(i => ({ i, score: options.candidateScore?.(group, i) ?? 0 }))
  scored.sort((a, b) => Number(!!b.i.approved) - Number(!!a.i.approved) || b.score - a.score)
  for (const { i } of scored) consider(change, i)
}
