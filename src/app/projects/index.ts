import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import {
  checkAccess, dispatcher, executor, fingerprint, getTask, insertMember,
  invitationFor, member, owner, rankCandidates, ready, refresh, required, requireThat,
} from './rules.ts'
import { checkApproval, endInvitation, publish, retire, retireLocal, revise, updateTask, validateSubmission, type Change } from './plan.ts'
import { assignRequest, consider, latestSupplement, pendingQuestion, propose, receive, review } from './review.ts'
import { closeGroup, closeItems, compareChecklist, decideGoal, proposeGoal, type Decision } from './lifecycle.ts'
import { checkBinding, checkContinuation, exportSnapshot, importSnapshot } from './handoff.ts'
import { partnerCandidate, recheckPartner } from './partner.ts'
import { changeSchedule } from './schedules.ts'
import type {
  Candidate, CloseItem, Dispute, GoalChange, InvitationSpec, Member, NewGroup, Obligation,
  PartnerGrant, PartnerResult, PlanInput, ProjectEvent, ProjectGroup, ProjectMessage, ProjectOptions, ProjectTask, ScheduleChange, Submission, SupplementCheck,
} from './types.ts'

export type * from './types.ts'
export { affectedTasks } from './rules.ts'
export { deadlineRiskDue, latestSupplement, pendingQuestion, periodicReviewDue } from './review.ts'
export type { Decision } from './lifecycle.ts'
export { scheduleOnHold, schedulePeriod, scheduleStatus, verifySchedules } from './schedules.ts'
export * from './remote.ts'

const groups = 'app.projects.groups'
const identities = 'app.projects.identities'
const imports = 'app.projects.imports'
const privateStops = 'app.projects.localStops'

function privateImpact(c: Pick<Change, 'emit'>, task: ProjectTask) {
  c.emit('impact', task.assigneeId, '@管理员 我暂停「' + task.title + '」会影响哪些工作？是否需群主确认？', task.id)
}

/**
 * Trusted local scheduler. Bind actor ids at the authenticated application boundary.
 * Group snapshots contain private administration data. Forward only authorized event
 * fields, never the full snapshot, to the underlying conversation.
 */
export class ProjectService {
  readonly #store: Store
  readonly #options: ProjectOptions
  readonly #now: () => number

  constructor(store: Store, options: ProjectOptions = {}) {
    for (const ms of [options.followupMs, options.reviewMs, options.invitationMs, options.warnBeforeMs]) {
      requireThat(ms === undefined || (Number.isSafeInteger(ms) && ms >= 0), '计时参数须为非负整数')
    }
    this.#store = store
    this.#options = options
    this.#now = options.now ?? Date.now
  }

  #load(id: string): ProjectGroup {
    const group = this.#store.get<ProjectGroup>(groups, id)
    requireThat(group, '项目群不存在')
    this.#localHolds(group)
    return group
  }

  // A private instruction can reach the executor while its project scheduler
  // is offline. Hold just this worker locally, without impersonating the scheduler
  // or sending any part of the private message into project history.
  #localHolds(group: ProjectGroup) {
    const held = this.#store.get<string[]>(privateStops, group.groupId) ?? []
    for (const id of held) {
      const task = getTask(group, id)
      if (task.status === 'paused') continue
      requireThat(['assigned', 'waiting', 'running'].includes(task.status), '需核实本机停工记录')
      task.pause = { by: group.ownerId, private: true, authorizedRelay: false }
      task.status = 'paused'
      task.attempt++
    }
  }

  #notifyHolds(c: Change) {
    const held = this.#store.get<string[]>(privateStops, c.group.groupId)
    if (!held) return
    for (const id of held) privateImpact(c, getTask(c.group, id))
    this.#store.delete(privateStops, c.group.groupId)
  }

  #schedule(id: string) {
    requireThat(!this.#options.canSchedule || this.#options.canSchedule(id) === true, '调度端离线或控制记录未核实')
  }

  // Once a directory has identified an external agent, omitting its owner on a
  // later local add cannot silently turn it into the project owner's agent.
  #identity(person: Member, ownerId: string) {
    const binding = person.kind === 'human' ? 'human' : 'agent:' + (person.ownerId ?? ownerId)
    const previous = this.#store.get<string>(identities, person.id)
    requireThat(!previous || previous === binding, '成员身份与已有绑定不符')
    if (!previous) this.#store.set(identities, person.id, binding)
  }

  #context(group: ProjectGroup, root: ProjectGroup, now: number): Change {
    return {
      group, root, now, options: this.#options,
      emit(kind, actorId, text, taskId, ref) {
        group.events.push({ seq: group.events.length + 1, groupId: group.groupId,
          actorId, at: now, kind, text, ...(taskId && { taskId }), ...(ref && { ref }) })
      },
    }
  }

  #change<T>(id: string, apply: (c: Change) => T, mode: 'normal' | 'control' | 'receipt' | 'review' = 'normal'): T {
    return this.#store.transaction(() => {
      const group = this.#load(id)
      const root = group.parentId ? this.#load(group.parentId) : group
      this.#schedule(root.groupId)
      if (mode !== 'receipt') requireThat(group.status !== 'closed' && root.status !== 'closed', '项目已结项')
      if (mode === 'normal' || mode === 'review') {
        requireThat(group.status === 'active' && root.status === 'active', '项目未运行')
      }
      const now = this.#now()
      const before = mode === 'review' ? JSON.stringify(group) : undefined
      refresh(group, root, this.#options, now, true)
      const context = this.#context(group, root, now)
      if (mode !== 'review') this.#notifyHolds(context)
      const result = apply(context)
      refresh(group, root, this.#options, now, true)
      if (before === undefined || before !== JSON.stringify(group)) this.#store.set(groups, id, group)
      return result
    })
  }

  createGroup(input: NewGroup): ProjectGroup {
    return this.#store.transaction(() => {
      const groupId = required(input.groupId ?? randomUUID())
      const parent = input.parentId ? this.#load(input.parentId) : undefined
      const ownerId = required(input.ownerId)
      const creatorId = input.creatorId ?? ownerId
      this.#schedule(parent?.projectId ?? groupId)
      requireThat(!this.#store.get(groups, groupId), '群编号已存在')
      if (parent) {
        requireThat(!parent.parentId && parent.status === 'active', '不允许第三层群或停用项目')
        owner(parent, ownerId)
        member(parent, creatorId)
        requireThat(creatorId === ownerId || this.#options.canCreateSubgroup?.(parent, creatorId) === true,
          '尚无建群授权')
      } else requireThat(creatorId === ownerId, '新建项目需要真人群主')
      const now = this.#now()
      const group: ProjectGroup = {
        groupId, ownerId, adminId: required(input.adminId ?? 'manager-' + randomUUID()), projectId: parent?.groupId ?? groupId,
        ...(parent && { parentId: parent.groupId }), name: required(input.name, '群名'),
        goal: required(input.goal, '目标'), goalVersion: 1, status: 'active',
        reviewPlans: input.reviewPlans ?? parent?.reviewPlans ?? false,
        members: [{ id: ownerId, name: ownerId, kind: 'human' }],
        plans: [], tasks: [], editors: [], invitations: [], memoryRevisions: [], disputes: [], goals: [],
        events: [], requests: [], obligations: [], lastReview: now, needsReview: false,
      }
      for (const m of input.members ?? []) insertMember(group, m)
      for (const person of group.members) this.#identity(person, ownerId)
      requireThat(!this.#store.get(identities, group.adminId), '管理员编号已被占用')
      this.#store.set(identities, group.adminId, 'manager:' + groupId)
      const bound = this.#options.bindAdmin?.(group)
      requireThat(!this.#options.bindAdmin || bound === true, '管理岗位绑定失败')
      this.#context(group, parent ?? group, now).emit('created', creatorId, '本群已配备独立 AI 管理员。')
      this.#store.set(groups, groupId, group)
      return group
    })
  }

  getGroup(groupId: string): ProjectGroup {
    const group = this.#load(groupId)
    refresh(group, group.parentId ? this.#load(group.parentId) : group, this.#options, this.#now())
    return group
  }

  listGroups() {
    return this.#store.list<ProjectGroup>(groups).map(g => {
      this.#localHolds(g)
      refresh(g, g.parentId ? this.#load(g.parentId) : g, this.#options, this.#now())
      return g
    })
  }

  exportGroup(groupId: string, ownerId: string): ProjectGroup {
    const group = this.#load(groupId)
    owner(group, ownerId)
    return exportSnapshot(group)
  }

  importGroup(groupId: string, ownerId: string, source: ProjectGroup, expectedLocal?: ProjectGroup,
    acknowledged?: ProjectGroup): void {
    this.#store.transaction(() => {
      const local = this.#load(groupId)
      owner(local, ownerId)
      checkBinding(local, source)
      if (acknowledged) {
        requireThat(expectedLocal, '缺少本机进度')
        checkBinding(local, acknowledged)
        checkContinuation(acknowledged, expectedLocal)
      }
      this.#schedule(local.projectId)
      const incoming = fingerprint(source)
      const prior = this.#store.get<{ incoming: string; applied: string }>(imports, groupId)
      if (expectedLocal !== undefined) {
        requireThat(!this.#store.get(privateStops, groupId), '请先处理本地停工')
        requireThat(fingerprint(exportSnapshot(local)) === fingerprint(expectedLocal),
          '本地工作已偏离上次移交点，不可覆盖')
      } else if (prior) {
        requireThat(prior.incoming === incoming && prior.applied === fingerprint(local), '交接记录或本地工作已变化')
        return
      }
      const now = this.#now()
      const group = importSnapshot(local, source, now, acknowledged ?? expectedLocal)
      for (const task of group.tasks) {
        const records = [...(task.partnerHistory ?? []), ...(task.partner ? [task.partner] : [])]
        for (const record of records) {
          this.#identity({ id: record.agentId, name: record.agentId, ownerId: record.ownerId, kind: 'agent' }, group.ownerId)
        }
      }
      const root = group.parentId ? this.#load(group.parentId) : group
      refresh(group, root, this.#options, now, true)
      this.#store.set(groups, groupId, group)
      this.#store.set(imports, groupId, { incoming, applied: fingerprint(group) })
    })
  }

  addMember(groupId: string, actor: string, person: Member) {
    return this.#change(groupId, ({ group }) => {
      owner(group, actor)
      insertMember(group, person)
      this.#identity(person, group.ownerId)
      return member(group, person.id)
    })
  }

  publishPlan(groupId: string, actor: string, input: PlanInput) {
    return this.#change(groupId, c => publish(c, actor, input))
  }

  setPlanReview(groupId: string, actor: string, enabled: boolean) {
    return this.#change(groupId, ({ group, emit }) => {
      owner(group, actor)
      requireThat(!group.parentId && typeof enabled === 'boolean', '请在项目大群设置计划审批')
      if (group.reviewPlans === enabled) return
      group.reviewPlans = enabled
      emit('plan-review', actor, enabled ? '本大群的新计划须经群主批准。' : '本大群的新计划直接派发，待批计划仍须单独处理。',
        undefined, enabled ? 'on' : 'off')
    })
  }

  approvePlan(groupId: string, planId: string, actor: string) {
    return this.#change(groupId, ({ group, emit }) => {
      owner(group, actor)
      const plan = group.plans.find(p => p.id === planId)
      requireThat(plan && plan.status !== 'retired' && plan.goalVersion === group.goalVersion, '计划已失效')
      if (plan.status === 'review') {
        plan.status = 'published'
        emit('plan-approved', actor, '计划已通过审批。', undefined, plan.id)
      }
      return plan
    })
  }

  rejectPlan(groupId: string, planId: string, actor: string) {
    return this.#change(groupId, c => {
      const { group, emit } = c
      owner(group, actor)
      const plan = group.plans.find(p => p.id === planId)
      requireThat(plan?.status === 'review', '计划已处理，请刷新核对')
      const tasks = plan.taskIds.map(id => getTask(group, id)).filter(task => task.status !== 'cancelled')
      requireThat(tasks.every(t => ['waiting', 'paused'].includes(t.status) && !t.submission && !t.accepted),
        '计划中已有执行或验收记录，请核对原安排')
      for (const task of tasks) retire(c, task)
      plan.status = 'retired'
      emit('plan-rejected', actor, '群主已拒绝计划并撤销 ' + tasks.length + ' 项待批工作。', undefined, plan.id)
      return tasks
    })
  }

  assignTask(groupId: string, taskId: string, actor: string, assigneeId: string) {
    return this.#change(groupId, c => {
      const { group, emit } = c
      dispatcher(group, actor)
      const task = getTask(group, taskId)
      requireThat(!task.assigneeId && task.status === 'waiting' && !task.pause, '任务已有安排或不可派发')
      const person = member(group, assigneeId)
      requireThat(person.kind === 'human' || person.ownerId === group.ownerId, '外部人选须核对本次任务授权')
      for (const invitation of group.invitations) {
        if (invitation.taskId === task.id && ['proposed', 'held'].includes(invitation.status)) endInvitation(c, invitation.id)
      }
      task.assigneeId = person.id
      emit('assigned', actor, task.title + ' 由' + person.name + '负责。', task.id)
      return task
    })
  }

  claimTask(groupId: string, taskId: string, actor: string) {
    return this.#change(groupId, ({ group, now, emit }) => {
      const task = getTask(group, taskId)
      executor(task, actor, task.attempt)
      ready(task)
      requireThat(task.status === 'assigned', '工作未就绪或已认领')
      task.status = 'running'
      updateTask(task, now)
      emit('claimed', actor, '已接手' + task.title, taskId)
      return task
    })
  }

  reportProgress(groupId: string, taskId: string, actor: string, summary: string, attempt?: number) {
    return this.#change(groupId, ({ group, now, emit }) => {
      const task = getTask(group, taskId)
      executor(task, actor, attempt)
      ready(task)
      requireThat(task.status === 'running', '工作未运行')
      updateTask(task, now)
      emit('progress', actor, required(summary, '进展'), taskId)
      return task
    })
  }

  submitTask(groupId: string, taskId: string, actor: string, submission: Submission, attempt?: number) {
    return this.#change(groupId, ({ group, now, emit }) => {
      const task = getTask(group, taskId)
      executor(task, actor, attempt)
      if (task.submission && fingerprint(task.submission) === fingerprint(submission)) return task
      ready(task)
      requireThat(task.status === 'running', '当前执行者未运行')
      validateSubmission(task, submission)
      task.submission = structuredClone(submission)
      task.status = 'submitted'
      updateTask(task, now)
      emit('submitted', actor, task.title + ' 已提交候选，等待验收。', taskId, submission.version)
      return task
    })
  }

  requestRevision(groupId: string, taskId: string, actor: string, reason: string) {
    return this.#change(groupId, c => revise(c, actor, taskId, reason))
  }

  /** Keep the obsolete candidate and its original inputs intact for handoff and audit. */
  retireCandidate(groupId: string, taskId: string, actor: string, version: string): ProjectTask {
    return this.#change(groupId, c => retireLocal(c, taskId, actor, { version }))
  }

  /** The scheduler stops the worker first. A later pause must carry a new attempt. */
  retirePaused(groupId: string, taskId: string, actor: string, attempt: number): ProjectTask {
    return this.#change(groupId, c => retireLocal(c, taskId, actor, { attempt }))
  }

  /** Host has verified the signed reply against its original request and fetched a live grant. */
  receivePartnerResult(groupId: string, actor: string, input: PartnerResult): ProjectTask {
    return this.#change(groupId, c => {
      const task = partnerCandidate(c, actor, input)
      this.#identity({ id: input.grant.agentId, ownerId: input.grant.ownerId, kind: 'agent', name: input.agentName }, c.group.ownerId)
      return task
    })
  }

  acceptTask(groupId: string, taskId: string, actor: string, version: string, evidence: string, grant?: PartnerGrant) {
    return this.#acceptTask(groupId, taskId, actor, version, evidence, grant, false)
  }

  /** Internal only. The host has just verified this group's manager response
   * and, for an external candidate, fetched the current collaboration grant. */
  acceptReviewedTask(groupId: string, taskId: string, actor: string, version: string, evidence: string, grant?: PartnerGrant) {
    return this.#acceptTask(groupId, taskId, actor, version, evidence, grant, true)
  }

  #acceptTask(groupId: string, taskId: string, actor: string, version: string, evidence: string,
    grant: PartnerGrant | undefined, reviewed: boolean) {
    return this.#change(groupId, c => {
      const { group, emit, options } = c
      const task = getTask(group, taskId)
      if (reviewed) requireThat(actor === group.adminId, '仅本群管理员可确认审查结果')
      else if (task.partner) owner(group, actor)
      else checkApproval(group, actor, task, options)
      requireThat(version && task.submission?.version === version, '候选版本不符')
      if (task.partner && (reviewed || task.status !== 'accepted')) recheckPartner(c, task, grant)
      if (task.status === 'accepted') {
        requireThat(!reviewed || task.accepted?.reviewerId === actor && task.accepted.evidence === evidence,
          '原验收人或依据不符')
        return task
      }
      ready(task)
      requireThat(task.status === 'submitted', '缺少待验收成果')
      task.accepted = { reviewerId: actor, version, evidence: required(evidence, '验收依据') }
      task.status = 'accepted'
      emit('accepted', actor, actor === group.adminId ? '群管理员已验收「' + task.title + '」。' : task.title + ' 已验收。',
        taskId, version)
      if (task.partner) endInvitation(c, task.partner.grantId)
      else {
        const invitation = invitationFor(group, task)
        if (invitation?.temporary) endInvitation(c, invitation.id)
      }
      return task
    })
  }

  /** Content eligibility only. Workspace authority and version checks still run before the actual write. */
  assertDelivery(groupId: string, taskId: string, actor: string, version: string) {
    const group = this.getGroup(groupId)
    this.#schedule(group.projectId)
    owner(group, actor)
    const task = getTask(group, taskId)
    ready(task)
    requireThat(task.status === 'accepted' && task.accepted?.version === version, '当前版本尚未验收')
    requireThat(!task.deliveryReceipt, '该版本已交付，修改请创建修订')
    return task
  }

  recordDelivery(groupId: string, taskId: string, actor: string, version: string, receipt: string) {
    return this.#change(groupId, ({ group, emit }) => {
      owner(group, actor)
      const task = getTask(group, taskId)
      required(receipt, '交付回执')
      if (task.deliveryReceipt === receipt && task.accepted?.version === version) return task
      this.assertDelivery(groupId, taskId, actor, version)
      task.deliveryReceipt = receipt
      emit('delivered', actor, task.title + ' 已正式交付。', taskId, receipt)
      return task
    })
  }

  pauseTask(groupId: string, taskId: string, actor: string, fromPrivate = false) {
    if (fromPrivate && this.#options.canSchedule && this.#options.canSchedule(this.#load(groupId).projectId) !== true) {
      return this.#store.transaction(() => {
        const group = this.#load(groupId)
        owner(group, actor)
        const task = getTask(group, taskId)
        if (task.pause) return task
        requireThat(group.status !== 'closed' && task.assigneeId &&
          ['assigned', 'running', 'waiting'].includes(task.status), '没有可就地暂停的任务')
        const held = this.#store.get<string[]>(privateStops, groupId) ?? []
        this.#store.set(privateStops, groupId, [...held, taskId])
        return getTask(this.#load(groupId), taskId)
      })
    }
    return this.#change(groupId, ({ group, emit }) => {
      const task = getTask(group, taskId)
      if (fromPrivate || actor !== task.assigneeId) owner(group, actor)
      if (task.pause) return task
      requireThat(['assigned', 'running', 'waiting'].includes(task.status), '不能暂停已提交或终止的任务')
      task.pause = { by: actor, private: fromPrivate, authorizedRelay: false }
      task.status = 'paused'
      task.attempt++
      if (fromPrivate) {
        requireThat(task.assigneeId, '尚无执行者')
        privateImpact({ emit }, task)
      } else emit('paused', actor, task.title + ' 已暂停。', taskId)
      return task
    }, 'control')
  }

  relayPause(groupId: string, taskId: string, actor: string) {
    return this.#change(groupId, ({ group, emit }) => {
      owner(group, actor)
      const task = getTask(group, taskId)
      requireThat(task.pause?.private, '没有待转达的暂停')
      if (!task.pause.authorizedRelay) {
        task.pause.authorizedRelay = true
        emit('pause-relay', task.assigneeId, '经群主同意转达，暂停「' + task.title + '」。', task.id)
      }
      return task
    }, 'control')
  }

  resumeTask(groupId: string, taskId: string, actor: string) {
    return this.#change(groupId, ({ group, emit }) => {
      const task = getTask(group, taskId)
      requireThat(task.status === 'paused' && task.pause, '任务未暂停')
      if (actor !== task.pause.by) owner(group, actor)
      delete task.pause
      task.status = 'waiting'
      emit('resumed', actor, task.title + ' 已解除主动暂停。', taskId)
      return task
    })
  }

  markUnavailable(groupId: string, taskId: string, actor: string, reason: string, attempt?: number) {
    return this.#change(groupId, ({ group, emit }) => {
      const task = getTask(group, taskId)
      requireThat(['assigned', 'running'].includes(task.status), '不可用此方式中断任务')
      if (actor === task.assigneeId) executor(task, actor, attempt)
      else {
        dispatcher(group, actor)
        requireThat(task.nudgedAt !== undefined, '需先查证并催问')
      }
      task.unavailable = required(reason, '无法继续的原因')
      emit('unavailable', actor, task.title + ' 无法继续，等待原派工方处理。', task.id)
      return task
    })
  }

  reassign(groupId: string, taskId: string, actor: string, next: string) {
    return this.#change(groupId, c => {
      const { group, emit } = c
      const task = getTask(group, taskId)
      requireThat(actor === group.ownerId || actor === task.dispatcherId, '需原派工方处理')
      requireThat(!task.pause && !!task.unavailable && !task.submission && task.status !== 'cancelled', '执行者仍可工作或已暂停')
      requireThat(next !== task.assigneeId && next !== group.adminId, '替代人选无效')
      const prior = invitationFor(group, task)
      if (prior?.temporary) endInvitation(c, prior.id)
      task.previousAssignees.push(task.assigneeId)
      task.assigneeId = required(next)
      delete task.unavailable
      task.attempt++
      task.status = 'waiting'
      updateTask(task, c.now)
      emit('reassigned', actor, '原执行资格已收回，重新核对人选与授权。', task.id)
      return task
    })
  }

  receiveMessage(groupId: string, message: ProjectMessage) {
    return this.#change(groupId, c => receive(c, message))
  }

  /** Attach the confirmed post only to the exact clarification that generated it. */
  recordQuestionPost(groupId: string, seq: number, postId: string) {
    this.#change(groupId, ({ group }) => {
      const event = group.events[seq - 1]
      if (event?.kind !== 'clarify' || event.actorId !== group.adminId) return
      const request = group.requests.find(r => event.ref === JSON.stringify([r.messageId, r.part.id]))
      if (request?.status !== 'clarifying' || request.questionAt !== event.at || request.questionMessageId) return
      request.questionMessageId = required(postId)
    }, 'receipt')
  }

  /** An owner's supplement is neither a third-party answer nor an assignment. */
  supplement(groupId: string, messageId: string, actor: string, reply: { id: string, text: string }, optOut: boolean) {
    this.#change(groupId, ({ group }) => {
      owner(group, actor)
      const request = group.requests.find(r => r.messageId === messageId && r.part.id === 'open')
      requireThat(request && request.authorId === actor &&
        (request.status === 'open' || request.status === 'clarifying'), '没有待澄清的本人问题')
      if (group.requests.some(r => r.messageId === reply.id || r.supplements?.some(s => s.messageId === reply.id))) return
      ;(request.supplements ??= []).push({ messageId: required(reply.id), text: required(reply.text) })
      if (optOut) request.followUpOptOut = true
      group.needsReview = true
    })
  }

  /** Without a signed reply target, retain a notice only. Do not infer which request or goal changed. */
  noteCorrection(groupId: string, actor: string, messageId: string) {
    this.#change(groupId, ({ group, emit }) => {
      owner(group, actor)
      if (group.events.some(e => e.kind === 'correction' && e.ref === messageId) ||
        !group.requests.some(r => r.authorId === actor && !r.followUpOptOut &&
          (r.status === 'open' || r.status === 'clarifying'))) return
      emit('correction', actor, '群主提出纠正，请核对原问题。', undefined, required(messageId))
      group.needsReview = true
    })
  }

  /** An uncertain publication retries only the same operation, no sooner than the next review period. */
  reserveQuestion(groupId: string, through: string) {
    return this.#change(groupId, ({ group, now, options }) => {
      const item = group.requests.find(r => latestSupplement(group, r)?.messageId === through)
      const check = item && pendingQuestion(group, item, now)
      if (!check) return
      check.retryAt = now + (options.reviewMs ?? 600_000)
      return check.focus
    })
  }

  recordSupplementPost(groupId: string, through: string, postId: string) {
    this.#change(groupId, ({ group }) => {
      const item = group.requests.find(r => latestSupplement(group, r)?.messageId === through)
      const check = item?.supplementChecks?.at(-1)
      if (check?.through !== through || check.postId || check.retryAt === undefined) return
      check.postId = required(postId)
      delete check.retryAt
    }, 'receipt')
  }

  clarify(groupId: string, messageId: string, partId: string, actor: string, title: string, assigneeId: string) {
    return this.#change(groupId, c => {
      const request = c.group.requests.find(r => r.messageId === messageId && r.part.id === partId)
      requireThat(request, '未找到原问题')
      return assignRequest(c, request, actor, title, assigneeId)
    })
  }

  markAnswered(groupId: string, messageId: string, partId: string, respondent: string, replyId: string) {
    return this.#change(groupId, ({ group, emit }) => {
      const request = group.requests.find(r => r.messageId === messageId && r.part.id === partId)
      requireThat(request, '未找到原问题')
      member(group, respondent)
      requireThat(respondent !== request.authorId && respondent !== group.adminId
        && (!request.part.assigneeId || respondent === request.part.assigneeId), '非有效的定向回复')
      if (request.status === 'assigned' || request.status === 'answered') return
      request.status = 'answered'
      emit('answered', respondent, '问题已有答复。', undefined, required(replyId))
    })
  }

  /** Called by the local scheduler after its control and chat cursors are caught up. */
  review(groupId: string, checks?: ReadonlyMap<string, SupplementCheck['focus']>) {
    return this.#change(groupId, c => {
      const start = c.group.events.length
      this.#notifyHolds(c)
      review(c, checks)
      return c.group.events.slice(start)
    }, 'review')
  }

  /** The host controls lifetime. One timer serves every administrator on this device. */
  startReviews(options: {
    intervalMs?: number
    onEvents: (events: ProjectEvent[]) => unknown
    onError: (error: unknown, groupId?: string) => void
  }) {
    const interval = options.intervalMs ?? 30_000
    requireThat(Number.isSafeInteger(interval) && interval > 0 && interval <= 2_147_483_647, '定时巡查间隔无效')
    const tick = () => {
      try {
        const all = this.#store.list<ProjectGroup>(groups)
        const active = new Set(all.filter(g => !g.parentId && g.status === 'active').map(g => g.groupId))
        for (const group of all) {
          if (!active.has(group.projectId) || group.status !== 'active') continue
          try {
            if (this.#options.canSchedule && !this.#options.canSchedule(group.projectId)) continue
            if (!group.needsReview && !group.requests.some(r => r.status === 'open' && !r.followUpOptOut)
              && !group.tasks.some(t => !['accepted', 'cancelled'].includes(t.status) || (t.formal && !t.deliveryReceipt))
              && !group.invitations.some(i => i.status === 'proposed')) continue
            const events = this.review(group.groupId)
            if (events.length) {
              void Promise.resolve(options.onEvents(events)).catch(error => options.onError(error, group.groupId))
            }
          } catch (error) {
            options.onError(error, group.groupId)
          }
        }
      } catch (error) {
        options.onError(error)
      }
    }
    const timer = setInterval(tick, interval)
    timer.unref()
    tick()
    return () => clearInterval(timer)
  }

  candidates(groupId: string, people: Candidate[]) {
    return rankCandidates(this.getGroup(groupId), people)
  }

  recommendHelper(groupId: string, taskId: string, actor: string, attempt: number, candidate: Member) {
    return this.#change(groupId, ({ group, emit }) => {
      const task = getTask(group, taskId)
      executor(task, actor, attempt)
      ready(task)
      requireThat(task.status === 'running', '只有当前执行者可提出助手建议')
      required(candidate.id)
      required(candidate.name)
      emit('helper-suggested', actor, '建议原派工方核实' + candidate.name + '的协作授权。', taskId, candidate.id)
    })
  }

  proposeInvitation(groupId: string, actor: string, input: InvitationSpec) {
    return this.#change(groupId, c => {
      const invitation = propose(c, actor, input)
      this.#identity(invitation.candidate, c.group.ownerId)
      return invitation
    })
  }

  invitationPublished(groupId: string, id: string, visibleAt?: number) {
    return this.#change(groupId, c => {
      const invite = c.group.invitations.find(i => i.id === id)
      requireThat(invite, '邀请不存在')
      const at = visibleAt ?? c.now
      requireThat(Number.isFinite(at) && at <= c.now, '可见时间无效')
      if (invite.publishedAt === undefined) {
        invite.publishedAt = at
        invite.missing = ['等待群内意见']
      }
      return consider(c, invite)
    })
  }

  decideInvitation(groupId: string, id: string, actor: string, decision: 'approve' | 'hold' | 'reject') {
    return this.#change(groupId, c => {
      const { group } = c
      owner(group, actor)
      const invite = group.invitations.find(i => i.id === id)
      requireThat(invite && ['proposed', 'held'].includes(invite.status), '邀请已结束')
      requireThat(['approve', 'hold', 'reject'].includes(decision), '无效决定')
      invite.status = decision === 'approve' ? 'proposed' : decision === 'hold' ? 'held' : 'rejected'
      invite.approved = decision === 'approve'
      return consider(c, invite)
    })
  }

  revokeInvitation(groupId: string, id: string, actor: string) {
    return this.#change(groupId, c => {
      owner(c.group, actor)
      endInvitation(c, id)
    }, 'control')
  }

  setMemoryRevisions(groupId: string, actor: string, revisionIds: string[]) {
    return this.#change(groupId, ({ group }) => {
      owner(group, actor)
      group.memoryRevisions = [...new Set(revisionIds.map(id => required(id)))]
    }, 'control')
  }

  historyReferences(groupId: string, actor: string): string[] {
    const group = this.getGroup(groupId)
    this.#schedule(group.projectId)
    const person = member(group, actor)
    if (person.kind === 'agent' && person.ownerId !== group.ownerId) {
      const root = group.parentId ? this.getGroup(group.parentId) : group
      const eligible = group.invitations.some(i => i.status === 'joined' && i.candidate.id === actor &&
        checkAccess(group, root, i, getTask(group, i.taskId), this.#options, this.#now()).missing.length === 0)
      requireThat(eligible, '群记忆披露权限不足')
    }
    return group.memoryRevisions.slice()
  }

  /** Only references outside this method. No raw files, credentials, or transitive grants. */
  workPermit(groupId: string, taskId: string, actor: string, attempt: number) {
    const group = this.getGroup(groupId)
    this.#schedule(group.projectId)
    const task = getTask(group, taskId)
    executor(task, actor, attempt)
    ready(task)
    requireThat(task.status === 'running', '工作未运行')
    const invitation = invitationFor(group, task)
    const result = { groupId, taskId, attempt, assigneeId: actor, materials: task.materials.slice() }
    if (!invitation) return { ...result, payment: undefined }
    const root = group.parentId ? this.getGroup(group.parentId) : group
    const { missing, permit } = checkAccess(group, root, invitation, task, this.#options, this.#now())
    requireThat(!missing.length && permit?.payment, '重新核对协作与付款授权')
    return { ...result, payment: { payerId: permit.payment.payerId, modelId: permit.payment.modelId } }
  }

  grantGoalEditor(groupId: string, actor: string, editorId: string, allowed = true) {
    return this.#change(groupId, ({ group }) => {
      owner(group, actor)
      requireThat(member(group, editorId).kind === 'human', '仅授权真人修改目标')
      group.editors = group.editors.filter(id => id !== editorId)
      if (allowed) group.editors.push(editorId)
    })
  }

  proposeGoal(groupId: string, actor: string, request: Pick<GoalChange, 'id' | 'goal' | 'baseVersion' | 'affected'>) {
    return this.#change(groupId, c => proposeGoal(c, actor, request))
  }

  decideGoal(groupId: string, actor: string, decision: Decision) {
    return this.#change(groupId, c => decideGoal(c, actor, decision))
  }

  reportRisk(groupId: string, taskId: string, actor: string, reason: string) {
    return this.#change(groupId, ({ group, emit, now }) => {
      const task = getTask(group, taskId)
      if (actor !== task.assigneeId) dispatcher(group, actor)
      task.riskReportedAt = now
      emit('deadline-risk', actor, '交期存在风险。' + required(reason) + '，原交付要求不变。', taskId)
    })
  }

  openDispute(groupId: string, taskId: string, actor: string, issue: string, reviewerId?: string) {
    return this.#change(groupId, ({ group, emit, options }) => {
      const task = getTask(group, taskId)
      if (actor !== group.adminId) member(group, actor)
      requireThat(task.submission && !task.deliveryReceipt && ['submitted', 'accepted'].includes(task.status), '缺少可复核候选')
      reviewerId ??= group.members.find(m => m.id !== actor && m.id !== task.assigneeId && m.id !== group.ownerId
        && options.canReview?.(group, m.id, task) === true)?.id
      if (reviewerId) {
        member(group, reviewerId)
        requireThat(actor !== reviewerId && task.assigneeId !== reviewerId
          && options.canReview?.(group, reviewerId, task) === true, '需要独立且获准的复核人')
      }
      const dispute: Dispute = {
        id: randomUUID(), taskId, version: task.submission.version, issue: required(issue),
        authorId: actor, status: reviewerId ? 'independent' : 'owner', ...(reviewerId && { reviewerId }),
      }
      group.disputes.push(dispute)
      task.status = 'submitted'
      delete task.accepted
      emit('dispute', actor, reviewerId ? '等待独立复核。' : '无可用独立复核人，请群主裁定。', task.id, dispute.id)
      return dispute
    })
  }

  reviewDispute(groupId: string, id: string, actor: string, evidence: string, resolved = false) {
    return this.#change(groupId, c => {
      const { group, emit, options } = c
      const dispute = group.disputes.find(d => d.id === id)
      requireThat(dispute?.status === 'independent' && dispute.reviewerId === actor, '非本次独立复核人')
      const task = getTask(group, dispute.taskId)
      member(group, actor)
      requireThat(task.submission?.version === dispute.version
        && options.canReview?.(group, actor, task) === true, '复核授权或版本已失效')
      dispute.review = required(evidence)
      dispute.status = resolved ? 'resolved' : 'owner'
      emit('review', actor, resolved ? '复核已有依据，请重新验收。' : '复核仍有分歧，请群主裁定。', task.id, id)
      this.#finishDisputes(c, dispute)
      return dispute
    })
  }

  #finishDisputes(c: Change, dispute: Dispute) {
    const related = c.group.disputes.filter(d => d.taskId === dispute.taskId && d.version === dispute.version)
    if (related.every(d => d.status === 'resolved') && related.some(d => d.needsRevision)) {
      revise(c, c.group.ownerId, dispute.taskId, related.filter(d => d.needsRevision).map(d => d.decision).join('。'))
    }
  }

  resolveDispute(groupId: string, id: string, actor: string, decision: string, needsRevision = true) {
    return this.#change(groupId, c => {
      const { group, emit } = c
      owner(group, actor)
      const dispute = group.disputes.find(d => d.id === id)
      requireThat(dispute?.status === 'owner', '尚未进入裁定或已裁定')
      dispute.status = 'resolved'
      dispute.needsRevision = needsRevision
      dispute.decision = required(decision)
      emit('ruling', actor, decision, dispute.taskId, id)
      this.#finishDisputes(c, dispute)
      return dispute
    })
  }

  setPaused(groupId: string, actor: string, paused: boolean) {
    return this.#change(groupId, ({ group, emit }) => {
      owner(group, actor)
      const status = paused ? 'paused' : 'active'
      if (group.status !== status) {
        group.status = status
        if (paused) {
          const affected = group.parentId ? [group] :
            [group, ...this.#store.list<ProjectGroup>(groups).filter(g => g.parentId === groupId)]
          for (const scope of affected) {
            let changed = false
            for (const task of scope.tasks) {
              if (task.status !== 'running') continue
              task.status = 'waiting'
              task.attempt++
              changed = true
            }
            if (scope !== group && changed) this.#store.set(groups, scope.groupId, scope)
          }
        }
        emit('control', actor, paused ? '调度端已受理暂停。' : '已解除项目暂停，逐项核实待办。')
      }
      return group
    }, 'control')
  }

  changeSchedule(groupId: string, actor: string, input: ScheduleChange) {
    return this.#change(groupId, context => changeSchedule(context, actor, input))
  }

  registerObligation(groupId: string, actor: string, input: Pick<Obligation, 'id' | 'kind' | 'label'>) {
    return this.#change(groupId, ({ group }) => {
      dispatcher(group, actor)
      required(input.id)
      required(input.label)
      const existing = group.obligations.find(o => o.id === input.id)
      if (existing) {
        requireThat(existing.kind === input.kind && existing.label === input.label, '未决事项编号冲突')
        return existing
      }
      const obligation: Obligation = { id: input.id, kind: input.kind, label: input.label, status: 'active' }
      group.obligations.push(obligation)
      return obligation
    })
  }

  recordReceipt(groupId: string, operationId: string, receipt: string, outcome?: 'sent' | 'completed' | 'rejected') {
    return this.#change(groupId, ({ group, emit }) => {
      const operation = group.obligations.find(o => o.id === operationId && o.kind === 'external')
      requireThat(operation, '缺少原操作')
      if (operation.receipt) {
        requireThat(operation.receipt === receipt, '原回执与当前证据冲突')
        return operation
      }
      operation.receipt = required(receipt)
      operation.status = 'confirmed'
      const message = outcome === 'sent' ? '已核实协作服务收到原群消息。'
        : outcome === 'completed' ? '已核实原外发操作已完成。'
        : outcome === 'rejected' ? '已核实原外发操作被拒绝。' : '已核实外部结果。'
      emit('receipt', group.adminId, message, undefined, operationId)
      return operation
    }, 'receipt')
  }

  closeChecklist(projectId: string, additional: CloseItem[] = []): CloseItem[] {
    const group = this.getGroup(projectId)
    requireThat(!group.parentId, '项目结项须由大群发起')
    return closeItems(this.listGroups().filter(g => g.projectId === projectId), additional)
  }

  refreshChecklist(projectId: string, confirmed: CloseItem[]) {
    return compareChecklist(this.closeChecklist(projectId), confirmed)
  }

  /** Preflight before any remote change, then repeat in the final local transaction.
   * Additional items come from the trusted adapter, never the user's confirmation. */
  verifyClose(projectId: string, actor: string, confirmed: CloseItem[], additional: CloseItem[] = []) {
    const root = this.#load(projectId)
    owner(root, actor)
    this.#schedule(root.groupId)
    requireThat(!root.parentId && root.status !== 'closed', '项目不可结项')
    const selected = this.listGroups().filter(g => g.projectId === projectId)
    const rooms = new Map(selected.map(g => [g.groupId, g]))
    for (const item of additional) {
      const group = rooms.get(item.groupId)
      requireThat(group && !group.obligations.some(o => o.id === item.id) && (
        item.kind === 'grant' && group.parentId === projectId && item.action === 'revoke' ||
        item.kind === 'external' && item.action === 'reconcile'), '结项清单有跨群或无效操作')
    }
    const current = [...closeItems(selected, additional), ...additional]
    const keys = new Set(current.map(i => JSON.stringify([i.groupId, i.kind, i.id])))
    const { matched, pending } = compareChecklist(current, confirmed)
    requireThat(keys.size === current.length && !pending.length && matched.length === confirmed.length,
      '清单有变化，请补确认')
    return { root, selected, matched }
  }

  closeProject(projectId: string, actor: string, confirmed: CloseItem[], additional: CloseItem[] = []) {
    return this.#store.transaction(() => {
      const { root, selected, matched } = this.verifyClose(projectId, actor, confirmed, additional)
      for (const group of selected) {
        group.closedItems = matched.filter(item => item.groupId === group.groupId)
        for (const item of additional) {
          if (item.groupId === group.groupId && item.kind === 'external') {
            group.obligations.push({ kind: 'external', id: item.id, label: item.label, status: 'checking' })
          }
        }
        this.#store.delete(privateStops, group.groupId)
        closeGroup(this.#context(group, root, this.#now()), actor)
        this.#store.set(groups, group.groupId, group)
      }
      return this.#load(projectId)
    })
  }
}
