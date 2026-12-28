import type { PartnerRecord, ProjectEvent, ProjectGroup, ProjectPlan, ProjectTask, Submission } from './types.ts'
import { checkDependencies, fingerprint, required, requireThat } from './rules.ts'
import { verifySchedules } from './schedules.ts'

function unique(items: { id: string }[]) {
  const ids = items.map(i => required(i.id))
  requireThat(new Set(ids).size === ids.length, '交接中发现重复编号')
}

function fields(value: object, keys: string) {
  const allowed = new Set(keys.split(' '))
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(k => allowed.has(k)), '交接中存在未知或不可移交的字段')
}

function submission(s: Submission) {
  fields(s, 'version result evidence')
  required(s.version)
  required(s.result)
  required(s.evidence)
}

function verifyPartner(record: PartnerRecord, group: ProjectGroup) {
  fields(record, 'grantId requestId replyId agentId ownerId materialVersion modelId payerId duration revision expiresAt goalVersion projectGoalVersion grantDigest')
  for (const value of [record.grantId, record.requestId, record.replyId, record.agentId, record.ownerId,
    record.materialVersion, record.modelId, record.payerId]) required(value)
  requireThat(group.parentId && record.ownerId !== group.ownerId && record.requestId !== record.replyId
    && ['once', 'longTerm'].includes(record.duration) && /^[a-f0-9]{64}$/.test(record.grantDigest)
    && [record.revision, record.expiresAt, record.goalVersion, record.projectGoalVersion].every(Number.isSafeInteger),
  '外部委托来源记录无效')
}

function validTask(t: ProjectTask, plan: ProjectPlan, group: ProjectGroup) {
  fields(t, 'id planId title assigneeId dispatcherId dependsOn materials criteria formal dueAt riskReportedAt origin status blockers attempt previousAssignees lastActivity nudgedAt unavailable pause submission accepted priorSubmissions deliveryReceipt partner partnerHistory')
  required(t.title)
  required(t.criteria)
  requireThat(t.dispatcherId === group.ownerId || t.dispatcherId === group.adminId, '源派工方不符')
  requireThat(t.assigneeId !== group.adminId && typeof t.assigneeId === 'string', '执行人无效')
  requireThat(plan.taskIds.includes(t.id) && plan.id === t.planId, '任务与计划不匹配')
  requireThat(['assigned', 'waiting', 'paused', 'submitted', 'accepted', 'cancelled'].includes(t.status),
    '应先停止在途执行再交接')
  requireThat(Number.isSafeInteger(t.attempt) && t.attempt > 0 && typeof t.formal === 'boolean', '任务代次不正确')
  requireThat((t.dueAt === undefined || Number.isFinite(t.dueAt)) &&
    (t.riskReportedAt === undefined || Number.isFinite(t.riskReportedAt)), '任务交期或风险时间无效')
  for (const ids of [t.dependsOn, t.materials, t.previousAssignees]) {
    requireThat(Array.isArray(ids), '任务引用无效')
    for (const id of ids) required(id)
  }
  if (t.origin) {
    fields(t.origin, 'messageId partId')
    required(t.origin.messageId)
    required(t.origin.partId)
  }
  if (t.pause) fields(t.pause, 'by private authorizedRelay')
  if (t.status === 'paused') requireThat(t.pause, '缺少暂停依据')
  if (t.submission) submission(t.submission)
  for (const prior of t.priorSubmissions) submission(prior)
  const versions = [...t.priorSubmissions, ...(t.submission ? [t.submission] : [])].map(s => s.version)
  requireThat(new Set(versions).size === versions.length, '候选版本重复')
  if (t.status === 'accepted' || t.status === 'submitted') requireThat(t.submission, '缺少候选')
  if (t.accepted) {
    fields(t.accepted, 'reviewerId evidence version')
    required(t.accepted.reviewerId)
    required(t.accepted.evidence)
    requireThat(t.accepted.version === t.submission?.version, '验收版本不匹配')
  }
  if (t.status === 'accepted' || t.deliveryReceipt) requireThat(t.accepted, '缺少验收依据')
  if (t.deliveryReceipt) required(t.deliveryReceipt)
  if (t.partner) {
    verifyPartner(t.partner, group)
    requireThat(t.partner.agentId === t.assigneeId && t.submission && ['submitted', 'accepted', 'cancelled'].includes(t.status),
      '外部委托执行者或成果不符')
  }
  for (const record of t.partnerHistory ?? []) verifyPartner(record, group)
}

/** Historical decisions travel with the evidence. They carry no live editor or reviewer rights. */
function verifyDecisions(group: ProjectGroup) {
  const tasks = new Map(group.tasks.map(t => [t.id, t]))
  const proposals = new Map<string, ProjectEvent>()
  const disputes = new Map<string, ProjectEvent>()
  const reviews = new Map<string, ProjectEvent>()
  const rulings = new Map<string, ProjectEvent>()
  const accepted = new Map<string, ProjectEvent>()
  const delivered = new Map<string, ProjectEvent>()
  const decisions: ProjectEvent[] = []
  for (const e of group.events) {
    if (e.kind === 'accepted' && e.taskId) accepted.set(e.taskId, e)
    if (e.kind === 'delivered' && e.taskId) delivered.set(e.taskId, e)
    if (e.kind === 'goal-decision') decisions.push(e)
    const index = ['goal-pending', 'goal-suggested', 'goal-conflict'].includes(e.kind) ? proposals
      : e.kind === 'dispute' ? disputes : e.kind === 'review' ? reviews : e.kind === 'ruling' ? rulings : undefined
    if (!index) continue
    requireThat(e.ref && !index.has(e.ref), '目标或分歧记录重复')
    if (index === reviews || index === rulings) requireThat(disputes.has(e.ref), '复核或裁定缺少原分歧')
    index.set(e.ref, e)
  }
  for (const task of group.tasks) {
    if (!task.accepted) continue
    const review = accepted.get(task.id)
    requireThat(review?.actorId === task.accepted.reviewerId && review.ref === task.accepted.version,
      '验收人或验收版本与项目记录不符')
    if (task.deliveryReceipt) {
      const write = delivered.get(task.id)
      requireThat(write?.actorId === group.ownerId && write.ref === task.deliveryReceipt && write.seq > review.seq,
        '交付回执来源或验收顺序不符')
    }
  }
  requireThat(proposals.size === group.goals.length && decisions.length + 1 === group.goalVersion,
    '目标或变更记录缺失')
  const versions = new Set<number>()
  for (const g of group.goals) {
    fields(g, 'id baseVersion goal affected authorId status decision')
    const event = proposals.get(g.id)
    required(g.goal, '目标')
    requireThat(event && event.actorId === g.authorId && Number.isSafeInteger(g.baseVersion) &&
      g.baseVersion >= 1 && g.baseVersion <= group.goalVersion && (g.affected === undefined ||
        Array.isArray(g.affected) && g.affected.length && g.affected.every(id => tasks.has(id))), '目标变更依据不符')
    requireThat((g.status === 'resolved') === (g.decision !== undefined) && (g.status === 'resolved' ||
      event.kind === 'goal-' + g.status || g.status === 'conflict' && event.kind === 'goal-pending'),
    '目标变更状态不符')
    if (g.decision === undefined) continue
    fields(g.decision, 'ownerId goal version')
    const { version, goal, ownerId } = g.decision
    const ruling = decisions[version - 2]
    requireThat(Number.isSafeInteger(version) && version > g.baseVersion && ruling && ruling.seq > event.seq &&
      ruling.ref && (',' + ruling.ref + ',').includes(',' + g.id + ',') &&
      ruling.actorId === ownerId && ruling.text === '当前目标为' + required(goal, '目标') &&
      (ownerId === group.ownerId || ownerId === g.authorId && event.kind === 'goal-pending' && goal === g.goal) &&
      (version !== group.goalVersion || goal === group.goal), '目标裁定与历史不符')
    versions.add(version)
  }
  requireThat(versions.size === decisions.length, '目标裁定缺少原要求')
  requireThat(disputes.size === group.disputes.length, '专业分歧记录缺失')
  const unresolved = new Set(group.disputes.filter(d => d.status !== 'resolved').map(d => d.taskId))
  for (const d of group.disputes) {
    fields(d, 'id taskId version issue authorId reviewerId review needsRevision status decision')
    const task = tasks.get(d.taskId)
    const opened = disputes.get(d.id)
    const review = reviews.get(d.id)
    const ruling = rulings.get(d.id)
    required(d.issue, '专业分歧')
    required(d.version, '争议版本')
    requireThat(task && opened && opened.taskId === task.id && opened.actorId === d.authorId &&
      (task.submission?.version === d.version || task.priorSubmissions.some(s => s.version === d.version)),
    '专业分歧原候选缺失')
    requireThat(review ? review.taskId === task.id && review.actorId === d.reviewerId &&
      review.seq > opened.seq && d.reviewerId !== d.authorId && required(d.review!, '复核依据') :
      d.review === undefined, '独立复核依据不符')
    requireThat(ruling ? ruling.taskId === task.id && ruling.actorId === group.ownerId &&
      ruling.seq > (review ?? opened).seq && ruling.text === required(d.decision!, '裁定') &&
      typeof d.needsRevision === 'boolean' : d.decision === undefined && d.needsRevision === undefined,
    '群主裁定依据不符')
    requireThat(d.status === 'resolved' ? ruling || review && review.text === '复核已有依据，请重新验收。' :
      d.status === 'owner' && !ruling && task.submission?.version === d.version && !task.deliveryReceipt &&
      (task.status === 'submitted' || task.status === 'cancelled'), '专业分歧状态不符')
    requireThat(!d.needsRevision || unresolved.has(d.taskId) || task.priorSubmissions.some(s => s.version === d.version),
      '群主裁定要求修订的旧稿尚未撤回')
  }
}

/** A change made by the owner on the current dispatching device follows the
 * project back. Older packets without a recorded choice keep the local policy. */
function verifyPlanReview(group: ProjectGroup) {
  requireThat(typeof group.reviewPlans === 'boolean', '计划审批设置无效')
  let enabled: boolean | undefined
  const awaiting = new Set<string>()
  const rejected = new Set<string>()
  for (const event of group.events) {
    if (event.kind === 'plan-review') {
      requireThat(!group.parentId && event.actorId === group.ownerId && ['on', 'off'].includes(event.ref!),
        '计划审批设置来源无效')
      enabled = event.ref === 'on'
    } else if (event.kind === 'plan' && enabled && event.ref) awaiting.add(event.ref)
    else if (event.kind === 'plan-approved' || event.kind === 'plan-rejected') {
      requireThat(event.actorId === group.ownerId && event.ref, '计划审批来源无效')
      awaiting.delete(event.ref)
      if (event.kind === 'plan-rejected') rejected.add(event.ref)
    }
  }
  requireThat(enabled === undefined || enabled === group.reviewPlans, '计划审批设置与记录不符')
  for (const plan of group.plans) {
    requireThat(!awaiting.has(plan.id) || plan.status !== 'published', '缺少群主批准计划的记录')
    requireThat(!rejected.has(plan.id) || plan.status === 'retired', '不能恢复已拒绝的计划')
  }
  return enabled
}

/** Work evidence is portable. The local roster, delegated powers, spending, keys,
 * unpublished commands, administrator positions, and workspace grants are not. */
export function exportSnapshot(group: ProjectGroup): ProjectGroup {
  const snapshot = structuredClone(group)
  requireThat(!snapshot.tasks.some(t => t.status === 'running'), '应先停止在途执行再交接')
  snapshot.members = []
  snapshot.editors = []
  snapshot.invitations = []
  snapshot.memoryRevisions = []
  snapshot.requests = []
  snapshot.lastReview = 0
  snapshot.needsReview = false
  snapshot.obligations = snapshot.obligations.filter(o => o.kind === 'external' || o.kind === 'periodic' && o.schedule)
  for (const o of snapshot.obligations) if (o.kind === 'external' && o.status === 'active') o.status = 'checking'
  if (snapshot.closedItems) {
    snapshot.closedItems = snapshot.closedItems.filter(i => i.kind === 'task' || i.kind === 'external'
      || i.kind === 'periodic' && snapshot.obligations.some(o => o.id === i.id && o.schedule))
  }
  for (const t of snapshot.tasks) {
    t.blockers = []
    if (t.pause) t.pause = { by: group.ownerId, private: false, authorizedRelay: false }
  }
  for (const dispute of snapshot.disputes) {
    if (dispute.status === 'independent') {
      dispute.status = 'owner'
      delete dispute.reviewerId
    }
  }
  for (const event of snapshot.events) {
    if (['recommend', 'joined', 'missing-authorization', 'collaboration-ended'].includes(event.kind)) {
      delete event.ref
    }
  }
  return snapshot
}

export function checkBinding(local: ProjectGroup, snapshot: ProjectGroup) {
  requireThat(local.groupId === snapshot.groupId && local.projectId === snapshot.projectId
    && local.parentId === snapshot.parentId && local.adminId === snapshot.adminId
    && local.ownerId === snapshot.ownerId, '交接群、项目、管理岗位或群主不符')
}

/** A return must extend the frozen work log, including all previously seen candidates.
 * A new revision is a new record, never a rewrite of a receipt or review. */
export function checkContinuation(previous: ProjectGroup, next: ProjectGroup) {
  requireThat(next.goalVersion >= previous.goalVersion
    && (next.goalVersion !== previous.goalVersion || next.goal === previous.goal)
    && (previous.status !== 'closed' || next.status === 'closed'), '不得回退目标或重启已结项项目')
  requireThat(fingerprint(previous.events) === fingerprint(next.events.slice(0, previous.events.length)),
    '原项目历史已变化')
  const retired = new Set(next.events.slice(previous.events.length)
    .filter(e => e.kind === 'retired' && e.actorId === next.adminId).map(e => e.taskId))
  const goals = new Map(next.goals.map(g => [g.id, g]))
  for (const old of previous.goals) {
    const g = goals.get(old.id)
    requireThat(g && fingerprint({ ...g, status: old.status, decision: old.decision }) === fingerprint(old) &&
      (old.status === 'resolved' ? fingerprint(g.decision) === fingerprint(old.decision) :
        g.status === old.status || g.status === 'resolved' && g.decision!.version > previous.goalVersion ||
        old.status === 'pending' && g.status === 'conflict'),
    '原目标要求或裁定已变化')
  }
  const disputes = new Map(next.disputes.map(d => [d.id, d]))
  for (const old of previous.disputes) {
    const d = disputes.get(old.id)
    requireThat(d && (old.status === 'resolved' ? fingerprint(d) === fingerprint(old) :
      fingerprint({ ...d, status: old.status, decision: undefined, needsRevision: undefined }) === fingerprint(old)),
    '原专业分歧、复核或裁定已变化')
  }
  const current = new Map(next.tasks.map(t => [t.id, t]))
  const candidates = (task: ProjectTask) =>
    task.submission ? [...task.priorSubmissions, task.submission] : task.priorSubmissions
  for (const old of previous.tasks) {
    const task = current.get(old.id)
    requireThat(task && task.planId === old.planId && task.attempt >= old.attempt &&
      task.title === old.title && task.formal === old.formal && task.dueAt === old.dueAt &&
      fingerprint(task.dependsOn) === fingerprint(old.dependsOn) &&
      fingerprint(task.materials) === fingerprint(old.materials), '原任务缺失或分工依据已变化')
    const prior = candidates(old)
    requireThat(fingerprint(prior) === fingerprint(candidates(task).slice(0, prior.length)), '原候选证据缺失或已变化')
    const partners = (row: ProjectTask) => [...(row.partnerHistory ?? []), ...(row.partner ? [row.partner] : [])]
    requireThat(fingerprint(partners(old)) === fingerprint(partners(task).slice(0, partners(old).length)),
      '原外部协作证据已变化')
    if (old.accepted) {
      requireThat(task.accepted && task.submission && old.submission &&
        fingerprint(task.accepted) === fingerprint(old.accepted) &&
        fingerprint(task.submission) === fingerprint(old.submission) && (task.status === old.status ||
          !old.deliveryReceipt && !task.deliveryReceipt && task.status === 'cancelled' && retired.has(task.id) &&
          (next.goalVersion > previous.goalVersion || next.status === 'closed')),
      '原验收事实已变化')
    }
    if (old.deliveryReceipt) requireThat(task.deliveryReceipt === old.deliveryReceipt, '原交付回执已变化')
    if (old.status === 'cancelled') requireThat(task.status === 'cancelled', '不能恢复已撤销任务')
  }
  for (const old of previous.obligations) {
    const operation = next.obligations.find(o => o.id === old.id)
    if (old.schedule) {
      const schedule = operation?.schedule
      requireThat(schedule && fingerprint(schedule.spec) === fingerprint(old.schedule.spec)
        && fingerprint(schedule.changes.slice(0, old.schedule.changes.length)) === fingerprint(old.schedule.changes)
        && schedule.issued >= old.schedule.issued && (old.status !== 'closed' || fingerprint(operation) === fingerprint(old)),
      '原周期安排或已派期次发生变化')
      continue
    }
    requireThat(operation?.kind === old.kind && operation.label === old.label && (!old.receipt || operation.receipt === old.receipt),
      '原外部操作或回执已变化')
  }
}

/** Called only after the host verifies the transfer and incoming account. */
export function importSnapshot(local: ProjectGroup, source: ProjectGroup, now: number, expectedLocal?: ProjectGroup) {
  checkBinding(local, source)
  if (expectedLocal === undefined) requireThat(local.status === 'active' && !local.tasks.length && !local.plans.length &&
    !local.requests.length && !local.goals.length && !local.disputes.length &&
    !local.obligations.length && !local.invitations.length && local.events.every(e => e.kind === 'created'),
  '本地已有工作，不可覆盖')
  fields(source, 'groupId parentId projectId ownerId adminId name goal goalVersion status reviewPlans members editors plans tasks invitations memoryRevisions goals disputes obligations requests events lastReview needsReview closedItems')
  for (const records of [source.members, source.editors, source.invitations, source.requests, source.memoryRevisions]) {
    requireThat(Array.isArray(records) && !records.length, '不得随交接恢复成员、指令或旧授权')
  }
  requireThat(['active', 'paused', 'closed'].includes(source.status)
    && Number.isSafeInteger(source.goalVersion) && source.goalVersion >= 1, '目标状态无效')
  required(source.goal, '目标')
  for (const o of source.obligations) {
    if (o.kind === 'periodic' && o.schedule) {
      fields(o, 'id kind label status schedule')
      fields(o.schedule, 'spec issued changes')
      fields(o.schedule.spec, 'title assigneeId cadence firstAt timeZone')
      for (const c of o.schedule.changes) fields(c, 'requestId action')
      continue
    }
    fields(o, 'id kind label status receipt')
    requireThat(o.kind === 'external' && ['checking', 'confirmed'].includes(o.status), '只允许历史外部回执')
  }
  for (const c of source.closedItems ?? []) {
    fields(c, 'groupId id kind label revision action')
    requireThat(c.kind === 'task' || c.kind === 'external' || c.kind === 'periodic'
      && c.groupId === source.groupId && ['preserve', 'stop'].includes(c.action)
      && source.obligations.some(o => o.schedule && o.id === c.id && o.status === 'closed' && o.label === c.label),
    '禁止携带旧授权')
  }
  const snapshot = exportSnapshot(source)
  const reviewPolicy = verifyPlanReview(snapshot)
  for (const items of [snapshot.tasks, snapshot.plans, snapshot.goals, snapshot.disputes, snapshot.obligations]) unique(items)
  const plans = new Map(snapshot.plans.map(plan => [plan.id, plan]))
  const taskIds = new Set(snapshot.tasks.map(t => t.id))
  for (const plan of snapshot.plans) {
    fields(plan, 'id title authorId publishedAt goalVersion status taskIds steps')
    requireThat(['published', 'review', 'retired'].includes(plan.status)
      && (plan.authorId === local.ownerId || plan.authorId === local.adminId), '计划发布方或状态无效')
    requireThat(plan.taskIds.length === plan.steps.length && plan.taskIds.every(id => taskIds.has(id)), '计划任务缺失')
    for (const step of plan.steps) {
      fields(step, 'id title assigneeId dependsOn dueAt criteria materials formal origin')
      if (step.origin) fields(step.origin, 'messageId partId')
    }
  }
  for (const task of snapshot.tasks) {
    const plan = plans.get(task.planId)
    requireThat(plan, '原计划缺失')
    validTask(task, plan, snapshot)
    // Re-evaluate the recipient and authorizations in the new roster, even if
    // the old side saw an assigned task. Never reactivate an in-flight ticket.
    if (task.status === 'assigned') task.status = 'waiting'
    if (reviewPolicy === undefined && local.reviewPlans && !source.reviewPlans && ['waiting', 'paused'].includes(task.status)) {
      plan.status = 'review'
    }
  }
  checkDependencies(snapshot.tasks)
  snapshot.events.forEach((e, index) => {
    fields(e, 'seq groupId actorId at kind text taskId ref')
    requireThat(e.seq === index + 1 && e.groupId === snapshot.groupId, '群历史断档或来源不符')
  })
  verifyDecisions(snapshot)
  verifySchedules(snapshot)
  if (expectedLocal !== undefined) {
    checkContinuation(expectedLocal, snapshot)
    // Keep local policy and outstanding private records. Never revive an old
    // countdown or grant a collaborator access on the strength of a returned packet.
    snapshot.requests = local.requests
    snapshot.needsReview = local.needsReview
    snapshot.invitations = local.invitations.map(i => {
      const task = snapshot.tasks.find(t => t.id === i.taskId)
      const previous = local.tasks.find(t => t.id === i.taskId)
      if (!task || ['accepted', 'cancelled'].includes(task.status) || snapshot.status === 'closed') {
        return { ...i, status: 'ended' }
      }
      if (i.status === 'joined' && (task.assigneeId !== i.candidate.id || previous?.attempt !== task.attempt ||
        snapshot.goalVersion !== i.goalVersion)) return { ...i, status: 'ended' }
      return i.status === 'proposed' ? { ...i, status: 'held', approved: false } : i
    })
    for (const obligation of local.obligations) {
      if (obligation.kind !== 'external' && !obligation.schedule) {
        requireThat(!snapshot.obligations.some(o => o.id === obligation.id), '本地授权与外部回执编号冲突')
        if (snapshot.status === 'closed') obligation.status = 'closed'
        snapshot.obligations.push(obligation)
      }
    }
  }
  snapshot.members = local.members
  if (expectedLocal) {
    snapshot.members = snapshot.members.filter(m => m.kind !== 'agent' || m.ownerId === local.ownerId
      || snapshot.invitations.some(i => i.status === 'joined' && i.candidate.id === m.id))
  }
  snapshot.name = local.name
  snapshot.editors = local.editors
  snapshot.memoryRevisions = local.memoryRevisions
  snapshot.reviewPlans = reviewPolicy ?? (expectedLocal ? local.reviewPlans : local.reviewPlans || source.reviewPlans)
  snapshot.lastReview = now
  return snapshot
}
