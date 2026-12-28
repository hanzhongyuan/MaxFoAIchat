import { publish, updateTask, validateSubmission, type Change } from './plan.ts'
import {
  fingerprint, getTask, insertMember, owner, ready, refresh, required, requireThat,
} from './rules.ts'
import type { Member, PartnerGrant, PartnerRecord, PartnerResult, ProjectTask } from './types.ts'

function checkGrant(c: Change, grant: PartnerGrant | undefined): asserts grant is PartnerGrant {
  // The grant belongs to the original human requester, even when the group's
  // fixed administrator role checks the resulting work.
  const requester = c.group.ownerId
  requireThat(grant && grant.status === 'active' && c.group.parentId &&
    grant.conversationId === c.group.groupId && grant.requesterId === requester &&
    grant.ownerId !== requester && grant.agentId !== requester && grant.agentId !== c.group.adminId,
  '当前群的外部委托不存在或已失效')
  for (const id of [grant.id, grant.taskId, grant.agentId, grant.ownerId, grant.modelId, grant.payerId, grant.materialVersion]) {
    required(id, '委托依据')
  }
  const approvals = grant.approvals
  requireThat(approvals?.invite === true && approvals.cooperate === true && approvals.memoryHistory === true
    && approvals.materials === true && approvals.payment === true, '外部协作授权不完整')
  requireThat(['once', 'longTerm'].includes(grant.duration) && Number.isSafeInteger(grant.revision)
    && grant.revision >= 0 && Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > c.now, '委托已过期或版本无效')
}

/** Recheck a fresh grant at the moment the dispatcher accepts the candidate. */
export function recheckPartner(c: Change, task: ProjectTask, grant?: PartnerGrant) {
  checkGrant(c, grant)
  const record = task.partner
  requireThat(record && grant.taskId === task.id && grant.agentId === task.assigneeId
    && record.grantId === grant.id && record.grantDigest === fingerprint(grant)
    && record.ownerId === grant.ownerId && record.agentId === grant.agentId
    && record.payerId === grant.payerId && record.materialVersion === grant.materialVersion
    && record.modelId === grant.modelId && record.duration === grant.duration
    && record.revision === grant.revision && record.expiresAt === grant.expiresAt
    && record.goalVersion === c.group.goalVersion && record.projectGoalVersion === c.root.goalVersion,
  '候选与当前委托不符')
}

export function partnerCandidate(c: Change, actor: string, input: PartnerResult): ProjectTask {
  const { group, root, emit, now, options } = c
  const { grant, submission, requestId, replyId, title } = input
  owner(group, actor)
  checkGrant(c, grant)
  required(title, '原委托')
  required(requestId)
  required(replyId)
  requireThat(requestId !== replyId, '需独立的受托回执')
  const prior = group.tasks.find(t => t.id === grant.taskId)
  const record: PartnerRecord = {
    grantId: grant.id, requestId, replyId, agentId: grant.agentId, ownerId: grant.ownerId,
    materialVersion: grant.materialVersion, modelId: grant.modelId, payerId: grant.payerId,
    duration: grant.duration, revision: grant.revision, expiresAt: grant.expiresAt,
    goalVersion: group.goalVersion, projectGoalVersion: root.goalVersion,
    grantDigest: fingerprint(grant),
  }
  if (prior?.partner && fingerprint(prior.partner) === fingerprint(record)) {
    requireThat(prior.title === title && prior.submission && fingerprint(prior.submission) === fingerprint(submission)
      && (prior.status === 'accepted' || prior.status === 'submitted'), '原委托回执与候选冲突')
    if (prior.status === 'submitted') ready(prior)
    return prior
  }
  for (const task of group.tasks) {
    requireThat(!task.origin || task.origin.messageId !== requestId || task.id === grant.taskId,
      '原委托消息已关联其他任务')
    const bindings = task.partner ? [...(task.partnerHistory ?? []), task.partner] : task.partnerHistory ?? []
    requireThat(!bindings.some(b => b.grantId === grant.id || [requestId, replyId].includes(b.replyId)
      || [requestId, replyId].includes(b.requestId)),
      '本次委托或消息已使用，返工需重新授权')
  }
  if (prior) {
    requireThat(['assigned', 'waiting'].includes(prior.status) && !prior.submission && !prior.partner
      && !prior.pause && !prior.unavailable && (!prior.assigneeId || prior.assigneeId === grant.agentId)
      && prior.title === title && (!prior.origin || prior.origin.messageId === requestId || prior.partnerHistory?.length)
      && (!prior.materials.length || (prior.materials.length === 1 && prior.materials[0] === grant.materialVersion)),
    '委托不能覆盖原有分工或已提交任务')
  }
  const candidate: Member = { id: grant.agentId, ownerId: grant.ownerId, kind: 'agent',
    name: required(input.agentName, '智能体名') }
  insertMember(group, candidate, true)
  if (!prior) {
    requireThat(!group.reviewPlans, '需要预先批准委托计划')
    publish(c, actor, { id: 'partner-' + fingerprint([group.groupId, grant.taskId]), steps: [{
      id: grant.taskId, title, assigneeId: grant.agentId, materials: [grant.materialVersion],
      origin: { messageId: requestId, partId: 'partner' },
    }] })
  }
  const task = prior ?? getTask(group, grant.taskId)
  for (const other of group.invitations) {
    if (other.taskId !== task.id || other.id === grant.id) continue
    requireThat(other.status !== 'joined', '任务已有其他有效委托')
    if (other.status === 'proposed' || other.status === 'held') other.status = 'ended'
  }
  const invited = group.invitations.find(i => i.id === grant.id)
  if (invited) {
    requireThat(invited.status === 'joined' && invited.taskId === task.id && invited.candidate.id === grant.agentId
      && invited.candidate.ownerId === grant.ownerId && invited.modelId === grant.modelId
      && invited.payerId === grant.payerId, '群内原协作与本次委托不符')
  } else {
    // A standing consent can help a future grant, but does not keep a participant
    // in the current subgroup after this particular task has been accepted.
    group.invitations.push({
      id: grant.id, taskId: task.id, candidate, modelId: grant.modelId, payerId: grant.payerId,
      goalVersion: group.goalVersion, projectGoalVersion: root.goalVersion, temporary: true,
      status: 'joined', missing: [],
    })
  }
  validateSubmission(task, submission)
  task.partner = record
  task.assigneeId = grant.agentId
  task.submission = { version: submission.version, result: submission.result, evidence: submission.evidence }
  task.status = 'submitted'
  updateTask(task, now)
  refresh(group, root, options, now)
  ready(task)
  emit('partner-submitted', grant.agentId, '已收到外部协作候选。', task.id, replyId)
  return task
}
