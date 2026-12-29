import { randomUUID } from 'node:crypto'
import type { Collaboration, ProjectGrants } from '../../cloud/chat/types.ts'
import type { Store } from '../../kernel/store/index.ts'
import { TaskReviewer, TaskScheduler, type TaskComparison, type Ticket } from '../../harness/tasks/index.ts'
import type { Agent, Conversation, Input, ProjectView, TaskView } from '../../shared/api.ts'
import { customizationOf } from '../../shared/customization.ts'
import { deadlineRiskDue, pendingQuestion, periodicReviewDue, ProjectService, type ProjectGroup, type ProjectTask, type RequestRecord,
  type SupplementCheck } from '../projects/index.ts'
import { Workspace, digest, type Delivery } from '../workspace/index.ts'
import {
  acceptanceGrant, check, hash, planSteps, requireVersion, taskKey, text,
  type AutomationOptions, type Channel, type Detail, type ManagerAnswer, type ManagerReviewDecision, type PartnerResult, type ProjectMessageSource, type Reply, type Version,
} from './contracts.ts'
import { backUp, backupLabel, checkAbandonment, deliver, deliveryFingerprint, pendingCreate, reconcile } from './delivery.ts'
import { deliveryGrant, preauthorizeDelivery, revokeDelivery } from './delivery-grant.ts'
import { chatDeliveryExcuse, incompleteAnswer, taskOutput } from './task-output.ts'
import { TaskReplies } from './task-replies.ts'
import { TaskMilestones } from './task-flow.ts'
import { taskPlans } from './task-plans.ts'
import { confirmedItems, grantItems, releasedItems } from './closure.ts'
import { CandidateJournal, type ReviewRecord } from './candidate-journal.ts'
import { goalDecision, managerAcceptance, propose, reviewEvidence, revisionInstructions } from './governance.ts'
import { callsByName, clarification, managerGuidance, managerIntent, memberClarification, substantiveAnswer } from './manager-intent.ts'
import { progressQuestion, progressSummary, publicUpdate, type PublicStage } from './manager-progress.ts'
import { correction, questions, reviewItems, stopsQuestions } from './clarification-review.ts'
import { readScheduler, readyTasks, schedulers, trialScheduler, type SchedulerComponent } from './scheduling.ts'
import { details, docs, receipts, savedReceipts, notes, recoverModels, exportPacket, importPacket, type Stored } from './transfer.ts'
import { alreadyReleased, confirmationId, hold, previewWaits, requestedWaits, reviseWaits, satisfy, waitBasis, waitNames, waitView,
  type Kind as WaitKind } from './waits.ts'

export type { AutomationOptions, Generation, ManagerAnswer, PartnerResult, ProjectMessageSource } from './contracts.ts'
export type { SchedulerComponent } from './scheduling.ts'
export type { TaskTurn } from './contracts.ts'

const channels = 'app.automation.channels'
const announcements = 'app.automation.announcements'
const outstanding = 'app.automation.pendingDeliveries'
const closing = 'app.automation.pendingClosures'
const recoveryPauses = 'app.automation.recoveryPauses'
const progressReceipts = 'app.automation.progressReceipts'
const pendingAnswers = 'app.automation.pendingManagerAnswers'
interface RecoveryPause { attempt: number, assignee: string, run: number, at: number, pauseId: string }
const leaseMs = 300_000

type ManagerCard = Pick<Channel, 'managerId' | 'managerGeneration'>
type LocalChannel = Channel & { agentNames: string[] }
interface ManagerJob { id: string, room: LocalChannel, stop: AbortController, promise: Promise<void> }
interface PendingAnswer {
  scope: string, seq: number, text: string, generated: boolean, retryAt: number
  recipient?: { agentId:string, version:string, review?:boolean }
  cancelledPlan?: boolean
}
interface ManagerTurn { parent?: string, answer?: string, admission?: string }
type Announcement = { taskIds: string[], note: string, restrictedNote?: string }

interface Work {
  id: string
  task: ProjectTask
  ticket: Ticket
  abort: AbortController
  renewAt: number
  /** A generated draft may still be waiting for the final authority check. */
  completed?: boolean
}
interface Request {
  id: string
  action: string
  requestId: string
  key: string
  fingerprint: string
  input: Input
  /** Only an internal write may attach a delivery receipt to its original acceptance. */
  acceptance?: { key: string, fingerprint: string }
  partner?: PartnerResult
  message?: ProjectMessageSource
  // Bound to a live local model call. Never take the verdict from renderer input.
  review?: ManagerReviewDecision & { row: ReviewRecord, current: () => boolean }
}
interface PublicRequest {
  id: string
  text: string
  authorId: string
  replyTo?: string
}
export interface PublicObservation extends PublicRequest { agent: boolean }

function references(r: RequestRecord, id: unknown) {
  return typeof id === 'string' && !!id && (r.messageId === id || r.questionMessageId === id ||
    r.supplementChecks?.some(s => s.postId === id) === true ||
    r.supplements?.some(s => s.messageId === id) === true)
}

function pendingRequest(group: ProjectGroup, replyTo: unknown) {
  return group.requests.find(r => r.authorId === group.ownerId && r.part.id === 'open' &&
    (r.status === 'open' || r.status === 'clarifying') && references(r, replyTo))
}

function initialConversation(group: ProjectGroup) {
  return !group.tasks.length && !group.requests.length
}

function publicQuestion(request: RequestRecord) {
  return [request.part.text, ...(request.supplements ?? []).map(s => s.text)].join('\n')
}

interface Result {
  reply: Reply
  deliveryGrantId?: string
  reviewRound?: string
  note?: string
  publicStage?: PublicStage
  author?: string
  effect?: string
  delivery?: Delivery
  announce?: string
  finish?: ProjectTask
  stop?: string[]
  interrupted?: Work[]
}

function findTask(group: ProjectGroup, taskId: string) {
  const task = group.tasks.find(t => t.id === taskId)
  check(task, '没有找到这项工作')
  return task
}

/** A different manual revision or ruling may also have withdrawn a candidate. */
function repliesForDraft(task: ProjectTask, detail: Detail) {
  const latest = detail.replies?.at(-1)
  const context = latest?.question ?? latest?.blocked
  if (latest && (context ? context.previousVersion : latest.version) ===
    task.priorSubmissions.at(-1)?.version) return detail.replies
}

function followUpSent(task: ProjectTask, detail: Detail) {
  return task.nudgedAt !== undefined && detail.followUp?.attempt === task.attempt &&
    detail.followUp.nudgedAt === task.nudgedAt
}

function assignmentDetails(comparison: TaskComparison) {
  const { object, version, period, operation, output, range, division } = comparison
  const span = typeof range === 'object' ? '第 ' + range.first + ' 至 ' + range.last + ' 行（含首尾）' : range
  return [
    '本项计划分工', object && '处理对象　' + object, version && '对象版本　' + version,
    period && '所属期间　' + period, span && '负责范围　' + span, operation && '操作　' + operation,
    division?.role && '分工职责　' + division.role, output && '预期成果　' + output,
    division?.independentResult && '须独立提交　' + division.independentResult,
  ].filter(Boolean).join('\n')
}

function affectedByCorrections(tasks: ProjectTask[], changed: string[]) {
  const next = new Map<string, string[]>()
  const queue = new Set(changed)
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!next.has(dep)) next.set(dep, [])
      next.get(dep)!.push(task.id)
    }
  }
  for (const id of queue) for (const child of next.get(id) ?? []) queue.add(child)
  return queue
}

/**
 * Local owner-side coordinator. A group records assignment policy, TaskScheduler
 * owns attempts and accepted results, and Workspace alone commits files. The
 * three services share a Store so business and execution state advance together.
 */
export class ProjectAutomation {
  readonly #store: Store
  readonly #options: AutomationOptions
  readonly #owner: string
  readonly #projects: ProjectService
  readonly #channels = new Map<string, LocalChannel>()
  readonly #pending = new Map<string, { id: string, fingerprint: string, promise: Promise<Reply>, committed?: boolean }>()
  readonly #active = new Map<string, Work>()
  readonly #workers = new Map<Promise<void>, string>()
  readonly #journal: CandidateJournal
  readonly #flow: TaskMilestones
  readonly #candidateJobs = new Map<string, { id: string, stop: AbortController, promise: Promise<void> }>()
  readonly #taskReplies: TaskReplies
  readonly #reviews = new Map<string, Promise<void>>()
  readonly #progressQueries = new Map<string, { id: string, promise: Promise<void> }>()
  readonly #managerJobs = new Map<string, ManagerJob>()
  readonly #managerTurns = new WeakMap<LocalChannel, Map<string, ManagerTurn>>()
  readonly #clarifications = new Map<string, AbortController>()
  readonly #duplicateReviews = new Map<Promise<void>, string>()
  readonly #finishing = new Set<string>()
  readonly #frozen = new Set<string>()
  readonly #now: () => number
  #stopped = false

  constructor(store: Store, options: AutomationOptions) {
    this.#store = store
    this.#options = { ...options }
    this.#journal = new CandidateJournal(store)
    this.#flow = new TaskMilestones(store, options.onFlow)
    this.#owner = text(options.accountId, '账号')
    this.#now = options.now ?? Date.now
    this.#taskReplies = new TaskReplies(store, this.#options, this.#now)
    if (options.concurrency !== undefined) {
      check(Number.isSafeInteger(options.concurrency) && options.concurrency > 0, '并发数无效')
    }
    this.#projects = this.#projectService(this.#now)
  }

  #concurrency() {
    return this.#options.concurrency ?? customizationOf(this.#options.settings?.()).concurrency
  }

  #reviewTiming() {
    const { reviewMinutes, followUpMinutes, deadlineMinutes } = customizationOf(this.#options.settings?.())
    return { reviewMs: reviewMinutes * 60_000, followupMs: followUpMinutes * 60_000, warnBeforeMs: deadlineMinutes * 60_000 }
  }

  #projectService(now: () => number) {
    // Authorization and model calls can outlive the settings used to wake the review.
    const timing = () => this.#reviewTiming()
    return new ProjectService(this.#store, {
      now,
      get reviewMs() { return timing().reviewMs },
      get followupMs() { return timing().followupMs },
      get warnBeforeMs() { return timing().warnBeforeMs },
      canClarify: (group, request) => this.#canClarify(group.groupId, request),
      handlingRequest: this.#options.handlingRequest,
      canWork: (group, task) => task.assigneeId === this.#owner ||
        this.#channels.get(group.groupId)?.agents.includes(task.assigneeId) === true,
      canReview: (group, reviewer, task) => reviewer !== this.#owner && reviewer !== task.partner?.ownerId &&
        this.#channels.get(group.groupId)?.humans.includes(reviewer) === true,
    })
  }

  /** The host provides its authoritative roster, never a renderer-supplied one. */
  ensure(conversation: Conversation, agents: Agent[], goal?: string): void {
    const { id, ownerId, parentId } = conversation
    if (this.#stopped) return
    if (!['project', 'task'].includes(conversation.kind) || ownerId !== this.#owner ||
      conversation.asAgentId || !conversation.memberIds.includes(this.#owner)) {
      this.#clarifications.get(id)?.abort()
      this.#stopAnswers(id)
      this.#stopCandidateReviews(id)
      for (const work of this.#active.values()) {
        if (work.id === id) work.abort.abort()
      }
      this.#channels.delete(id)
      return
    }
    check(conversation.kind === 'task' ? !!parentId : !parentId, '项目层级无效')
    const { managerId } = conversation
    const managerRoleId = conversation.managerRoleId ?? managerId
    const managerGeneration = conversation.managerGeneration ?? 1
    check(Number.isSafeInteger(managerGeneration) && managerGeneration > 0 &&
      (managerGeneration === 1 ? managerRoleId === managerId : managerId && managerRoleId && managerId !== managerRoleId),
    '管理员岗位或代次无效')
    const visible = agents.filter(a => a.ownerId === this.#owner && !a.manager &&
      a.id !== managerId && a.id !== managerRoleId && conversation.agentIds.includes(a.id))
    const roster = conversation.members && new Map(conversation.members.map(m => [m.accountId, m]))
    const humans = conversation.memberIds.filter(member => member !== this.#owner &&
      (!roster || roster.has(member) && !roster.get(member)?.asAgentId))
    const members = [
      ...visible.map(({ id: agentId, name }) => ({ id: agentId, name, kind: 'agent' as const })),
      ...humans.map(id => ({ id, name: roster?.get(id)?.username ?? id,
        kind: 'human' as const })),
    ]
    // A guest represented by an agent is absent from humans, but sees messages too.
    const ownerOnly = conversation.memberIds.length === 1 &&
      !conversation.members?.some(m => m.accountId !== ownerId || m.asAgentId) &&
      conversation.agentIds.every(id => id === managerId || visible.some(agent => agent.id === id))
    const progressScope = hash([id, ownerId, managerId, managerGeneration, conversation.revision,
      conversation.memberIds, conversation.agentIds, conversation.members])
    const channel = { managerId, managerRoleId, managerGeneration, humans, ownerOnly, progressScope,
      agents: visible.map(a => a.id), agentNames: visible.map(a => a.name) }
    const prior = this.#channels.get(id)
    if (prior && hash(prior) === hash(channel)) return
    this.#clarifications.get(id)?.abort()
    this.#stopAnswers(id)
    this.#stopCandidateReviews(id)
    this.#channels.set(id, channel)
    try {
      this.#flow.transaction(() => {
        // Only the local roster tracks the current card. Switching cards must
        // leave project facts and the acknowledged handoff digest unchanged.
        const saved = this.#store.get<Partial<ManagerCard>>(channels, id)
        if (saved?.managerGeneration !== undefined) {
          check(saved.managerGeneration === managerGeneration ? saved.managerId === managerId :
            saved.managerGeneration < managerGeneration && saved.managerId !== managerId, '管理员代次已变化，请刷新本群')
        }
        if (saved?.managerGeneration !== managerGeneration) {
          this.#store.set(channels, id, { ownerId, parentId, managerId, managerGeneration })
        }
        if (!saved) {
          this.#projects.createGroup({ groupId: id, ownerId, name: conversation.title, adminId: managerRoleId,
            // Subgroups have their own collaboration grants and never inherit the main group's plan policy.
            goal: goal?.trim() || conversation.title, members, parentId, reviewPlans: false })
          return
        }
        const group = this.#projects.getGroup(id)
        check(group.ownerId === this.#owner && group.parentId === parentId &&
          (!managerRoleId || group.adminId === managerRoleId), '原项目归属或管理员已变化')
        if (group.status !== 'active') return
        for (const editor of group.editors) {
          if (!humans.includes(editor)) this.#projects.grantGoalEditor(id, this.#owner, editor, false)
        }
        for (const member of members) {
          if (!group.members.some(m => m.id === member.id && m.name === member.name)) {
            this.#projects.addMember(id, this.#owner, member)
          }
        }
        for (const task of group.tasks) {
          if (!prior && (task.status === 'assigned' || task.status === 'waiting') &&
            this.#detail(id, task.id).announcement) {
            this.#pause(id, task, '计划发布未确认，请核对群内分工后重试')
            this.#flow.record(id, task.id, 'pendingPlan')
          }
          if (task.status !== 'running') continue
          if (!channel.agents.includes(task.assigneeId) || !this.#active.has(taskKey(id, task.id))) {
            this.#interrupt(id, task, '上次执行中断或授权已变化，核实后重试')
            this.#flow.record(id, task.id, 'interrupted')
          }
        }
      })
    } catch (e) {
      if (prior) this.#channels.set(id, prior)
      else this.#channels.delete(id)
      throw e
    }
    for (const work of this.#active.values()) {
      if (work.id === id && !channel.agents.includes(work.task.assigneeId)) work.abort.abort()
    }
  }

  #channel(id: string): LocalChannel {
    const room = this.#channels.get(id)
    check(!this.#stopped && room, '当前账号不是该项目的调度方')
    return room
  }

  #currentManager(id: string, publisher: ManagerCard) {
    const current = this.#channels.get(id)
    if (!publisher.managerId || current?.managerGeneration !== publisher.managerGeneration ||
      current.managerId !== publisher.managerId) return false
    // Another window may already have committed a replacement while this
    // window still holds the previous roster and a slow model response.
    const saved = this.#store.get<ManagerCard>(channels, id)
    return saved?.managerId === publisher.managerId && saved.managerGeneration === publisher.managerGeneration
  }

  #scheduler(id: string, now = this.#now, concurrency = this.#concurrency()) {
    const channel = this.#channel(id)
    let published: Set<string> | undefined
    return new TaskScheduler(this.#store, {
      scopeId: id, now, concurrency, leaseMs,
      authorize: request => {
        const { actorId, action, task } = request
        if (action === 'accept' && actorId === channel.managerRoleId && channel.managerId &&
            this.#channels.get(id) === channel && !this.#stopped && !this.#frozen.has(id)) {
          return managerAcceptance(this.#projects.getGroup(id), request)
        }
        // Keep scheduler records for handoff, without reserving execution slots
        // or sending pending assignments to duplicate review.
        if (task && (action === 'admit' || action === 'claim' || action === 'inspect')) {
          published ??= new Set(this.#projects.getGroup(id).plans.filter(p => p.status === 'published').flatMap(p => p.taskIds))
          if (!published.has(task.id)) return false
        }
        if (action === 'review' || action === 'report') {
          return actorId === this.#owner && !this.#stopped && !this.#frozen.has(id) && this.#channels.has(id)
        }
        // A corrected downstream draft may have been cancelled before acceptance.
        // Its replacement counts once, while the original remains readable as history.
        if (action === 'inspect' && task?.status === 'CANCELLED' && this.#detail(id, task.id).successor) return false
        return actorId === this.#owner || (channel.agents.includes(actorId) && (action === 'readInput' ||
          (task?.assignee === actorId && ['admit', 'claim', 'progress', 'submit'].includes(action))))
      },
      canRelease: (task, checkpoint) => checkpoint === this.#detail(id, task.id).pauseId,
    })
  }

  #detail(id: string, taskId: string) {
    return this.#store.get<Detail>(details, taskKey(id, taskId)) ?? { history: [] }
  }
  #save(id: string, taskId: string, value: Detail) {
    this.#store.set(details, taskKey(id, taskId), value)
  }

  #saveCancelled(id: string, taskId: string, detail: Detail) {
    delete detail.goalHold
    delete detail.pauseId
    delete detail.question
    delete detail.modelBlockId
    delete detail.waits
    delete detail.waitBasis
    delete detail.initialWaitBasis
    delete detail.failure
    delete detail.announcement
    this.#save(id, taskId, detail)
  }

  /** Host only. A revision task has its own detail even if it shares a delivery history. */
  copyRetention(id: string, taskId: string) {
    const group = this.#projects.getGroup(id)
    const task = findTask(group, taskId)
    const end = task.accepted?.reviewerId === group.adminId && !task.formal
      ? group.events.find(e => e.kind === 'accepted' && e.taskId === taskId && e.ref === task.accepted?.version)
      : task.deliveryReceipt
      ? group.events.find(e => e.kind === 'delivered' && e.taskId === taskId && e.ref === task.deliveryReceipt)
      : task.status === 'cancelled' ? group.events.find(e => e.kind === 'retired' && e.taskId === taskId)
      : group.status === 'closed' ? group.events.find(e => e.kind === 'closed') : undefined
    const choice = this.#detail(id, taskId).copyRetention
    return { days: choice?.days ?? null, revision: choice?.revision ?? 0, endedAt: end?.at }
  }

  setCopyRetention(id: string, taskId: string, actorId: string, days: number | null) {
    const group = this.#projects.getGroup(id)
    const task = findTask(group, taskId)
    const detail = this.#detail(id, taskId)
    check(!this.#stopped && this.#channels.has(id) && !this.#frozen.has(id) && group.status === 'active' &&
      !task.partner && task.assigneeId === actorId && task.status !== 'cancelled' && !detail.pending &&
      (days === null ? !task.deliveryReceipt && task.accepted?.reviewerId !== group.adminId : Number.isSafeInteger(days) && days >= 0 && days <= 3650),
    '当前任务不能调整副本保留期')
    detail.copyRetention = { days, revision: (detail.copyRetention?.revision ?? 0) + 1 }
    this.#save(id, taskId, detail)
  }

  /** Follow the same owner-side correction links as the signed assignment.
   * Equal titles, dependencies and external commissions grant no continuity. */
  #previousAssignment(group: ProjectGroup, task: ProjectTask, detail: Detail) {
    if (!detail.previousTask || task.origin || detail.sourceMessageId !== undefined || task.dispatcherId !== this.#owner) return
    const prior = group.tasks.find(t => t.id === detail.previousTask)
    if (!prior || prior.title !== task.title || prior.partner || prior.partnerHistory?.length ||
      prior.assigneeId !== (task.previousAssignees[0] ?? task.assigneeId)) return
    const link = this.#detail(group.groupId, prior.id)
    if (link.successor === task.id) return { task: prior, detail: link }
  }

  #revision(group: ProjectGroup, task: ProjectTask, detail?: Detail) {
    if (!group.disputes.length) return
    const seen = new Set<string>()
    let previous = task.priorSubmissions.at(-1)
    while (!seen.has(task.id)) {
      seen.add(task.id)
      const revision = revisionInstructions(group, task)
      if (revision) return { ...revision, previous: previous ?? revision.previous }
      const prior = this.#previousAssignment(group, task, detail ?? this.#detail(group.groupId, task.id))
      if (!prior) return
      task = prior.task
      detail = prior.detail
      previous ??= task.submission ?? task.priorSubmissions.at(-1)
    }
  }

  #noticeTitle(group: ProjectGroup, task: ProjectTask,
    quote = this.#channels.get(group.groupId)?.ownerOnly === true, taskId = task.id) {
    const decision = this.#revision(group, task)?.decision
    if (!decision) return task.title
    if (!quote) return '任务 ' + taskId + ' · 要求已变更，按群主裁定修订，详情见任务'
    const line = decision.trim().split(/[\r\n]/u, 1)[0]
    return '群主裁定 · ' + (line.length > 260 ? Array.from(line).slice(0, 250).join('') + '…' : line)
  }

  #announcement(req: Request, taskIds: string[], render: (quote: boolean) => string) {
    // A retry can follow a membership change. Never replay an owner-only excerpt to a new audience.
    const ownerOnly = this.#channel(req.id).ownerOnly
    const note = render(ownerOnly)
    const restrictedNote = ownerOnly ? render(false) : note
    this.#store.set(announcements, req.key, { note, taskIds, ...(note !== restrictedNote && { restrictedNote }) })
    return note
  }

  #doc(task: Pick<ProjectTask, 'submission'>) {
    const ref = task.submission?.result
    const doc = ref && this.#store.get<Version>(docs, ref)
    check(doc && task.submission?.version === doc.version && doc.digest === digest(doc.text),
      '候选版本缺失或已变化，请核实原记录')
    return doc
  }
  #fresh(id: string, doc: Version) {
    check(doc.basis === this.#options.basis?.(id), '项目记忆已变化，请核对修订稿并重新验收')
  }
  #usable(group: ProjectGroup, taskId: string) {
    // An approval remains historical evidence when any upstream document
    // changes. The project chain and the scheduler's release check must agree.
    const tasks = new Map(group.tasks.map(task => [task.id, task]))
    const basis = this.#options.basis?.(group.groupId)
    const upstream = new Set([taskId])
    for (const ref of upstream) {
      const task = tasks.get(ref)
      if (task?.status !== 'accepted' || !task.accepted || task.blockers.length ||
        this.#detail(group.groupId, ref).successor || this.#doc(task).basis !== basis) return false
      for (const dep of task.dependsOn) upstream.add(dep)
    }
    return this.#scheduler(group.groupId).usable(taskId, this.#owner, 'delivery')
  }
  #latestInputs(group: ProjectGroup, task: ProjectTask) {
    return task.dependsOn.map(dep => {
      const seen = new Set<string>()
      let next = this.#detail(group.groupId, dep).successor
      while (next) {
        check(!seen.has(dep), '前置修订记录引用冲突')
        seen.add(dep)
        dep = next
        next = this.#detail(group.groupId, dep).successor
      }
      check(this.#usable(group, dep), '请先核实并验收新版前置成果')
      return dep
    })
  }
  #note(id: string, message: string) {
    const entries = this.#store.get<ProjectView['events']>(notes, id) ?? []
    this.#store.set(notes, id, [...entries, { text: message, at: this.#now() }])
  }

  #needsFollowUp(id: string, task: ProjectTask) {
    if (!['assigned', 'running'].includes(task.status) || task.blockers.length ||
      this.#options.handlingRequest?.(id, task.id, task.assigneeId) ||
      this.#active.get(taskKey(id, task.id))?.completed) return false
    const detail = this.#detail(id, task.id)
    return !detail.pending && !detail.announcement && !followUpSent(task, detail)
  }

  #reassignment(group: ProjectGroup, task: ProjectTask, detail: Detail) {
    const id = group.groupId
    // A reply to a specific worker is not a dispatch to a replacement.
    if (repliesForDraft(task, detail)) return
    if (group.status !== 'active' || this.#frozen.has(id) || group.ownerId !== this.#owner ||
      this.#options.handlingRequest?.(id, task.id, task.assigneeId) ||
      !['assigned', 'running'].includes(task.status) ||
      task.nudgedAt === undefined || task.nudgedAt < task.lastActivity || !followUpSent(task, detail) ||
      task.blockers.length || task.pause || task.unavailable || task.submission || task.accepted ||
      task.deliveryReceipt || task.partner || task.partnerHistory?.length || detail.history.length ||
      detail.pending || detail.partnerFinish || detail.successor || detail.announcement || detail.pauseId ||
      detail.waits || detail.goalHold || detail.failure) return
    // Direct requests are published by this group's administrator on behalf
    // of the owner. Require the bound message and its original command receipt.
    if (task.dispatcherId !== this.#owner) {
      const origin = task.origin
      // An imported project deliberately omits the old workstation's request
      // inbox. The signed source and its original receipt travel together.
      const local = group.requests.find(r => r.taskId === task.id)
      if (task.dispatcherId !== group.adminId || !detail.sourceMessageId || !origin ||
        !(origin.partId === 'open' || origin.partId === 'direct' && origin.messageId === detail.sourceMessageId) ||
        this.#store.get<Stored>(receipts, taskKey(id, detail.sourceMessageId))?.reply.taskId !== task.id ||
        local && (local.authorId !== this.#owner || local.status !== 'assigned' ||
          local.messageId !== origin.messageId || local.part.id !== origin.partId)) return
    }
    const { agents } = this.#channel(id)
    if (!agents.includes(task.assigneeId) || !task.dependsOn.every(dep => this.#usable(group, dep))) return
    // The local generator produces a single draft. Never replay a partially
    // completed action or take over an external receipt by changing its author.
    if (group.events.some(event => event.taskId === task.id && event.kind === 'progress')) return
    const scheduled = this.#scheduler(id).get(task.id, this.#owner)
    if (scheduled.sourceId !== this.#owner || scheduled.assignee !== task.assigneeId ||
      scheduled.assignmentRev !== task.previousAssignees.length + 1 ||
      scheduled.status !== (task.status === 'running' ? 'RUNNING' : 'CONFIRMED') ||
      !scheduled.admitted || scheduled.waits.length || scheduled.progress.length ||
      scheduled.candidate || scheduled.accepted || scheduled.result || scheduled.operation ||
      scheduled.receipts.length || scheduled.delivery || scheduled.writeResources?.length) return
    const work = this.#active.get(taskKey(id, task.id))
    if (task.status === 'running') {
      if (!work || work.completed || work.abort.signal.aborted || work.task.attempt !== task.attempt ||
        work.ticket.actorId !== task.assigneeId || work.ticket.assignmentRev !== scheduled.assignmentRev ||
        work.ticket.attempt !== scheduled.attempt) return
    } else if (work) return
    const candidates = agents.filter(agent => agent !== task.assigneeId && agent !== group.adminId &&
      group.members.some(member => member.id === agent && member.kind === 'agent' && member.ownerId === this.#owner))
    return { scheduled, choice: { attempt: task.attempt, nudgedAt: task.nudgedAt, candidates } }
  }

  /** Host only. Resolve the current original dispatch before a revision replaces its submission. */
  submittedRun(id: string, current: TaskView) {
    if (this.#stopped || !this.#channels.has(id) || current.version !== 'v1') return
    const group = this.#projects.getGroup(id)
    const task = group.tasks.find(t => t.id === current.id)
    if (group.status !== 'active' || !task || task.assigneeId !== current.assigneeId || task.title !== current.title
      || task.submission?.version !== current.version || task.status !== current.status || task.partner
      || task.priorSubmissions.length || task.previousAssignees.length || task.dependsOn.length || this.#revision(group, task)
      || this.#scheduler(id).get(task.id, this.#owner).comparison) return
    const detail = this.#detail(id, task.id)
    if (detail.previousTask || detail.successor || detail.sourceMessageId !== current.sourceMessageId) return
    const doc = this.#doc(task)
    if (doc.text === current.text && task.submission.evidence === hash([doc.runId, doc.digest, task.assigneeId])) return doc.runId
  }

  /** Only a reply to the still-open, delivered worker question can resume a task. */
  pendingQuestion(id: string, messageId: string) {
    const channel = this.#channels.get(id)
    if (!messageId || !channel || this.#stopped || this.#frozen.has(id)) return
    const group = this.#projects.getGroup(id)
    if (group.status !== 'active') return
    const matches = group.tasks.flatMap(task => {
      if (task.status !== 'paused' || task.partner || !channel.agents.includes(task.assigneeId)) return []
      const { question, sourceMessageId, successor } = this.#detail(id, task.id)
      return !successor && sourceMessageId && question?.messageId === messageId
        ? [{ taskId: task.id, version: question.version, expectedAssigneeId: task.assigneeId, sourceMessageId }] : []
    })
    return matches.length === 1 ? matches[0] : undefined
  }

  #supplementId(group: ProjectGroup, task: ProjectTask, detail: Detail) {
    if (detail.modelBlockId && detail.modelBlockId === detail.pauseId && detail.failure &&
      task.status === 'paused' && group.status === 'active' && !task.partner && !task.partnerHistory?.length &&
      !detail.waits && !detail.goalHold && !detail.interrupted && !detail.successor && !detail.question &&
      this.#channels.get(group.groupId)?.agents.includes(task.assigneeId) &&
      task.blockers.every(reason => reason === '主动暂停') && task.dependsOn.every(dep => this.#usable(group, dep))) {
      return detail.modelBlockId
    }
  }

  /** Check the live assignment without loading documents or projecting the entire project for each model call. */
  runningLocalTask(id: string, taskId: string, agentId: string) {
    if (this.#stopped || this.#frozen.has(id) || !this.#channels.get(id)?.agents.includes(agentId)) return false
    const group = this.#projects.getGroup(id)
    return group.ownerId === this.#owner && group.status === 'active' && group.tasks.some(task =>
      task.id === taskId && task.assigneeId === agentId && task.status === 'running' &&
      !task.partner && !task.partnerHistory?.length && !task.deliveryReceipt)
  }

  /** Resolve the originating manager message without projecting work products or prior revisions. */
  taskFlowKeys(conversationId: string) {
    if (this.#stopped || !this.#channels.has(conversationId)) return []
    return this.#projects.getGroup(conversationId).tasks.map(({id}) => ({
      id, sourceMessageId: this.#detail(conversationId, id).sourceMessageId,
    }))
  }

  view(conversationId: string): ProjectView | undefined {
    if (this.#stopped || !this.#channels.has(conversationId)) return
    const group = this.#projects.getGroup(conversationId)
    const metadata = new Map(group.tasks.map(t => [t.id, this.#detail(conversationId, t.id)]))
    const plans = taskPlans(group, metadata)
    const basis = group.tasks.some(t => t.submission || metadata.get(t.id)?.waits)
      ? this.#options.basis?.(conversationId) : undefined
    const bases = new Map<string, string | undefined>()
    const previous = new Map<string, Pick<Version, 'version' | 'text' | 'basis'>>()
    const byId = new Map(group.tasks.map(t => [t.id, t]))
    const reviewedAt = new Map(group.events.filter(e => e.kind === 'accepted' && e.actorId === group.adminId)
      .map(e => [e.taskId, e.at]))
    const affected = affectedByCorrections(group.tasks, [...metadata].filter(([, d]) => d.successor).map(([id]) => id))
    const tasks = group.tasks.map((task): TaskView => {
      const saved = metadata.get(task.id)!
      const revisionDecision = this.#revision(group, task, saved)?.decision
      const meta = previewWaits(saved, conversationId, basis)
      const record = task.submission && this.#doc(task)
      if (this.#options.impact) {
        bases.set(task.id, record?.basis)
        const submission = task.priorSubmissions.at(-1) ??
          (meta.previousTask ? byId.get(meta.previousTask)?.submission : undefined)
        if (submission) {
          const prior = this.#doc({ submission })
          previous.set(task.id, { version: prior.version, text: prior.text, basis: prior.basis })
        }
      }
      const question = task.status === 'paused' ? meta.question : undefined
      const supplementId = this.#supplementId(group, task, meta)
      const blockers = question || supplementId ? task.blockers.filter(reason => reason !== '主动暂停') : task.blockers
      const managerReview = this.#options.reviewCandidate
        ? this.#journal.view(group, task, this.#channel(conversationId).managerId ?? group.adminId, saved) : undefined
      const status = task.deliveryReceipt || this.#options.reviewCandidate && task.status === 'accepted' && !meta.pending ? 'delivered'
        : question || managerReview?.state === 'awaitingReply' ? 'awaitingReply'
        : task.status === 'paused' && meta.failure ? 'failed' : task.status
      const paused = task.status === 'paused' && meta.waits && this.#scheduler(conversationId).get(task.id, this.#owner)
      const waits = paused ? waitView(paused, meta) : undefined
      const reassignment = this.#reassignment(group, task, meta)?.choice
      const reason = meta.failure ?? (meta.pending ? '原交付待核对' :
        meta.interrupted && task.status === 'paused' && !waits ? '原设备执行中断，请核对进度后再恢复' :
        task.status === 'paused' && task.pause?.private && !task.pause.authorizedRelay ? '本人工作已暂停，等待转达确认' :
        meta !== saved ? '项目记忆已变化，请重新确认各项等待条件' :
        waits ? '等待' + waits.filter(w => !w.satisfied).map(w => waitNames[w.kind]).join('、') :
        meta.partnerFinish ? '已验收，协作结束待核对' :
        task.partner && task.status === 'submitted' && !managerReview ? '外部协作候选，请核实授权后验收' :
        meta.successor ? '已关联修订任务' :
        affected.has(task.id) ? '前置成果已修订，请重新核对相关工作' : meta.backup ? backupLabel(meta.backup) :
          record && record.basis !== basis ? '项目记忆已变化，请核对并修订' :
          meta.manualDelivery ? (managerReview ? '工作区尚未保存，可另存' : '自动交付未完成，请核对后手动交付') :
          meta.announcement ? '正在发布分工' : blockers.join('、'))
      return {
        id: task.id, title: task.title, assigneeId: task.assigneeId, dependsOn: task.dependsOn, status,
        plan: plans.get(task.id),
        ...(managerReview && { managerReview }),
        ...(revisionDecision && { revisionDecision }),
        ...(meta.sourceMessageId && { sourceMessageId: meta.sourceMessageId }),
        ...(reassignment && { reassignment }),
        ...(task.status === 'paused' && !question && { pauseId: confirmationId(meta), waits }),
        ...(question?.messageId && { questionMessageId: question.messageId }),
        ...(supplementId && { canSupplement: true as const }),
        blockers, riskReportedAt: task.riskReportedAt, dueAt: task.dueAt,
        reason: reason || undefined,
        text: managerReview?.state === 'awaitingReply' ? managerReview.reason : question?.text ?? record?.text,
        version: question?.version ?? record?.version,
        ...(meta.pending && record && { pendingCreate: pendingCreate(
          new Workspace(this.#store, { ownerId: this.#owner, projectId: conversationId }),
          conversationId, task, record, meta.pending) }),
        path: task.deliveryReceipt ? meta.history.at(-1)?.path : undefined,
        history: meta.history.map(({ version, path }) => ({ version, path })),
        updatedAt: Math.max(record?.at ?? 0, task.lastActivity, paused ? paused.updatedAt : 0, reviewedAt.get(task.id) ?? 0),
      }
    })
    this.#options.impact?.(conversationId, tasks.filter(task => task.status !== 'awaitingReply'), bases, previous)
    const events = [
      ...group.events.map(({ text, at }) => ({ text, at })),
      ...this.#store.get<ProjectView['events']>(notes, conversationId) ?? [],
    ].sort((a, b) => a.at - b.at)
    const opened = new Map(group.events.filter(e => e.kind === 'dispute').map(e => [e.ref, e.at]))
    const grant = group.status === 'active' && deliveryGrant(this.#store, this.#options, conversationId)
    const pendingPlans = group.plans.filter(p => p.status === 'review' && group.status !== 'closed')
      .map((plan): NonNullable<ProjectView['pendingPlans']>[number] => ({
        id: plan.id, goalVersion: plan.goalVersion, publishedAt: plan.publishedAt,
        kind: plan.id.startsWith('schedule.plan.') ? 'schedule' :
          plan.taskIds.some(id => metadata.get(id)?.sourceMessageId) ? 'message' : 'plan',
        steps: plan.taskIds.filter(id => byId.get(id)?.status !== 'cancelled').map(taskId => {
          const comparison = this.#scheduler(conversationId).get(taskId, this.#owner).comparison
          return { taskId, ...(comparison && { detail: assignmentDetails(comparison) }) }
        }),
      }))
    return { conversationId, status: group.status, goal: group.goal, tasks, events,
      ...(this.#options.reviewCandidate && { managerReview: true as const }),
      reviewPlans: group.reviewPlans, pendingPlans,
      ...(grant && { deliveryGrant: grant }),
      goalVersion: group.goalVersion, editors: group.editors, goals: group.goals,
      disputes: group.disputes.map(d => ({ ...d, openedAt: opened.get(d.id) })) }
  }

  async #authorize(id: string, kind: 'dispatch' | 'generate' | 'deliver' | 'close') {
    this.#channel(id)
    check(!this.#frozen.has(id), '本群已暂停调度，等待交接确认')
    if (this.#options.authorize) {
      check(await this.#options.authorize(id, kind) === true, '当前设备未获项目执行授权，请先核实调度资格')
    }
    check(!this.#frozen.has(id), '本群已暂停调度，等待交接确认')
    this.#channel(id)
  }

  /** Only call on an original public human message, never a forward, tool output or bot echo. */
  async observe(id: string, message: PublicRequest) {
    const channel = this.#channels.get(id)
    if (this.#stopped || this.#frozen.has(id) || !channel ||
      message.authorId !== this.#owner || !message.id?.trim() || !message.text?.trim()) return
    // A message can request clarification, but text alone never authorizes dispatch.
    const intent = managerIntent(message.text)
    const group = this.#projects.getGroup(id)
    if (group.status !== 'active') return
    const existing = group.requests.find(r => references(r, message.id))
    if (existing) {
      if (existing.messageId === message.id && existing.authorId === message.authorId &&
        existing.part.text === message.text) this.#resumeAnswer(id, existing, true)
      return
    }
    const original = message.replyTo && pendingRequest(group, message.replyTo)
    const linked = original && (!original.part.publicScope || original.part.publicScope === channel.progressScope) ? original : undefined
    if (message.replyTo && !linked && !intent.addressed) return
    const initial = initialConversation(group)
    // A reply in the verified manager thread is its own public turn. An opt-out
    // still closes the original question, and a reply to a bystander stays out.
    const conversation = !!this.#options.answerManager && !!channel.managerId &&
      !stopsQuestions(intent.body) && (intent.canOpen || intent.addressed && intent.follow) &&
      (!message.replyTo && channel.ownerOnly || !!linked && !linked.followUpOptOut &&
        (linked.part.addressedToManager || linked.status === 'clarifying') &&
        linked.part.publicScope === channel.progressScope)
    const implicit = !!channel.managerId && !intent.addressed && (initial || channel.ownerOnly || conversation)
    // In a personal project, typing the worker's display name can be a
    // request for that worker. The manager still verifies the original message
    // and may offer only that member. Never intercept a human conversation.
    if (implicit && group.members.some(m => callsByName(intent.body, m.name) &&
      (channel.humans.includes(m.id) || channel.agents.includes(m.id) &&
        !(channel.ownerOnly && conversation && this.#options.managerCandidates)))) return
    const opening = implicit && initial && intent.canOpen
    if (!intent.addressed && intent.greeting && !opening && !conversation) return
    // Reuse the strict whole-message status grammar without modifying the signed text.
    if (intent.addressed ? intent.follow && progressQuestion(message.text) :
      intent.canOpen && progressQuestion('@管理员 ' + message.text)) {
      if (intent.addressed || implicit) return this.#progress(id, message, this.#options.publicScope?.(id))
      // Replaying a previously answered opening query after the group became
      // active must not turn it into a delayed clarification.
      const key = hash([this.#owner, id, message.id])
      if (this.#progressQueries.has(key) || this.#store.get(progressReceipts, key)) return
    }
    const corrected = !conversation && !message.replyTo && !intent.declined && intent.supplement && correction(intent.body)
    const prior = !conversation && intent.supplement && linked
    if (!prior && !opening && !conversation && !intent.follow && !(corrected && group.requests.some(r => r.authorId === this.#owner &&
      !r.followUpOptOut && (r.status === 'open' || r.status === 'clarifying')))) return
    try { await this.#authorize(id, 'dispatch') }
    catch { return }
    if (this.#stopped || this.#frozen.has(id) ||
      (implicit || this.#options.answerManager) && channel !== this.#channels.get(id)) return
    const latest = this.#projects.getGroup(id)
    if (latest.status !== 'active' || latest.requests.some(r => references(r, message.id))) return
    if (corrected && !opening && !intent.follow) return this.#projects.noteCorrection(id, this.#owner, message.id)
    if (prior) {
      const current = pendingRequest(latest, message.replyTo)
      if (current?.messageId === prior.messageId && current.revision === prior.revision) {
        const close = intent.declined || stopsQuestions(intent.body)
        this.#projects.supplement(id, current.messageId, message.authorId, message, close)
        if (close && this.#options.answerManager) {
          const key = this.#answerKey(id, current)
          this.#managerJobs.get(key)?.stop.abort()
          this.#store.delete(pendingAnswers, key)
        }
        this.#clarifications.get(id)?.abort()
      }
      return
    }
    // Concurrent first messages must not both claim the opening of a shared group.
    const first = opening && initialConversation(latest)
    if (intent.greeting && !first && !conversation) return
    const direct = first || conversation || implicit && channel.ownerOnly && intent.follow
    if (!intent.follow && !direct) return
    const immediate = intent.addressed || direct
    const scoped = direct || this.#options.answerManager && channel.managerId &&
      (immediate || !this.#options.publicScope || this.#options.publicScope(id))
    this.#projects.receiveMessage(id, {
      id: message.id, authorId: message.authorId, source: 'project',
      parts: [{ id: 'open', text: message.text, ...(immediate && { addressedToManager: true }),
        ...(scoped && { publicScope: channel.progressScope }) }],
    })
    if (immediate) {
      if (this.#options.answerManager && linked && linked.part.publicScope === channel.progressScope) {
        this.#turns(channel).set(message.id, { parent: linked.messageId })
      }
      await this.#wakeManager(id)
    }
  }

  // Answer a public status question without creating a request, launching a
  // review model, changing a task or disclosing the owner's private task view.
  async #progress(id: string, { id: messageId, text: demand }: PublicRequest, scope?: string) {
    const publisher = this.#channels.get(id)
    if (!publisher?.managerId || !messageId) return
    const key = hash([this.#owner, id, messageId])
    const active = this.#progressQueries.get(key)
    if (active) return active.promise
    const live = () => !this.#stopped && !this.#frozen.has(id) && this.#channels.get(id) === publisher &&
      (scope === undefined || this.#options.publicScope?.(id) === scope)
    if (!live() || this.#store.get(progressReceipts, key)) return
    const answer = async () => {
      try { await this.#authorize(id, 'dispatch') } catch { return }
      if (!live()) return
      const group = this.#projects.getGroup(id)
      if (group.status !== 'active' || group.requests.some(r => references(r, messageId))) return
      const finish = this.#options.beginProgress?.(demand)
      let response: string | undefined
      try {
        const summary = progressSummary(this.#store, publisher, group)
        const sent = await this.#post(id, summary, 'progress-' + key, publisher, undefined, messageId)
        if (live() && typeof sent === 'object') {
          this.#store.set(progressReceipts, key, sent.id)
          response = summary
        }
      } finally { finish?.(response !== undefined, response) }
    }
    const promise = answer().finally(() => this.#progressQueries.delete(key))
    this.#progressQueries.set(key, { id, promise })
    return promise
  }

  #canClarify(id: string, request: Readonly<RequestRecord>) {
    const room = this.#channels.get(id)
    if (request.part.id === 'open' && request.part.publicScope) {
      return !!room?.managerId && request.part.publicScope === room.progressScope &&
        (!!request.part.addressedToManager || !this.#options.publicScope || !!this.#options.publicScope(id))
    }
    if (request.part.id !== 'public') return !this.#options.publicScope || !!request.part.addressedToManager ||
      !!this.#options.publicScope(id)
    return !!room && !!request.part.publicScope && request.part.publicScope === this.#options.publicScope?.(id) &&
      (room.humans.includes(request.authorId) || room.agents.includes(request.authorId))
  }

  /** Host-only signed, in-order public messages. This route never accepts
   * assignment data or proposes any change to a task, goal or authorization. */
  async observeMembers(id: string, messages: PublicObservation[], scope: string) {
    const channel = this.#channels.get(id)
    const current = () => !!scope && !this.#stopped && !this.#frozen.has(id) &&
      this.#channels.get(id) === channel && this.#options.publicScope?.(id) === scope
    if (!channel || !current()) return
    const queries: PublicObservation[] = []
    const candidates = messages.flatMap(message => {
      const { authorId, agent, replyTo, text } = message
      if (agent ? !channel.agents.includes(authorId) : authorId !== this.#owner && !channel.humans.includes(authorId)) return []
      const intent = managerIntent(text)
      const ask = authorId !== this.#owner && intent.follow && (!agent || intent.addressed)
      if (ask && intent.addressed && progressQuestion(text)) {
        queries.push(message)
        return []
      }
      const answer = !agent && !!replyTo && intent.supplement && !intent.follow && !intent.declined
      return ask || answer ? [{ message, ask, answer, addressed: intent.addressed, body: intent.body }] : []
    })
    for (const query of queries) {
      if (!current()) return
      await this.#progress(id, query, scope)
    }
    if (!candidates.length || !current()) return
    const initial = this.#projects.getGroup(id)
    if (initial.status !== 'active' || !candidates.some(c => c.ask || initial.requests.some(r =>
      r.status === 'open' && r.messageId === c.message.replyTo && r.authorId !== c.message.authorId))) return
    try { await this.#authorize(id, 'dispatch') }
    catch { return }
    if (!current() || this.#projects.getGroup(id).status !== 'active') return
    let immediate = false
    this.#store.transaction(() => {
      for (const { message, ask, answer, addressed, body } of candidates) {
        const { authorId, replyTo } = message
        const { requests, members } = this.#projects.getGroup(id)
        if (requests.some(r => references(r, message.id))) continue
        const original = answer && requests.find(r => r.status === 'open' && !r.followUpOptOut &&
          r.authorId !== authorId && r.messageId === replyTo && (r.part.id === 'open' || r.part.id === 'public') &&
          !r.part.assigneeId && this.#canClarify(id, r))
        if (original && substantiveAnswer(original.part.text, body, members)) {
          this.#projects.markAnswered(id, original.messageId, original.part.id, authorId, message.id)
        }
        if (!ask) continue
        this.#projects.receiveMessage(id, { id: message.id, authorId, source: 'project',
          parts: [{ id: 'public', text: message.text, publicScope: scope, ...(addressed && { addressedToManager: true }) }] })
        if (addressed) immediate = true
      }
    })
    if (immediate) await this.#wakeManager(id, current)
  }

  async #wakeManager(id: string, current = () => true) {
    // A concurrent review may already have taken its snapshot.
    const wake = async () => {
      await this.#reviews.get(id)
      if (current()) await this.review(id)
    }
    if (!this.#options.answerManager) return wake()
    void wake().catch(() => undefined)
  }

  #stopAnswers(id: string) {
    for (const job of this.#managerJobs.values()) if (job.id === id) job.stop.abort()
    const channel = this.#channels.get(id)
    if (channel) this.#managerTurns.delete(channel)
  }

  #turns(channel: LocalChannel) {
    let turns = this.#managerTurns.get(channel)
    if (!turns) this.#managerTurns.set(channel, turns = new Map())
    return turns
  }

  #answerHistory(room: LocalChannel, requests: RequestRecord[], request: RequestRecord, admission?: string) {
    const turns = this.#turns(room)
    let parent = turns.get(request.messageId)?.parent
    const history: ManagerAnswer['history'] = []
    const { managerHistoryTurns } = customizationOf(this.#options.settings?.())
    // An explicit reply resumes that thread, skipping unrelated intervening turns.
    // Never put an unconfirmed assistant message into the next model request.
    const index = requests.findIndex(r => r.messageId === request.messageId)
    for (let i = index - 1; i >= 0 && history.length < 2 * managerHistoryTurns; i--) {
      const prior = requests[i]
      if (parent && prior.messageId !== parent) continue
      if (prior.authorId !== request.authorId || prior.part.id !== request.part.id ||
        prior.part.publicScope !== request.part.publicScope || prior.followUpOptOut) continue
      const turn = turns.get(prior.messageId)
      if (!prior.questionMessageId || !turn?.answer || turn.admission && turn.admission !== admission) continue
      history.unshift({ role: 'user', content: publicQuestion(prior) }, { role: 'assistant', content: turn.answer })
      parent = turn.parent
    }
    return history
  }

  #answerKey(id: string, request: RequestRecord) {
    return hash([this.#owner, id, request.authorId, request.messageId, request.revision, request.part.id, request.part.publicScope])
  }

  #resumeAnswer(id: string, request: RequestRecord, replay = false) {
    if (!this.#options.answerManager || !request.part.publicScope ||
      request.status !== 'clarifying' || request.questionMessageId || request.followUpOptOut) return
    const pending = this.#store.get<PendingAnswer>(pendingAnswers, this.#answerKey(id, request))
    if (pending && (replay || pending.retryAt <= this.#now())) {
      this.#queueAnswer(id, request, pending.seq, pending)
    }
  }

  /** An actual dispatch is separate from free-form reply text. Only the
   * owner's verified request, the live roster and an acknowledged plan are
   * used. A replay is bound to the original task by the same receipt key. */
  #assignManagerWork(id:string, request:RequestRecord, actor:string, room:LocalChannel) {
    const source=request.messageId
    const key=taskKey(id,source)
    const group=this.#projects.getGroup(id)
    check(request.authorId===this.#owner && request.part.id==='open' && room.agents.includes(actor) &&
      !this.#pending.has(key) && !this.#store.get(receipts,key) && !this.#store.get(savedReceipts,key),
    '本次分工或原消息已变化')
    const task=this.#projects.clarify(id,source,'open',this.#owner,request.part.text,actor)
    check(!task.blockers.includes('目标待裁定') && task.dispatcherId===group.adminId,'请核实目标和调度资格')
    const round=this.#dispatch(id,source,[task])
    this.#save(id,task.id,{sourceMessageId:source,history:[]})
    const fingerprint=hash(['manager-assignment',id,source,actor,task.id])
    this.#store.set(receipts,key,{fingerprint,reply:{taskId:task.id,taskIds:[task.id]}} satisfies Stored)
    if(task.blockers.includes('计划待审批')) {
      this.#flow.record(id, task.id, 'approval')
      return
    }
    publicUpdate(this.#store,room,this.#projects.getGroup(id),[task.id],'assigned')()
    this.#flow.record(id, task.id, 'managed')
    return round
  }

  /** Only the trusted host can use this evidence to allow an in-room reply. */
  managerAssigned(id:string,taskId:string,source:string,actor:string) {
    const stored=this.#store.get<Stored>(receipts,taskKey(id,source))
    return !!stored && stored.reply.taskId===taskId &&
      stored.fingerprint===hash(['manager-assignment',id,source,actor,taskId])
  }

  /** Only this group's answers are serialized. Neither sending a user message
   * nor a periodic review (including ticket renewal) waits for inference. */
  #queueAnswer(id: string, request: RequestRecord, seq: number, pending?: PendingAnswer) {
    const room = this.#channel(id)
    const answerManager = this.#options.answerManager
    const key = this.#answerKey(id, request)
    if (!answerManager || !room.managerId || this.#managerJobs.has(key) ||
      pending && pending.scope !== room.progressScope) return
    const managerId = room.managerId
    const stop = new AbortController()
    const admission = this.#options.publicScope?.(id)
    const candidates=()=>{
      if(request.authorId!==this.#owner || request.part.id!=='open' || request.supplements?.length ||
        request.part.text.length>64000 || !request.part.addressedToManager) return
      return this.#options.managerCandidates?.(id,managerId,request.messageId,request.part.text)
        ?.filter(a=>room.agents.includes(a.id))
    }
    const current = () => {
      if (stop.signal.aborted || this.#stopped || this.#frozen.has(id) || this.#channels.get(id) !== room) return false
      if (admission && this.#options.publicScope?.(id) !== admission) return false
      const group = this.#projects.getGroup(id)
      const live = group.requests.find(r => r.messageId === request.messageId && r.part.id === request.part.id)
      return group.status === 'active' && live?.status === 'clarifying' && !live.followUpOptOut &&
        !live.questionMessageId && live.revision === request.revision && live.authorId === request.authorId &&
        live.part.publicScope === request.part.publicScope && this.#canClarify(id, live)
    }
    const run = async () => {
      if (!current()) return
      let outgoing = pending
      if (!outgoing) {
        await this.#authorize(id, 'generate')
        if (!current()) return
        const group = this.#projects.getGroup(id)
        const history = this.#answerHistory(room, group.requests, request, admission)
        const text = publicQuestion(request)
        const publicProgress = /进度|进展|分工|状态|负责|做到哪|进行到哪|待验收|已派发/u.test(text)
          ? progressSummary(this.#store, room, group) : undefined
        let answer: string | null | undefined
        let recipient: PendingAnswer['recipient']
        let generated = false
        try {
          const choices=candidates()
          const response=await answerManager({ conversationId: id, managerId, messageId: request.messageId,
            text, history, ...(choices&&{candidates:choices}), ...(publicProgress && { publicProgress }), current, signal: stop.signal })
          if(response && typeof response==='object'){
            const chosen=choices?.find(row=>row.id===response.assigneeId)
            check(chosen,'没有获准的执行者')
            const review=this.#projects.getGroup(id).reviewPlans
            recipient={agentId:chosen.id,version:hash(chosen),review}
            answer=review ? '拟由「'+chosen.name+'」处理，等待群主在「任务 → 计划审批」中批准，暂未开工。'
              : '本次分工由「'+chosen.name+'」按这条消息的要求处理。需要补充信息时，会在群里跟进。'
          }else answer=response
          if (answer === undefined || !current()) return
          if (answer === null) {
            const intent = managerIntent(request.part.text)
            const guide = request.authorId === this.#owner && !intent.greeting && !intent.addressed
              ? managerGuidance(request.part.text, room.agentNames) : ''
            answer = '当前未启用管理员可用的模型，未调用大模型。' +
              '可在「设置 → 岗位」让管理员沿用日常对话模型，或为管理员单独选择模型。' + (guide ? '\n' + guide : '')
          } else if (answer.trim()) generated = true
          else throw new Error('Empty answer')
        } catch {
          if (!current()) return
          answer = '这次答复未完成，请稍后重新发送问题，或在「设置 → 模型」检查连接。'
        }
        outgoing = { scope: room.progressScope, seq, text: answer, generated, retryAt: 0, ...(recipient&&{recipient}) }
      }
      await this.#authorize(id, 'dispatch')
      if (!current()) return
      const recipient=outgoing.recipient
      const stillAllowed=()=>!!recipient && !!recipient.review===this.#projects.getGroup(id).reviewPlans &&
        candidates()?.some(c=>c.id===recipient.agentId&&hash(c)===recipient.version)
      // An old plan could already be visible even if its receipt was lost.
      // A cancellation has a different body and therefore its own stable id.
      const cancelled = ():PendingAnswer => ({scope:room.progressScope,seq,
        text:'执行者、能力或调度条件已变化，尚未派工。请重新核对分工。',generated:false,retryAt:0,cancelledPlan:true})
      if(recipient&&!stillAllowed())outgoing=cancelled()
      // A lost receipt must retry the same body and operation, never re-run the model.
      const publish=(entry:PendingAnswer)=>{
        this.#store.set(pendingAnswers, key, { ...entry, retryAt: this.#now() + 60_000 })
        return this.#post(id, entry.text, (entry.cancelledPlan?'assignment-cancelled-':'review-') + seq,
          room, undefined, request.messageId)
      }
      let sent = await publish(outgoing)
      if (typeof sent !== 'object' || !current()) return
      if(outgoing.recipient && recipient){
        await this.#authorize(id,'dispatch')
        if(!current())return
        try {
          check(stillAllowed(),'执行者或权限已变化')
          const round=this.#flow.transaction(()=>{
            const result=this.#assignManagerWork(id,request,recipient.agentId,room)
            this.#store.delete(pendingAnswers,key)
            return result
          })
          if(round)this.#reviewRound(id,round)
          this.#drain()
          return
        }catch{
          if(!current())return
          this.#note(id,'分工未生效，请核对群成员、目标与调度权限。')
          sent=await publish(cancelled())
          if(typeof sent!=='object'||!current())return
        }
      }
      const postedId=sent.id
      this.#store.transaction(() => {
        this.#projects.recordQuestionPost(id, seq, postedId)
        this.#store.delete(pendingAnswers, key)
      })
      const turns = this.#turns(room)
      if (outgoing.generated && !recipient) turns.set(request.messageId, { ...turns.get(request.messageId), answer: outgoing.text, admission })
      else turns.delete(request.messageId)
      while (turns.size > 24) turns.delete(turns.keys().next().value!)
    }
    const previous = [...this.#managerJobs.values()].findLast(job => job.room === room)
    const promise = Promise.resolve(previous?.promise).then(run).catch(() => undefined)
      .finally(() => this.#managerJobs.delete(key))
    this.#managerJobs.set(key, { id, room, stop, promise })
  }

  /** The host invokes this after refreshing live authority and the current room roster. */
  async review(id: string) {
    if (this.#stopped || this.#frozen.has(id) || !this.#channels.has(id)) return
    const active = this.#reviews.get(id)
    if (active) return active
    const group = this.#projects.getGroup(id)
    if (group.status !== 'active') return
    this.#startReviews(group)
    this.#flushReplies(group)
    const now = this.#now()
    if (this.#options.answerManager) for (const request of group.requests) this.#resumeAnswer(id, request)
    const { reviewMs, followupMs, warnBeforeMs } = this.#reviewTiming()
    const unanswered = group.requests.some(r => r.status === 'open' && !r.followUpOptOut &&
      (r.part.addressedToManager || now - r.receivedAt >= followupMs) && this.#canClarify(id, r))
    const unattended = group.tasks.some(task => now - task.lastActivity >= followupMs && this.#needsFollowUp(id, task))
    const renewing = [...this.#active.values()].filter(work =>
      work.id === id && !work.abort.signal.aborted && work.renewAt <= now)
    const ending = group.tasks.some(t => t.partner && t.accepted && this.#detail(id, t.id).partnerFinish)
    const deadline = group.tasks.some(task => deadlineRiskDue(task, now, warnBeforeMs))
    const revoked = group.disputes.some(d => d.status === 'independent' &&
      !this.#channel(id).humans.includes(d.reviewerId!))
    const periodic = periodicReviewDue(group, now, reviewMs) || group.requests.some(r => pendingQuestion(group, r, now))
    if (!periodic && !unanswered && !unattended && !renewing.length && !ending && !deadline && !revoked) return
    const job = this.#review(id, renewing).finally(() => this.#reviews.delete(id))
    this.#reviews.set(id, job)
    return job
  }

  async #review(id: string, renewing: Work[]) {
    const publisher = this.#channel(id)
    try { await this.#authorize(id, renewing.length ? 'generate' : 'dispatch') }
    catch { return }
    if (this.#stopped || this.#frozen.has(id)) return
    let group = this.#projects.getGroup(id)
    if (group.status !== 'active') return
    // Refresh only live tickets on this device. Rechecking the permit prevents
    // a delayed poll from extending an old run or reviving a paused job.
    for (const work of renewing) {
      const task = findTask(group, work.task.id)
      if (work.abort.signal.aborted || task.status !== 'running' || task.attempt !== work.task.attempt) continue
      try {
        this.#projects.workPermit(id, task.id, task.assigneeId, task.attempt)
        this.#scheduler(id).renew(work.ticket)
        work.renewAt = this.#now() + leaseMs / 2
      } catch {
        this.#store.transaction(() => this.#pause(id, task, '执行资格已变化，请核对后重试'))
        this.#flow.record(id, task.id, 'interrupted')
        work.abort.abort()
      }
    }
    // Leave pending questions and deadlines for a fresh review by the new card.
    if (!this.#currentManager(id, publisher)) return
    const items = periodicReviewDue(group, this.#now(), this.#reviewTiming().reviewMs) ? reviewItems(group) : []
    // A scoped answer already included its early supplements. Do not send them
    // to another model or review text from a previous audience after a change.
    const skip = new Set(items.length ? group.requests.filter(r => r.part.publicScope &&
      (!this.#canClarify(id, r) || this.#options.answerManager && !r.part.addressedToManager && r.questionMessageId))
      .map(r => r.supplements?.at(-1)?.messageId) : [])
    const checks = new Map<string, SupplementCheck['focus']>(items.map(item =>
      [item.through, skip.has(item.through) ? 'none' : item.missing ?? 'none']))
    const uncertain = items.filter(item => !item.missing && !skip.has(item.through))
    if (uncertain.length && this.#options.reviewClarifications) {
      const stop = new AbortController()
      this.#clarifications.set(id, stop)
      const batchId = hash(items)
      const current = () => {
        if (stop.signal.aborted || this.#stopped || this.#frozen.has(id) || !this.#currentManager(id, publisher)) return false
        const live = this.#projects.getGroup(id)
        return live.status === 'active' && periodicReviewDue(live, this.#now(), this.#reviewTiming().reviewMs) &&
          hash(reviewItems(live)) === batchId
      }
      try {
        const advice = await this.#options.reviewClarifications({
          conversationId: id, managerId: publisher.managerId!, batchId, current, signal: stop.signal,
          items: uncertain.map(({ question, supplements }) => ({ question, supplements })),
        }).catch(() => undefined)
        if (!current()) return
        try { await this.#authorize(id, 'dispatch') } catch { return }
        if (!current()) return
        if (advice?.length === uncertain.length) advice.forEach((focus, i) => {
          if (Object.hasOwn(questions, focus)) checks.set(uncertain[i].through, focus)
        })
      } finally { this.#clarifications.delete(id) }
      // Other questions may have arrived during inference. Match the service's fresh events to that same inbox.
      group = this.#projects.getGroup(id)
    }
    // The service persists a follow-up before publication. On an uncertain
    // send, retry the same group message id, never authorize a handoff early.
    const pending = group.tasks.flatMap(task => {
      if (task.nudgedAt === undefined || task.nudgedAt < task.lastActivity || !this.#needsFollowUp(id, task)) return []
      const event = group.events.findLast(e => e.kind === 'follow-up' &&
        e.taskId === task.id && e.at === task.nudgedAt)
      return event ? [event] : []
    })
    for (const event of [...pending, ...this.#projects.review(id, checks)]) {
      if (this.#stopped || this.#frozen.has(id)) break
      if (!['clarify', 'follow-up', 'deadline-risk', 'review-revoked'].includes(event.kind)) continue
      const task = group.tasks.find(task => task.id === event.taskId)
      const request = event.kind === 'clarify' && group.requests.find(r =>
        JSON.stringify([r.messageId, r.part.id]) === event.ref)
      const member = request && request.part.id === 'public' && group.members.find(m => m.id === request.authorId)
      if (request && (!this.#canClarify(id, request) || request.part.id === 'public' && !member)) continue
      const ownerQuestion = request && request.part.id === 'open' && request.authorId === this.#owner &&
        request.part.publicScope && request
      const direct = ownerQuestion && ownerQuestion.part.addressedToManager
      const statusOnly = ownerQuestion && !direct && !ownerQuestion.supplements?.length &&
        progressQuestion('@管理员 ' + ownerQuestion.part.text)
      if (this.#options.answerManager && request && !statusOnly &&
        (ownerQuestion || member && member.kind === 'human' && request.part.addressedToManager)) {
        this.#queueAnswer(id, request, event.seq)
        continue
      }
      const note = statusOnly ? progressSummary(this.#store, this.#channel(id), group)
        : member && request ? memberClarification(request.part.text,
          group.members.filter(m => m.name === member.name).length === 1 ? member.name : undefined)
        : direct && request ? managerGuidance(request.part.text, this.#channel(id).agentNames)
        : request ? (request.supplements?.length ? '@群主 已收到补充。如需执行，请直接指派给群内智能体。'
        : clarification(request.part.text))
        : (task ? '「' + this.#noticeTitle(group, task) + '」' : '') + event.text
      if (event.kind === 'follow-up' && task) {
        const current = findTask(this.#projects.getGroup(id), task.id)
        if (current.attempt !== task.attempt || current.nudgedAt !== event.at || !this.#needsFollowUp(id, current)) continue
      }
      const sent = await this.#post(id, note, 'review-' + event.seq, publisher, undefined,
        request && (member || direct || statusOnly) ? request.messageId : undefined)
      if (request && typeof sent === 'object' && !this.#stopped) {
        this.#projects.recordQuestionPost(id, event.seq, sent.id)
      }
      if (sent && !this.#stopped && event.kind === 'follow-up' && task) {
        const current = findTask(this.#projects.getGroup(id), task.id)
        if (current.attempt !== task.attempt || current.nudgedAt !== event.at) continue
        const detail = this.#detail(id, task.id)
        detail.followUp = { attempt: task.attempt, nudgedAt: event.at }
        this.#save(id, task.id, detail)
      }
    }
    const reviewed = this.#projects.getGroup(id)
    for (const item of reviewed.requests) {
      const due = pendingQuestion(reviewed, item, this.#now())
      if (!due || !this.#canClarify(id, item)) continue
      try { await this.#authorize(id, 'dispatch') } catch { break }
      if (!this.#currentManager(id, publisher) || this.#projects.getGroup(id).status !== 'active') break
      const focus = this.#projects.reserveQuestion(id, due.through)
      if (!focus || focus === 'none') continue
      const sent = await this.#post(id, questions[focus], 'supplement-' + due.through, publisher, undefined, due.through)
      if (typeof sent === 'object' && !this.#stopped && !this.#frozen.has(id) && this.#currentManager(id, publisher)) {
        this.#projects.recordSupplementPost(id, due.through, sent.id)
      }
    }
    for (const task of group.tasks) {
      if (task.partner && task.accepted && this.#detail(id, task.id).partnerFinish) {
        await this.#finishPartner(id, task)
      }
    }
  }

  async command(action: string, input: Input): Promise<unknown> {
    check(action.startsWith('project.'), '未知的项目操作')
    check(!this.#options.reviewCandidate || action !== 'project.accept', '本群由 AI 管理员审核成果，不能人工验收')
    if (action === 'project.reviewDuplicates') {
      check(input.confirmed === true && Object.keys(input).every(k => ['conversationId', 'requestId', 'confirmed'].includes(k)),
        '请确认只检查当前群的重复任务')
      check(this.#options.reviewDuplicates, '本机未启用任务审查')
    }
    if (action === 'project.checklist') {
      const id = text(input.conversationId, '会话')
      this.#channel(id)
      if (this.#projects.getGroup(id).status === 'closed') return this.#projects.closeChecklist(id)
      const snapshot = await this.#projectGrants(id)
      const { grants, pending } = this.#closeItems(id, snapshot)
      return [...this.#projects.closeChecklist(id, grants), ...pending, ...(snapshot?.closed ? [] : grants)]
    }
    return this.#request(action, input)
  }

  /** Only the host can supply a verified sender, room and original public text. */
  async proposeFromMessage(input: Input, message: ProjectMessageSource) {
    return this.#request('project.proposeGoal', input, undefined, message)
  }

  async reviewFromMessage(input: Input, message: ProjectMessageSource) {
    return this.#request('project.reviewDispute', input, undefined, message)
  }

  /** Not exposed as a renderer command. Partners verifies the remote claim and
   * signed reply before calling this. Never dispatch a guest through generate. */
  async receivePartnerResult(result: PartnerResult): Promise<{ taskId: string, version: string }> {
    const partner = structuredClone(result)
    const { grant } = partner
    const reply = await this.#request('partner.receive', {
      conversationId: grant.conversationId, taskId: grant.taskId,
      requestId: 'partner.' + hash([grant.id, grant.taskId]), evidence: hash(partner),
    }, partner)
    check(reply.taskId && reply.version, '外部协作候选缺少回执')
    return { taskId: reply.taskId, version: reply.version }
  }

  async #request(action: string, input: Input, partner?: PartnerResult, message?: ProjectMessageSource,
    review?: Request['review']): Promise<Reply> {
    const id = text(input.conversationId, '会话')
    const publisher = this.#channel(id)
    const requestId = text(input.requestId, '请求编号')
    const key = taskKey(id, requestId)
    const fingerprint = hash(message ? [action, input, message] : [action, input])
    const existing = this.#store.get<Stored>(receipts, key) ?? this.#store.get<Stored>(savedReceipts, key)
    const pending = this.#pending.get(key)
    if (pending || existing) {
      check(fingerprint === (pending ?? existing)!.fingerprint, '同一请求编号不能提交不同的内容')
      // This negative receipt also travels to a different workstation on handoff.
      check(action !== 'project.deliver' || existing?.reply.status !== 'abandoned',
        '原交付已放弃，写入结果未知，请使用新请求')
      return pending ? pending.promise : existing!.reply
    }
    const reservation = this.#store.get<string>(outstanding, key)
    check(!reservation || reservation === fingerprint, '同一请求编号已有交付待核对')
    const closure = this.#store.get<string>(closing, key)
    check(!closure || closure === fingerprint, '同一请求编号已有结项回执待核对')
    const req = { id, action, requestId, key, fingerprint, input: structuredClone(input), partner,
      message: structuredClone(message), review }
    const promise = this.#command(req, publisher).finally(() => this.#pending.delete(key))
    this.#pending.set(key, { id, fingerprint, promise })
    return promise
  }

  async #command(req: Request, publisher: ManagerCard): Promise<Reply> {
    const { id, action, key, input, fingerprint, requestId } = req
    if (action === 'project.close') check(!this.#projects.getGroup(id).parentId, '请在项目大群中结项')
    const isDelivery = ['project.deliver', 'project.backup', 'project.reconcile', 'project.abandonCreate'].includes(action)
    const isGrant = action === 'project.preauthorize' || action === 'project.revokeDelivery'
    const isReview = action === 'project.reviewDuplicates'
    if (isDelivery) check(input.deliveryGrantId === undefined, '交付预授权仅在验收当前候选时使用')
    const partnerId = req.partner?.grant.id ?? (action === 'project.accept'
      ? findTask(this.#projects.getGroup(id), text(input.taskId, '任务')).partner?.grantId : undefined)
    let grant: Collaboration | undefined
    if (partnerId) {
      grant = await this.#options.partnerGrant?.(id, partnerId)
      check(grant && grant.id === partnerId && grant.status === 'active' &&
        grant.requesterId === this.#owner && grant.conversationId === id &&
        grant.taskId === input.taskId && grant.ownerId !== this.#owner &&
        this.#options.finishPartner, '请重新核实当前外部协作授权')
    }
    await this.#authorize(id, isReview ? 'generate' : action === 'project.close' ? 'close' : isDelivery || isGrant ? 'deliver' : 'dispatch')
    this.#channel(id)
    check(!this.#frozen.has(id), '本群已暂停调度，等待交接确认')
    const group = this.#projects.getGroup(id)
    check(group.status === 'active', '项目未运行或已经结项')
    const snapshot = action === 'project.close' ? await this.#prepareClose(req) : undefined
    let result: Result
    if (isDelivery) {
      result = this.#deliver(req, group)
    } else {
      result = this.#flow.transaction(() => {
        let outcome: Result
        if (req.partner) {
          check(grant && hash(grant) === hash(req.partner.grant), '外部协作条件已变化')
          outcome = this.#receivePartner(req, group, req.partner)
        } else if (isReview) {
          // The ordinary project round is the current group. No renderer-selected round or sibling groups.
          const threshold = customizationOf(this.#options.settings?.()).duplicateThreshold
          const status = new TaskReviewer(this.#store, this.#scheduler(id), { threshold }).reviewStatus(this.#owner, id)
          outcome = status === 'ready' ? { reply: { status: 'requested' }, reviewRound: id } : { reply: { status } }
        } else if (isGrant) {
          const create = action === 'project.preauthorize'
          if (create) preauthorizeDelivery(this.#store, this.#options, id, input)
          else revokeDelivery(this.#store, this.#options, id, input)
          // Only command receipts travel with a handoff. The destination and
          // its authority stay in this device's workspace.
          outcome = { reply: { status: create ? 'authorized' : 'revoked' } }
        } else if (action === 'project.plan' || action === 'project.direct') outcome = this.#plan(req, group)
        else if (['project.setPlanReview', 'project.approvePlan', 'project.rejectPlan'].includes(action)) {
          outcome = this.#planReview(req, group)
        } else if (action === 'project.close') outcome = this.#close(req, snapshot)
        else if (['project.proposeGoal', 'project.decideGoal', 'project.grantGoalEditor'].includes(action)) {
          outcome = this.#goal(req, group)
        } else if (action === 'project.resolveDispute' || action === 'project.reviewDispute') {
          outcome = this.#resolve(req, group)
        } else outcome = this.#change(req, action === 'project.reassign' || action === 'project.accept'
          ? this.#projects.getGroup(id) : group, grant)
        this.#store.set(receipts, key, { fingerprint, reply: outcome.reply })
        return outcome
      })
    }
    if (req.review?.decision === 'deliver') this.#flushReplies(this.#projects.getGroup(id))
    if (result.deliveryGrantId) result = await this.#deliverAccepted(req, result, result.deliveryGrantId)
    const stage = result.announce ? 'assigned' : result.publicStage
    const changes = stage && result.note && this.#channels.get(id) === publisher
      ? publicUpdate(this.#store, this.#channel(id), this.#projects.getGroup(id),
        result.reply.taskIds ?? (result.reply.taskId ? [result.reply.taskId] : []), stage) : undefined
    if (this.#options.checkpoint && (action === 'project.accept' || isDelivery && action !== 'project.backup')) {
      // The decision and its original command receipt have already committed.
      // Losing synchronization must neither roll them back nor repeat a write.
      this.#pending.get(key)!.committed = true
      const synced = await this.#options.checkpoint(id).catch(() => false)
      if (!synced && result.note) result.note += '本机记录尚待同步，换机前请核对原设备。'
      if (this.#stopped || this.#frozen.has(id)) return result.reply
    }
    if (result.reviewRound) this.#reviewRound(id,result.reviewRound)
    if (isReview) return result.reply
    for (const stopped of result.stop ?? []) this.#active.get(taskKey(id, stopped))?.abort.abort()
    for (const work of result.interrupted ?? []) work.abort.abort()
    if (action === 'project.reassign') {
      // Both services have revoked the old ticket. An unresponsive generator
      // cannot hold this task's slot or later delete the replacement worker.
      const previous = taskKey(id, result.reply.taskId!)
      const work = this.#active.get(previous)
      this.#active.delete(previous)
      work?.abort.abort()
    } else if (action === 'project.pause' || action === 'project.pausePrivate') {
      this.#active.get(taskKey(id, text(input.taskId, '任务')))?.abort.abort()
    } else if (action === 'project.close') {
      for (const roomId of this.#channels.keys()) {
        if (this.#projects.getGroup(roomId).projectId === id) this.#stopCandidateReviews(roomId)
      }
      for (const work of this.#active.values()) {
        if (this.#projects.getGroup(work.id).projectId === id) work.abort.abort()
      }
    }
    if (result.note) {
      const sent = await this.#post(id, result.note, result.announce ?? requestId, publisher, result.author)
      if (typeof sent === 'object' && !this.#stopped && this.#channels.get(id) === publisher) changes?.()
      if (sent && result.effect && !this.#frozen.has(id)) {
        await this.#post(id, result.effect, 'impact-' + requestId, publisher)
      }
      if (!this.#stopped && result.announce) {
        this.#flow.transaction(() => {
          for (const taskId of result.reply.taskIds!) {
            const detail = this.#detail(id, taskId)
            if (detail.announcement !== result.announce) continue
            if (sent) {
              delete detail.announcement
              this.#save(id, taskId, detail)
            } else {
              const task = findTask(this.#projects.getGroup(id), taskId)
              if (task.status === 'assigned' || task.status === 'waiting') {
                this.#pause(id, task, '计划发布未确认，请核对群内分工后重试')
                this.#flow.record(id, task.id, 'pendingPlan')
              }
            }
          }
          if (sent) this.#store.delete(announcements, taskKey(id, result.announce!))
        })
      }
    }
    this.#drain()
    if (result.finish) await this.#finishPartner(id, result.finish)
    const delivery = result.delivery
    if (delivery && delivery.backup !== 'local' && !this.#stopped) {
      let status: string
      try {
        await this.#authorize(id, 'deliver')
        status = await backUp(this.#store, this.#options, delivery)
      } catch {
        status = 'retry'
      }
      if (!this.#stopped) {
        const detail = this.#detail(id, delivery.taskId)
        detail.backup = status
        result.reply.backup = status
        this.#store.transaction(() => {
          this.#save(id, delivery.taskId, detail)
          this.#note(id, backupLabel(status))
          this.#store.set(receipts, key, { fingerprint, reply: result.reply })
        })
      }
    }
    return result.reply
  }

  #receivePartner(req: Request, group: ProjectGroup, input: PartnerResult): Result {
    const { id, requestId } = req
    const { grant } = input
    check(group.parentId && !this.#channel(id).agents.includes(grant.agentId),
      '外部协作仅接收任务小群中已核验的受托候选')
    const body = text(input.text, '受托候选正文', 4000000)
    const ref = randomUUID()
    const version = 'v1'
    const runId = 'partner.' + hash([grant.id, input.requestId, input.replyId])
    const doc: Version = { text: body, digest: digest(body), at: this.#now(), version, runId,
      basis: this.#options.basis?.(id) }
    const task = this.#projects.receivePartnerResult(id, this.#owner, {
      grant, agentName: text(input.agentName, '受托人'), requestId: text(input.requestId, '委托消息'),
      replyId: text(input.replyId, '候选消息'), title: text(input.title, '委托要求', 100000),
      submission: { version, result: ref, evidence: hash([runId, doc.digest, grant]) },
    })
    // This is a local receipt and review. The guest remains the author in the
    // project and never receives a local scheduler ticket or execution rights.
    this.#dispatch(id, requestId, [{ ...task, assigneeId: this.#owner }])
    const scheduler = this.#scheduler(id)
    const ticket = scheduler.claim(task.id, this.#owner, runId)
    scheduler.submit(ticket, { ref, version })
    this.#store.set(docs, ref, doc)
    this.#flow.record(id, task.id, 'external', version)
    return { reply: { taskId: task.id, version }, note: this.#options.reviewCandidate
      ? '外部协作成果已送本群 AI 管理员审核。' : '已收到外部协作候选，请在任务中核对并验收。' }
  }

  async #finishPartner(id: string, task: ProjectTask) {
    const grantId = task.partner?.grantId
    if (!grantId || !task.accepted || this.#stopped || this.#frozen.has(id)) return
    const key = taskKey(id, grantId)
    if (this.#finishing.has(key) || !this.#detail(id, task.id).partnerFinish) return
    this.#finishing.add(key)
    try {
      await this.#authorize(id, 'dispatch')
      check(this.#options.finishPartner, '当前设备尚未连接协作服务')
      await this.#options.finishPartner(id, grantId)
      if (this.#stopped) return
      const updated = this.#detail(id, task.id)
      delete updated.partnerFinish
      this.#save(id, task.id, updated)
    } catch {
      // The durable flag survives a lost acknowledgement. The next authorized
      // host review checks the same grant without accepting or executing again.
    } finally {
      this.#finishing.delete(key)
    }
  }

  #goal(req: Request, group: ProjectGroup): Result {
    const { id, input, action, requestId, message } = req
    const { humans } = this.#channel(id)
    if (action === 'project.grantGoalEditor') {
      const editor = text(input.editorId, '成员')
      check(humans.includes(editor) && typeof input.allowed === 'boolean', '请核对本群真人成员及授权范围')
      this.#projects.grantGoalEditor(id, this.#owner, editor, input.allowed)
      const name = group.members.find(m => m.id === editor)!.name
      const note = input.allowed ? '群主已授权 ' + name + ' 提出目标变更。' : '群主已收回 ' + name + ' 的目标变更权限。'
      this.#note(id, note)
      return { reply: { status: input.allowed ? 'granted' : 'revoked' }, note }
    }
    if (action === 'project.proposeGoal') {
      const proposal = propose(this.#projects, group, humans, requestId, input, message)
      const reply = { proposalId: proposal.id, status: proposal.status, goalVersion: group.goalVersion }
      if (group.goals.some(g => g.id === proposal.id)) return { reply }
      if (proposal.status === 'suggested') return { reply, note: '已记录目标建议，当前交付要求不变。' }
      const interrupted: Work[] = []
      for (const scope of this.#goalScopes(id)) {
        for (const task of scope.tasks) {
          if (!task.blockers.includes('目标待裁定')) continue
          const room = scope.groupId
          check(!this.#detail(room, task.id).pending, '该范围内有交付待核对，请先查原回执')
          if (task.status !== 'running') continue
          this.#pause(room, task)
          this.#save(room, task.id, { ...this.#detail(room, task.id), goalHold: true })
          this.#flow.record(room, task.id, 'pendingGoal')
          const work = this.#active.get(taskKey(room, task.id))
          if (work) interrupted.push(work)
        }
      }
      const intro = proposal.status === 'conflict' ? '目标存在分歧，请群主一并裁定。' : '有目标变更待核实。'
      return { reply, interrupted, note: intro + '受影响的工作已暂停，现有候选仅供预览。' }
    }

    const decision = goalDecision(group, input)
    const decided = this.#projects.decideGoal(id, this.#owner, decision)
    const changed = decided.goal !== group.goal && affectedByCorrections(group.tasks, group.goals
      .filter(goal => decision.ids.includes(goal.id)).flatMap(goal => goal.affected ?? group.tasks.map(t => t.id)))
    const prior = new Map(group.tasks.map(t => [t.id, t]))
    const stop: string[] = []
    for (const task of decided.tasks) {
      if (task.status !== 'cancelled' || prior.get(task.id)?.status === 'cancelled') continue
      const detail = this.#detail(id, task.id)
      check(!detail.pending && !detail.partnerFinish, '请先核实交付和外部协作回执')
      check(!group.disputes.some(d => d.taskId === task.id && d.status !== 'resolved'), '请先处理有关任务的专业分歧')
      this.#scheduler(id).cancel(task.id, this.#owner, '目标已调整，撤下原安排')
      this.#flow.record(id, task.id, 'stopped')
      if (prior.get(task.id)?.status === 'running') stop.push(task.id)
      this.#saveCancelled(id, task.id, detail)
    }
    // A root decision can release a subgroup. Other disputes and private stops
    // retain their own authority and cannot be released by deciding this goal.
    for (const scope of this.#goalScopes(id)) {
      for (const task of scope.tasks) {
        if (task.status !== 'paused') continue
        const detail = this.#detail(scope.groupId, task.id)
        if (changed && (scope.groupId !== id || changed.has(task.id))) {
          this.#reviseWaits(scope, task, detail)
        }
        if (task.blockers.includes('目标待裁定') || !detail.goalHold) continue
        this.#resume(scope.groupId, task, detail)
        this.#flow.record(scope.groupId, task.id, 'resumed')
      }
    }
    return { reply: { status: 'resolved', goalVersion: decided.goalVersion }, stop,
      note: '群主已裁定目标 v' + decided.goalVersion + '，当前要求为「' + decided.goal + '」。' }
  }

  #goalScopes(id: string) {
    return this.#projects.listGroups().filter(g => (g.groupId === id || g.parentId === id) &&
      this.#channels.has(g.groupId) && g.status === 'active')
  }

  #resolve(req: Request, group: ProjectGroup): Result {
    const { id, input, action, message, requestId } = req
    const disputeId = text(input.disputeId, '争议编号')
    const dispute = group.disputes.find(d => d.id === disputeId)
    check(dispute, '本群没有这项专业分歧')
    const task = findTask(group, dispute.taskId)
    check(task.status === 'submitted' && task.submission?.version === dispute.version &&
      (input.taskId === undefined || input.taskId === task.id) &&
      (input.version === undefined || input.version === dispute.version), '复核版本已变化')
    const reply: Reply = { disputeId, taskId: task.id }
    if (action === 'project.reviewDispute') {
      const { source, resolved } = reviewEvidence(group, dispute, this.#channel(id).humans, input, message)
      check(!this.#store.entries<Stored>(receipts).some(([key, saved]) =>
        saved.reply.messageId === source.id && JSON.parse(key)[0] === id), '该复核发言已采纳，请选择本次复核的新发言')
      reply.messageId = source.id
      reply.status = this.#projects.reviewDispute(id, disputeId, source.authorId, source.text, resolved).status
    } else {
      check(typeof input.needsRevision === 'boolean', '请确认是否要求修订')
      reply.status = this.#projects.resolveDispute(id, disputeId, this.#owner,
        text(input.decision, '裁定意见', 16000), input.needsRevision).status
    }
    const updated = this.#projects.getGroup(id)
    const current = findTask(updated, task.id)
    const title = '「' + this.#noticeTitle(updated, current) + '」'
    if (!current.submission) {
      // ProjectService withdraws the candidate only after *all* disputes for
      // this version are resolved. Keep the scheduler in that same transaction.
      const scheduler = this.#scheduler(id)
      scheduler.requestChanges(task.id, this.#owner, dispute.version, '按群主裁定修订')
      scheduler.rework(task.id, this.#owner, dispute.version, requestId)
      return { reply, note: title + '原候选已撤回，修订后须重新验收。' }
    }
    const pending = updated.disputes.some(d => d.taskId === task.id && d.status !== 'resolved')
    return { reply, note: title + (reply.status === 'owner' ? '复核后仍有分歧，请群主裁定。'
      : pending ? '尚有其他分歧待处理。'
        : this.#options.reviewCandidate ? '分歧已解决，当前候选将由 AI 管理员重新审核。'
        : this.#channel(id).ownerOnly ? '分歧已解决，请重新验收当前候选。' : '分歧已解决，待群主重新验收当前候选。') }
  }

  #planReview(req: Request, group: ProjectGroup): Result {
    const { id, input, action } = req
    check(input.confirmed === true, '请确认本次计划审批操作')
    if (action === 'project.setPlanReview') {
      check(typeof input.enabled === 'boolean', '请选择是否先审批计划')
      this.#projects.setPlanReview(id, this.#owner, input.enabled)
      return { reply: { status: input.enabled ? 'enabled' : 'disabled' } }
    }
    const planId = text(input.planId, '计划编号')
    const plan = group.plans.find(p => p.id === planId)
    check(plan?.status === 'review' && plan.goalVersion === input.goalVersion, '待批计划已变化，请刷新核对')
    const tasks = plan.taskIds.map(taskId => findTask(group, taskId)).filter(t => t.status !== 'cancelled')
    const direct = tasks.some(task => this.#detail(id, task.id).sourceMessageId)
    if (action === 'project.rejectPlan') {
      const removed = this.#projects.rejectPlan(id, planId, this.#owner)
      const scheduler = this.#scheduler(id)
      for (const task of removed) {
        scheduler.cancel(task.id, this.#owner, '群主已拒绝计划')
        this.#saveCancelled(id, task.id, this.#detail(id, task.id))
        this.#flow.record(id, task.id, 'denied')
      }
      return { reply: { status: 'rejected', taskIds: removed.map(t => t.id) },
        note: direct ? '群主已拒绝本次分工，待批工作已撤销。' : undefined }
    }
    check(tasks.length && tasks.every(t => this.#channel(id).agents.includes(t.assigneeId) &&
      t.blockers.every(reason => ['计划待审批', '等待前置成果'].includes(reason))),
    '请先核对当前目标、执行者及调度权限，或拒绝计划后重新安排')
    this.#projects.approvePlan(id, planId, this.#owner)
    for (const task of tasks) this.#flow.record(id, task.id, 'assigned')
    const scheduler = this.#scheduler(id)
    scheduler.refresh(this.#owner)
    const reviewRound = scheduler.get(tasks[0].id, this.#owner).roundId
    if (direct) {
      const taskIds = tasks.map(task => task.id)
      publicUpdate(this.#store, this.#channel(id), this.#projects.getGroup(id), taskIds, 'assigned')()
      return { reply: { status: 'approved', taskIds }, note: '群主已批准本次分工，将按原消息执行。', reviewRound }
    }
    const result = this.#publishPlan(req, group, tasks, reviewRound)
    result.reply.status = 'approved'
    return result
  }

  #plan(req: Request, group: ProjectGroup, previousTask?: string): Result {
    const { id, input, action, requestId } = req
    const channel = this.#channel(id)
    let tasks: ProjectTask[]
    const comparisons = new Map<string, TaskComparison>()
    if (action === 'project.direct') {
      const agentId = text(input.agentId, '执行者')
      check(channel.agents.includes(agentId), '请选择本群内已授权的本人智能体')
      const origin = input.origin ?? 'project'
      check(origin === 'project', '仅接受当前群内的真人直接指派')
      const original = group.requests.find(r => (references(r, input.replyTo) || r.messageId === requestId) &&
        r.authorId === this.#owner && r.part.id === 'open' && !r.taskId)
      const requirement = text(input.text, '任务内容', 64000)
      tasks = original ? [this.#projects.clarify(id, original.messageId, original.part.id,
        this.#owner, requirement, agentId)] : this.#projects.receiveMessage(id, {
        id: requestId, authorId: this.#owner, source: 'project',
        parts: [{ id: 'direct', text: requirement, assigneeId: agentId, confirmed: true }],
      })
    } else {
      check(input.expectedReview === undefined || input.expectedReview === group.reviewPlans,
        '计划审批设置已变化，请重新核对发布方式')
      const parsed = planSteps(input)
      check(!requestId.startsWith('schedule.plan.') || !parsed.some(step => step.comparison),
        '周期任务须沿用原安排，不可另附分工')
      // Keep review evidence out of the execution contract and public plan.
      const steps = parsed.map(({ comparison: _comparison, ...step }) => step)
      check(steps.every(s => channel.agents.includes(s.assigneeId)), '请先核对执行者的群成员资格与协作授权')
      const plan = this.#projects.publishPlan(id, this.#owner, { id: requestId, steps })
      // Only the host's retry path can provide the original, already approved work.
      if (previousTask && plan.status === 'review') this.#projects.approvePlan(id, plan.id, this.#owner)
      const published = this.#projects.getGroup(id)
      tasks = plan.taskIds.map(taskId => findTask(published, taskId))
      parsed.forEach(({ comparison }, i) => {
        if (!comparison) return
        const { division, ...known } = comparison
        const planItem = plan.taskIds[i]
        comparisons.set(planItem, { ...known, ...(division && { division: { ...division, planItem } }) })
      })
    }
    check(tasks.every(task => !task.blockers.includes('目标待裁定')), '目标待裁定，暂缓受影响的派工')
    const reviewRound = this.#dispatch(id, requestId, tasks, { comparisons, previousTask })
    const taskIds = tasks.map(task => task.id)
    const direct = action === 'project.direct'
    if (direct) {
      const assigned = this.#projects.getGroup(id).requests
      for (const task of tasks) {
        const source = assigned.find(r => r.taskId === task.id && r.status === 'assigned' &&
          r.authorId === this.#owner && r.messageId === task.origin?.messageId &&
          r.part.id === task.origin.partId)
        check(source && (source.messageId === requestId ||
          source.part.id === 'open' && references(source, input.replyTo)), '未找到本次指派的原消息')
        // A clarification is assigned by its new signed reply. Do not attach
        // files from the earlier question or from any quoted message.
        const sourceMessageId = source.part.id === 'direct' ? source.messageId : requestId
        this.#save(id, task.id, { sourceMessageId, history: [] })
      }
    }
    const reply = { taskIds, taskId: taskIds[0] }
    if (tasks.some(task => task.blockers.includes('计划待审批'))) {
      for (const taskId of taskIds) this.#flow.record(id, taskId, 'approval')
      if (!direct) for (const taskId of taskIds) this.#save(id, taskId, { history: [] })
      return { reply: { ...reply, status: 'review' },
        note: direct ? '已收到点名分工，等待群主在「任务 → 计划审批」中批准，暂未开工。' : undefined }
    }
    for (const taskId of taskIds) this.#flow.record(id, taskId, direct ? 'direct' : 'assigned')
    if (!direct) return this.#publishPlan(req, group, tasks, reviewRound, previousTask)
    // A direct assignment already has a verified original group message.
    publicUpdate(this.#store, channel, this.#projects.getGroup(id), taskIds, 'assigned')()
    return { reply, reviewRound }
  }

  #publishPlan(req: Request, group: ProjectGroup, tasks: ProjectTask[], reviewRound: string, previousTask?: string): Result {
    const { id, requestId } = req
    const taskIds = tasks.map(task => task.id)
    for (const taskId of taskIds) this.#save(id, taskId, { ...this.#detail(id, taskId), announcement: requestId })
    const names = new Map(group.members.map(m => [m.id, m.name]))
    const prior = previousTask && findTask(group, previousTask)
    const note = this.#announcement(req, taskIds, quote => '工作计划\n' + tasks.map((t, i) => {
      const title = prior ? this.#noticeTitle(group, prior, quote, t.id) : t.title
      return (i + 1) + '. ' + (title.length > 260 ? Array.from(title).slice(0, 250).join('') + '…' : title) +
        ' · ' + names.get(t.assigneeId) + (t.dueAt ? ' · 截止 ' + new Date(t.dueAt).toLocaleString('zh-CN') : '') +
        (t.dependsOn.length ? '（等待 ' + t.dependsOn.length + ' 项前置成果）' : '')
    }).join('\n'))
    return { reply: { taskIds, taskId: taskIds[0] }, note, announce: requestId, reviewRound }
  }

  #reviewRound(id:string,round:string){
    if (!this.#options.reviewDuplicates) return
    // A review is advisory. A slow or unavailable model cannot hold the dispatch queue.
    const review: Promise<void> = Promise.resolve().then(() => {
      if (!this.#stopped && !this.#frozen.has(id)) return this.#options.reviewDuplicates?.(this.#scheduler(id), round)
    }).catch(() => undefined).finally(() => this.#duplicateReviews.delete(review))
    this.#duplicateReviews.set(review, id)
  }

  #dispatch(id: string, requestId: string, tasks: ProjectTask[], options: {
    comparisons?: Map<string, TaskComparison>, previousTask?: string, supersedes?: string
  } = {}) {
    for (const task of tasks) for (const dep of task.dependsOn) {
      check(!this.#detail(id, dep).successor, '该前置成果已有修订任务，请选择新版')
    }
    const scheduler = this.#scheduler(id)
    const { comparisons, supersedes } = options
    const previousId = supersedes ?? options.previousTask
    const previous = previousId ? scheduler.get(previousId, this.#owner) : undefined
    const roundId = previous ? previous.roundId :
      requestId.startsWith('schedule.plan.') && tasks.length === 1 &&
      tasks[0].id === 'schedule.task.' + requestId.slice('schedule.plan.'.length) ? requestId : id
    const batch = scheduler.dispatch({
      sourceId: this.#owner, requestId, roundId,
      tasks: tasks.map(t => ({
        id: t.id, requirement: t.title, assignee: t.assigneeId, acceptance: true, supersedes,
        // Never copy a former assignee's evidence or superseded input version into a new assignment.
        comparison: previous && previous.assignee === t.assigneeId &&
          previous.dependencies?.length === t.dependsOn.length &&
          previous.dependencies.every((edge, index) => edge.taskId === t.dependsOn[index])
          ? previous.comparison : comparisons?.get(t.id),
        dependencies: t.dependsOn.map(taskId => ({ taskId, needsResult: true })),
      })),
    })
    check(batch.status !== 'rejected', '计划超出当前可执行范围，请分批安排')
    const { onTaskAssigned, onRevision } = this.#options
    for (const task of tasks) {
      if (task.assigneeId === this.#owner || task.partner || task.id === previousId) continue
      if (previous && previousId && task.assigneeId === previous.assignee && onRevision) {
        this.#store.transaction(() => onRevision(id, previousId, task.id))
      } else if (onTaskAssigned) {
        this.#store.transaction(() => onTaskAssigned(id, task.id, task.assigneeId))
      }
    }
    return roundId
  }

  #change(req: Request, group: ProjectGroup, grant?: Collaboration): Result {
    const { input, action, id } = req
    const task = findTask(group, text(input.taskId, '任务'))
    check(!task.blockers.includes('计划待审批'), '请先在计划审批中批准或拒绝这份计划')
    const detail = this.#detail(id, task.id)
    const s = this.#scheduler(id)
    const reply: Reply = { taskId: task.id }
    const owner = this.#owner
    check(!detail.pending, '原交付尚未核对')
    if (action === 'project.reply') {
      const fields = ['conversationId', 'taskId', 'version', 'expectedAssigneeId', 'text', 'requestId', 'replyMessageId']
      check(Object.keys(input).every(key => fields.includes(key)), '请核对任务回复内容')
      const question = detail.question
      const supplementId = this.#supplementId(group, task, detail)
      const version = task.status === 'paused' ? question?.version ?? supplementId :
        task.status === 'submitted' ? task.submission?.version : undefined
      check(!detail.successor && version && input.version === version, '候选版本、待补充问题或受阻记录已变化，请重新核对')
      check(!task.partner && !task.partnerHistory?.length && input.expectedAssigneeId === task.assigneeId &&
        this.#channel(id).agents.includes(task.assigneeId), '请核对原执行者，只能回复本群已授权的本人智能体')
      check(task.blockers.every(reason => (question || supplementId) && reason === '主动暂停'), '请先处理任务的等待条件或待裁定事项')
      check(task.dependsOn.every(dep => this.#usable(group, dep)), '前置成果需要重新核对')
      const answer = text(input.text, '任务回复', 8000)
      this.#flow.record(id, task.id, 'supplement')
      const review = this.#options.reviewCandidate && this.#journal.view(group, task, this.#channel(id).managerId ?? group.adminId)
      const turn = { version, expectedAssigneeId: task.assigneeId, text: answer, requestId: req.requestId,
        ...(review?.state === 'awaitingReply' && review.reason && { managerQuestion: review.reason }) }
      if (supplementId) {
        check(input.replyMessageId === undefined, '请在任务详情中补充资料')
        const blocked = { reason: detail.failure!, previousVersion: task.priorSubmissions.at(-1)?.version }
        detail.replies = [...detail.replies ?? [], { ...turn, blocked }]
        this.#resume(id, task, detail)
        return { reply }
      }
      if (question) {
        check(detail.pauseId && !detail.waits && !detail.goalHold, '等待补充的记录已变化')
        const replyMessageId = input.replyMessageId === undefined ? undefined : text(input.replyMessageId, '群内回复编号')
        check(!replyMessageId || question.messageId && detail.sourceMessageId &&
          !detail.replies?.some(r => r.replyMessageId === replyMessageId), '请回复当前问题')
        detail.replies = [...detail.replies ?? [], { ...turn, question, ...(replyMessageId && { replyMessageId }) }]
        delete detail.question
        this.#resume(id, task, detail)
        return { reply }
      }
      check(input.replyMessageId === undefined, '群内回复仅可用于待补充的问题')
      this.#fresh(id, this.#doc(task))
      this.#projects.requestRevision(id, task.id, owner, '群主已回复，交由原执行者继续处理')
      s.requestChanges(task.id, owner, version, '群主回复')
      s.rework(task.id, owner, version, req.requestId)
      this.#save(id, task.id, { ...detail, replies: [...detail.replies ?? [], turn] })
      return { reply }
    }
    check(!detail.question || action === 'project.reportRisk', '请先回复执行者需要补充的问题')
    if (action === 'project.reassign') {
      const fields = ['conversationId', 'requestId', 'taskId', 'expectedAssigneeId', 'attempt',
        'nudgedAt', 'assigneeId', 'reason', 'confirmed']
      check(Object.keys(input).every(key => fields.includes(key)) && input.confirmed === true,
        '请确认原执行者无法继续，且没有已完成或待核对的外发和写入')
      const next = text(input.assigneeId, '接手人')
      const reason = text(input.reason, '无法继续的原因', 1000).trim()
      const offer = this.#reassignment(group, task, detail)
      check(offer && input.expectedAssigneeId === task.assigneeId && input.attempt === task.attempt &&
        input.nudgedAt === task.nudgedAt, '请先催问并核实当前执行资格、进展和交付状态，任务变化后需重新确认')
      check(offer.choice.candidates.includes(next), '请改派给本群其他已授权的本人智能体')
      this.#projects.markUnavailable(id, task.id, owner, reason)
      const updated = this.#projects.reassign(id, task.id, owner, next)
      check(updated.status === 'assigned' && !updated.blockers.length, '接手人的执行授权已变化')
      s.reassign(task.id, owner, next, offer.scheduled.assignmentRev)
      this.#flow.record(id, task.id, 'reassigned')
      if (this.#options.onReassign) {
        this.#store.transaction(() => this.#options.onReassign!(id, task.id, task.assigneeId, next))
      }
      const taskIds = [task.id]
      const name = group.members.find(m => m.id === next)!.name
      const note = this.#announcement(req, taskIds, quote =>
        '「' + this.#noticeTitle(group, task, quote) + '」已改派给' + name + '，原执行资格已收回。')
      delete detail.followUp
      detail.announcement = req.requestId
      this.#save(id, task.id, detail)
      return { reply: { ...reply, status: 'reassigned', taskIds }, note, announce: req.requestId,
        reviewRound: offer.scheduled.roundId }
    }
    if (action === 'project.reportRisk') {
      check(!detail.successor && !task.deliveryReceipt && task.status !== 'cancelled', '当前安排已结束')
      const reason = text(input.reason, '延期原因、影响和处理建议', 16000)
      this.#projects.reportRisk(id, task.id, owner, reason)
      return { reply, note: '「' + this.#noticeTitle(group, task) + '」有延期风险。' + reason +
        (this.#revision(group, task) ? '。当前' : '。原') + '交付要求不变，候选可先预览，调整交期请群主确认。' }
    }
    if (action === 'project.openDispute') {
      check(input.version !== undefined, '请先核对争议版本')
      const version = requireVersion(task, input)
      check(!detail.successor && !task.deliveryReceipt && ['accepted', 'submitted'].includes(task.status),
        '请核对当前未交付候选')
      check(!task.blockers.includes('目标待裁定'), '目标待裁定，请先核对目标再发起复核')
      check(!task.partner && task.assigneeId !== owner, '外部协作成果需要原派工方重新委托复核')
      const issue = text(input.issue, '专业分歧', 16000)
      const reviewer = input.reviewerId === undefined ? undefined : text(input.reviewerId, '独立复核人')
      // A completed scheduler result is immutable. Reopen the exact bytes as
      // a linked candidate, invalidating old consumers before asking for review.
      const copy = task.status === 'accepted' ? this.#revise(req, group, task, detail, true) : undefined
      const taskId = copy?.reply.taskId ?? task.id
      const dispute = this.#projects.openDispute(id, taskId, owner, issue, reviewer)
      const name = group.members.find(m => m.id === dispute.reviewerId)?.name
      return { reply: { taskId, version, disputeId: dispute.id, status: dispute.status }, stop: copy?.stop,
        note: '「' + this.#noticeTitle(group, task, undefined, taskId) + '」' + version + ' 存在专业分歧。' + issue +
          (name ? '。请 @' + name + ' 独立核对依据并在本群回复。' : '。无可用独立复核人，请群主裁定。') }
    }
    if (action === 'project.pausePrivate' || action === 'project.relayPause') {
      // The host validates the private AI conversation independently. The public
      // impact question is made solely from work already visible in the group.
      check(text(input.privateConversationId, '私聊会话') !== id && input.agentId === task.assigneeId &&
        this.#channel(id).agents.includes(task.assigneeId), '请选择该智能体在本群负责的任务')
      const fields = ['privateConversationId', 'conversationId', 'requestId', 'taskId', 'agentId', 'version']
      check(Object.keys(input).every(key => fields.includes(key)), '停工请求不接受私聊正文或原因')
      if (action === 'project.relayPause') {
        if (task.pause?.authorizedRelay) return { reply }
        this.#projects.relayPause(id, task.id, owner)
        return { reply, author: task.assigneeId, publicStage: 'paused', note: '经群主同意转达，暂停「' + this.#noticeTitle(group, task, false) + '」。' }
      }
      if (task.pause?.private) return { reply }
      check(!task.pause, '该任务已暂停')
      this.#pause(id, task, undefined, true)
      this.#flow.record(id, task.id, 'paused')
      const downstream = group.tasks.filter(t => t.dependsOn.includes(task.id) && t.status !== 'cancelled')
      const impact = downstream.length ? '有 ' + downstream.length + ' 项工作直接依赖此结果，需等待。'
        : '当前没有其他工作直接依赖此项。'
      return {
        reply, author: task.assigneeId,
        note: '@管理员 我暂停「' + this.#noticeTitle(group, task, false) + '」会影响哪些工作？是否需要群主确认？',
        effect: impact + '独立步骤照常进行，调整交期或分工需群主确认。',
      }
    }
    if (detail.waits && (action === 'project.pause' || action === 'project.satisfy')) {
      this.#reviseWaits(group, task, detail, true)
    }
    if (action === 'project.pause') {
      const kinds = requestedWaits(input.waits)
      const paused = task.status === 'paused'
      const expectedId = confirmationId(detail)
      check(input.pauseId === undefined || input.pauseId === expectedId, '暂停记录已变化，请重新核对')
      if (paused) {
        check(!kinds.length || input.pauseId === expectedId, '追加条件前请先核对本次暂停')
        delete detail.goalHold
        if (kinds.length || detail.waits) {
          if (!detail.waits) {
            detail.waitBasis = waitBasis(id, this.#options.basis?.(id))
            detail.initialWaitBasis = detail.waitBasis
          }
          hold(s, owner, task.id, detail, kinds.length ? kinds : ['manual'])
          delete detail.modelBlockId
        }
        this.#save(id, task.id, detail)
      } else {
        this.#pause(id, task, undefined, false, kinds)
        this.#flow.record(id, task.id, 'paused')
      }
      reply.pauseId = confirmationId(this.#detail(id, task.id))
      if (task.pause?.private && !task.pause.authorizedRelay) return { reply }
      return { reply, publicStage: 'paused', note: '已暂停「' + this.#noticeTitle(group, task) + '」。' }
    }
    if (action === 'project.resume' || action === 'project.retry' || action === 'project.satisfy') {
      if (action === 'project.satisfy' && !detail.pauseId && task.status !== 'cancelled' &&
        alreadyReleased(s.get(task.id, owner), input)) return { reply: { ...reply, status: 'resumed' } }
      check(task.status === 'paused' && detail.pauseId, '当前任务未暂停')
      if (action === 'project.satisfy') {
        const result = satisfy(s, owner, task.id, detail, input, req.requestId, req.fingerprint)
        reply.status = result.pending ? 'paused' : 'resumed'
        if (result.duplicate) return { reply }
        if (result.pending) {
          if (result.kind === 'manual') {
            // Unfinished prerequisites may still arrive. Already accepted
            // inputs, however, must be current before consenting to a restart.
            const dependsOn = task.dependsOn.filter(dep => findTask(group, dep).status === 'accepted')
            this.#latestInputs(group, { ...task, dependsOn })
          }
          this.#note(id, '「' + this.#noticeTitle(group, task) + '」已确认' + waitNames[result.kind] + '，仍有其他等待条件。')
          return { reply }
        }
      } else {
        check(!detail.waits, '请逐项确认本次暂停的等待条件')
        check(input.pauseId === undefined || input.pauseId === detail.pauseId, '暂停记录已变化，请重新核对')
      }
      check(!task.blockers.includes('目标待裁定'), '目标待裁定，暂不能继续')
      check(!this.#active.has(taskKey(id, task.id)), '上次运行尚未停止，请稍后重试')
      check(this.#channel(id).agents.includes(task.assigneeId), '当前执行者已不在授权范围')
      const revisedSources = group.tasks.filter(t => this.#detail(id, t.id).successor).map(t => t.id)
      if (affectedByCorrections(group.tasks, revisedSources).has(task.id)) {
        const dependsOn = this.#latestInputs(group, task)
        this.#projects.retirePaused(id, task.id, owner, task.attempt)
        s.cancel(task.id, owner, '前置成果改版，撤下原分工')
        this.#flow.record(id, task.id, 'stopped')
        const updated = this.#plan({ ...req, action: 'project.plan', input: {
          steps: [{ title: task.title, assigneeId: task.assigneeId, dependsOn, dueAt: task.dueAt }],
        } }, group, task.id)
        const nextId = updated.reply.taskId!
        this.#save(id, nextId, { ...this.#detail(id, nextId), previousTask: task.id, history: detail.history })
        this.#save(id, task.id, { ...detail, successor: nextId, pauseId: undefined, waits: undefined,
          waitBasis: undefined, initialWaitBasis: undefined, failure: undefined })
        return updated
      }
      if (detail.waits) {
        check(task.dependsOn.every(dep => findTask(group, dep).status !== 'accepted' || this.#usable(group, dep)),
          '请先核实并验收新版前置成果')
      }
      this.#resume(id, task, detail)
      this.#flow.record(id, task.id, 'resumed')
      if (detail.announcement) {
        const key = taskKey(id, detail.announcement)
        const pending = this.#store.get<Announcement>(announcements, key)
        check(pending && !this.#pending.has(key), '原计划发布仍待核对')
        const note = this.#channel(id).ownerOnly ? pending.note : pending.restrictedNote ?? pending.note
        return { reply: { ...reply, taskIds: pending.taskIds }, note, announce: detail.announcement }
      }
      return { reply, publicStage: 'resumed', note: '已恢复「' + this.#noticeTitle(group, task) + '」，将按依赖顺序继续。' }
    }
    if (action === 'project.retryReview') {
      const manager = this.#channel(id).managerId
      check(this.#options.reviewCandidate && manager && this.#currentManager(id, this.#channel(id)) &&
        !detail.successor && task.status === 'submitted' &&
        !task.blockers.length && Object.keys(input).every(k => ['conversationId','taskId','version','requestId'].includes(k)) &&
        input.version === task.submission?.version, '请重新打开当前受阻的审核')
      this.#fresh(id, this.#doc(task))
      check(task.dependsOn.every(dep => this.#usable(group, dep)), '前置成果需要重新核对')
      this.#journal.retry(group, task, manager)
      this.#flow.record(id, task.id, 'retryReview', task.submission?.version)
      return { reply: { ...reply, version: requireVersion(task, input) } }
    }
    if (action === 'manager.return') {
      const review = req.review
      check(review && review.current() && review.decision !== 'deliver' && !detail.successor &&
        task.status === 'submitted', '审核已过期')
      const version = requireVersion(task, input)
      const { reason, row } = review
      const title = '「' + this.#noticeTitle(group, task) + '」' + version
      const local = !task.partner && !task.partnerHistory?.length && this.#channel(id).agents.includes(task.assigneeId)
      if (review.decision === 'clarify' && local) {
        this.#journal.finish(id, task.id, row, 'awaitingReply', reason)
        this.#flow.record(id, task.id, 'clarification', version)
        return { reply: { ...reply, version }, publicStage: 'awaitingReply',
          note: title + ' 还缺少必要信息，请在任务详情中回复管理员的问题。' }
      }
      // Do not silently extend an external collaboration or start an endless
      // loop of paid attempts. Preserve the candidate and the requested fix.
      if (!local || row.repairs >= 2) {
        const why = !local ? '请先核对原协作范围并补充成果。' : '已连续补做两次，自动补做暂停。'
        this.#journal.finish(id, task.id, row, 'blocked', reason + ' ' + why)
        this.#flow.record(id, task.id, local ? 'limit' : 'reviewBlocked', version)
        return { reply: { ...reply, version }, publicStage: 'paused',
          note: title + ' 暂未通过管理员审核，详情见任务。' }
      }
      this.#projects.requestRevision(id, task.id, group.adminId, reason)
      s.requestChanges(task.id, owner, version, reason)
      s.rework(task.id, owner, version, req.requestId)
      this.#journal.finish(id, task.id, row, 'revising', reason)
      this.#flow.record(id, task.id, 'changes', version)
      return { reply: { ...reply, version }, publicStage: 'resumed',
        note: title + ' 尚有缺项，AI 管理员已退回原执行者补做。' }
    }
    if (action === 'project.accept') {
      check(!this.#options.reviewCandidate || req.review?.decision === 'deliver' && req.review.current(),
        '需要当前版本的管理员审核结论')
      check(!detail.successor && task.status === 'submitted', '需要当前待验收版本')
      const deliveryGrantId = acceptanceGrant(input)
      const version = requireVersion(task, input)
      check(task.dependsOn.every(dep => this.#usable(group, dep)), '前置成果需要重新核对')
      this.#fresh(id, this.#doc(task))
      const evidence = req.review?.reason ?? '群主核对候选 ' + version + '，确认符合本次工作要求'
      const accepted = req.review
        ? this.#projects.acceptReviewedTask(id, task.id, group.adminId, version, evidence, grant)
        : this.#projects.acceptTask(id, task.id, owner, version, evidence, grant)
      s.accept(task.id, req.review ? group.adminId : owner, version, evidence)
      if (task.partner) this.#save(id, task.id, { ...detail, partnerFinish: true })
      if (req.review) this.#journal.finish(id, task.id, req.review.row, 'delivered', evidence)
      this.#flow.record(id, task.id, req.review ? 'approved' : 'accepted', version)
      // A long report is available here even when no inline chat answer is sent.
      if (req.review) this.#flow.record(id, task.id, 'published', version)
      return { reply: { ...reply, version }, deliveryGrantId, publicStage: req.review ? 'delivered' : 'accepted',
        finish: task.partner ? accepted : undefined,
        note: '「' + this.#noticeTitle(group, task) + '」' + version +
          (req.review ? ' 已由 AI 管理员审核通过并交付，成果见任务详情。' : ' 已验收，尚未写入正式目录。') }
    }
    if (action === 'project.revise') {
      check(!task.blockers.includes('目标待裁定') && !task.blockers.includes('专业分歧待复核'),
        '请先处理目标变更或专业分歧')
      return this.#revise(req, group, task, detail)
    }
    throw new Error('未知的项目操作')
  }

  #interrupt(id: string, task: ProjectTask, failure?: string) {
    const hold = this.#store.get<RecoveryPause>(recoveryPauses, taskKey(id, task.id))
    if (hold && hold.attempt === task.attempt && hold.assignee === task.assigneeId &&
        hold.run === this.#scheduler(id).get(task.id, this.#owner).attempt) {
      this.#pause(id, task, undefined, false, [], hold)
    } else this.#pause(id, task, failure)
  }

  // Authorization is scoped to the group. On loss of that authorization apply
  // its previously projected pauses in export order, not model response order.
  #interruptWorkers(id: string, failed?: ProjectTask) {
    const paused = this.#store.transaction(() => {
      const workers: Work[] = []
      for (const task of this.#projects.getGroup(id).tasks) {
        if (task.status !== 'running') continue
        const key = taskKey(id, task.id)
        const worker = this.#active.get(key)
        if (!worker || worker.task.attempt !== task.attempt || worker.ticket.actorId !== task.assigneeId) continue
        if (failed && failed.id !== task.id) {
          const hold = this.#store.get<RecoveryPause>(recoveryPauses, key)
          if (!hold || hold.assignee !== task.assigneeId || hold.attempt !== task.attempt ||
              hold.run !== worker.ticket.attempt) continue
        }
        this.#interrupt(id, task, '上次执行中断，请核实后重试')
        workers.push(worker)
      }
      return workers
    })
    for (const worker of paused) {
      this.#flow.record(id, worker.task.id, 'interrupted')
      worker.abort.abort()
    }
  }

  #pause(id: string, task: ProjectTask, failure?: string, fromPrivate = false, kinds: WaitKind[] = [], holdPoint?: RecoveryPause) {
    const detail = this.#detail(id, task.id)
    if (task.status === 'paused') return
    const pauseId = holdPoint?.pauseId ?? randomUUID()
    const clock = holdPoint ? () => holdPoint.at : this.#now
    const projects = holdPoint ? this.#projectService(clock) : this.#projects
    projects.pauseTask(id, task.id, this.#owner, fromPrivate)
    this.#store.delete(recoveryPauses, taskKey(id, task.id))
    if (holdPoint) detail.interrupted = true
    detail.pauseId = pauseId
    detail.failure = failure
    this.#save(id, task.id, detail)
    // A persisted pause fence invalidates the old ticket. The live worker is
    // also signalled; its late answer cannot reopen or submit the task.
    const scheduler = this.#scheduler(id, clock)
    if (kinds.length) {
      detail.waitBasis = waitBasis(id, this.#options.basis?.(id))
      hold(scheduler, this.#owner, task.id, detail, kinds)
      this.#save(id, task.id, detail)
    } else scheduler.pause(task.id, this.#owner, { id: pauseId, revision: 1 }, pauseId)
  }

  #reviseWaits(group: ProjectGroup, task: ProjectTask, detail: Detail, onlyIfMemoryChanged = false) {
    const id = group.groupId
    if (!detail.waits) return
    const next = previewWaits(detail, id, this.#options.basis?.(id), !onlyIfMemoryChanged)
    if (next === detail) return
    detail.waitBasis = next.waitBasis
    detail.waits = next.waits
    reviseWaits(this.#scheduler(id), this.#owner, task.id, detail)
    this.#save(id, task.id, detail)
    this.#note(id, '「' + this.#noticeTitle(group, task) + '」的工作依据已变化，请重新确认各项等待条件。')
  }

  #resume(id: string, task: ProjectTask, detail: Detail) {
    check(detail.pauseId, '暂停记录不完整')
    this.#projects.resumeTask(id, task.id, this.#owner)
    const scheduler = this.#scheduler(id)
    if (detail.waits) {
      check(!scheduler.get(task.id, this.#owner).waits.length, '仍有等待条件未满足')
      delete detail.waits
      delete detail.waitBasis
      delete detail.initialWaitBasis
    } else scheduler.resume(task.id, this.#owner, { id: detail.pauseId, revision: 1 })
    delete detail.pauseId
    delete detail.modelBlockId
    delete detail.interrupted
    delete detail.failure
    delete detail.goalHold
    this.#save(id, task.id, detail)
  }

  #revise(req: Request, group: ProjectGroup, task: ProjectTask, detail: Detail, forReview = false): Result {
    const { id, input, requestId } = req
    const original = requireVersion(task, input)
    const owner = this.#owner
    const old = this.#doc(task)
    const content = forReview ? old.text : text(input.text, '修订稿', 4000000)
    check(!detail.successor && (forReview || content !== old.text || old.basis !== this.#options.basis?.(id)),
      '请编辑最新候选并保存实际修改')
    check(!task.partner || task.status === 'accepted', '外部候选返工需由原派工方重新委托')
    // After the collaboration has ended, a manual correction belongs to its
    // actual author. It cannot be signed by or assigned to the former guest.
    const assigneeId = task.partner ? owner : task.assigneeId
    check(assigneeId === owner || this.#channel(id).agents.includes(assigneeId), '修订需要重新核实原执行者')
    const s = this.#scheduler(id)
    const dependsOn = this.#latestInputs(group, task)
    if (forReview) {
      this.#fresh(id, old)
      check(dependsOn.every((dep, i) => dep === task.dependsOn[i]), '前置成果已变化，请先修订')
    }
    const stop: string[] = []
    if (task.status === 'submitted' && dependsOn.every((dep, i) => dep === task.dependsOn[i])) {
      this.#projects.requestRevision(id, task.id, owner, '群主提交修订稿')
      s.requestChanges(task.id, owner, original, '群主修改')
      s.rework(task.id, owner, original, requestId)
    } else {
      // Keep the consumed sources attached to the old candidate. Retire only
      // an unaccepted draft. An existing successful outcome remains immutable.
      if (task.status === 'submitted') {
        this.#projects.retireCandidate(id, task.id, owner, original)
        s.cancel(task.id, owner, '前置成果已修改，保留原候选并重新核对')
        this.#flow.record(id, task.id, 'stopped')
      } else check(task.status === 'accepted', '当前状态不能修订')
      const plan = this.#projects.publishPlan(id, owner, { id: requestId,
        steps: [{ title: task.title, assigneeId, dependsOn, dueAt: task.dueAt }] })
      // This is the owner's replacement draft for an existing assignment.
      if (plan.status === 'review') this.#projects.approvePlan(id, plan.id, owner)
      const next = findTask(this.#projects.getGroup(id), plan.taskIds[0])
      this.#dispatch(id, requestId, [next], task.status === 'accepted' ? { supersedes: task.id } : { previousTask: task.id })
      this.#save(id, next.id, { previousTask: task.id,
        previousVersion: Number(original.slice(1)) - (forReview ? 1 : 0), history: detail.history })
      this.#save(id, task.id, { ...detail, successor: next.id })
      const affected = affectedByCorrections(group.tasks, [task.id])
      const stale = '前置成果已变化，请核对并验收新版后重试'
      for (const prior of group.tasks) {
        if (prior.id === task.id || !affected.has(prior.id) || prior.partner) continue
        if (prior.status === 'paused') {
          // The old question no longer describes the input that will be used.
          // Retry follows the usual approved replacement chain.
          const paused = this.#detail(id, prior.id)
          if (paused.question || paused.modelBlockId) {
            delete paused.question
            delete paused.modelBlockId
            this.#save(id, prior.id, { ...paused, failure: stale })
          }
          continue
        }
        if (!['running', 'assigned', 'waiting'].includes(prior.status)) continue
        this.#pause(id, prior, stale)
        this.#flow.record(id, prior.id, 'pendingSource')
        stop.push(prior.id)
      }
      task = next
    }
    const active = this.#projects.claimTask(id, task.id, task.assigneeId)
    const ticket = s.claim(task.id, task.assigneeId, randomUUID())
    const version = this.#submit(id, active, ticket, content, owner)
    if (!forReview) this.#flow.record(id, task.id, 'edited', version)
    const ownerOnly = this.#channel(id).ownerOnly
    const review = this.#options.reviewCandidate ? '，已提交 AI 管理员重新审核。' : ownerOnly ? '，请重新验收。' : '，待群主重新验收。'
    const resume = this.#options.reviewCandidate ? '，请在 AI 管理员审核后重试。' : ownerOnly ? '，请在新版验收后重试。' : '，待群主验收新版后重试。'
    return { reply: { taskId: task.id, version }, publicStage: 'submitted', stop,
      note: '「' + this.#noticeTitle(group, task) + '」已保存修订版 ' + version + review +
        (stop.length ? '已暂停 ' + stop.length + ' 项受影响的工作' + resume : '') }
  }

  #submit(id: string, task: ProjectTask, ticket: Ticket, content: string, source: string,
    basis: string | undefined = this.#options.basis?.(id)) {
    const meta = this.#detail(id, task.id)
    const ref = randomUUID()
    const version = 'v' + (task.priorSubmissions.length + 1 + (meta.previousVersion ?? 0))
    const doc: Version = {
      text: text(content, '候选正文', 4000000), digest: digest(content), at: this.#now(), version, runId: ticket.runId, basis,
    }
    this.#store.set(docs, ref, doc)
    this.#scheduler(id).submit(ticket, { ref, version })
    this.#store.delete(recoveryPauses, taskKey(id, task.id))
    this.#projects.submitTask(id, task.id, task.assigneeId, {
      version, result: ref, evidence: hash([ticket.runId, doc.digest, source]),
    }, task.attempt)
    if (meta.previousTask || task.priorSubmissions.length) {
      // A dependent may still cite the first version after several linked
      // corrections. Include those earlier task ids when refreshing its waits.
      const chain = new Set([task.id])
      for (const ref of chain) {
        const previous = this.#detail(id, ref).previousTask
        if (previous) chain.add(previous)
      }
      const group = this.#projects.getGroup(id)
      const affected = affectedByCorrections(group.tasks, [...chain])
      for (const row of group.tasks) {
        if (row.status === 'paused' && affected.has(row.id)) this.#reviseWaits(group, row, this.#detail(id, row.id))
      }
    }
    return version
  }

  /** The acceptance receipt already exists. Replaying it must never initiate a write,
   * even after a crash or a change of device. Only reconciliation may finish a pending write. */
  async #deliverAccepted(req: Request, accepted: Result, deliveryGrantId: string): Promise<Result> {
    const { id, key, fingerprint } = req
    const { taskId, version } = accepted.reply
    check(taskId && version, '缺少已验收的任务版本')
    try {
      await this.#authorize(id, 'deliver')
      this.#channel(id)
      const group = this.#projects.getGroup(id)
      check(!this.#frozen.has(id) && group.status === 'active', '当前不能写入正式目录')
      const requestId = randomUUID()
      const input = { conversationId: id, taskId, version, requestId }
      const write = this.#deliver({
        id, action: 'project.deliver', requestId, input, key: taskKey(id, requestId),
        fingerprint: deliveryFingerprint(input, deliveryGrantId),
        acceptance: { key, fingerprint },
      }, group, deliveryGrantId)
      return { ...accepted, reply: write.reply, note: write.note, publicStage: write.publicStage }
    } catch {
      // Never turn a revoked or failed grant into per-file approval. If the
      // installer might have run, expose only the original receipt check.
      if (this.#stopped || this.#frozen.has(id) || !this.#channels.has(id)) return { reply: accepted.reply }
      const group = this.#projects.getGroup(id)
      const task = findTask(group, taskId)
      const detail = this.#detail(id, taskId)
      if (group.status !== 'active' || task.deliveryReceipt || detail.successor) return { ...accepted, note: undefined }
      const guidance = detail.pending ? '原交付待核对，请先核对写入结果'
        : req.review ? '成果已交付，尚未另存到工作区' : '自动交付未完成，请核对后手动交付'
      this.#store.transaction(() => {
        if (!detail.pending) this.#save(id, taskId, { ...detail, manualDelivery: true })
        this.#note(id, '「' + this.#noticeTitle(group, task) + '」' + version + ' 已验收，' + guidance + '。')
      })
      return { ...accepted, note: undefined }
    }
  }

  #deliver(req: Request, group: ProjectGroup, deliveryGrantId?: string): Result {
    const { id, input, key, fingerprint } = req
    const task = findTask(group, text(input.taskId, '任务'))
    const detail = this.#detail(id, task.id)
    const owner = this.#owner
    check(!detail.successor, '本任务已有更新版本，请核实修订内容')
    const doc = this.#doc(task)
    requireVersion(task, input)
    if (req.action === 'project.backup') {
      check(task.deliveryReceipt, '仅能备份已交付的成果')
      const ws = new Workspace(this.#store, { ownerId: owner, projectId: id })
      const delivery = ws.requestBackup(task.deliveryReceipt, owner)
      const reply = { taskId: task.id, deliveryId: delivery.id, version: doc.version, path: delivery.path }
      this.#store.set(receipts, key, { fingerprint, reply })
      return { reply, delivery }
    }
    this.#projects.assertDelivery(id, task.id, owner, doc.version)
    const checking = req.action === 'project.reconcile'
    const abandoning = req.action === 'project.abandonCreate'
    const pending = detail.pending
    const operation = pending ? taskKey(id, pending.requestId) : key
    const save = (updated: Detail) => this.#store.transaction(() => {
      if (updated.pending) this.#store.set(outstanding, operation, updated.pending.fingerprint)
      else this.#store.delete(outstanding, operation)
      this.#save(id, task.id, updated)
    })
    let delivery: Delivery
    if (checking || abandoning) {
      check(input.filename === undefined && input.backup === undefined, '核对原交付不接受新路径或备份请求')
      check(pending, '当前没有待核对的交付')
      check(operation !== key && !this.#store.get(receipts, operation), '原交付请求已变化，请重新核对')
      const ws = new Workspace(this.#store, { ownerId: owner, projectId: id })
      if (checkAbandonment(ws, owner, id, task, doc, pending, abandoning ? input : undefined)) {
        const reply = { taskId: task.id, version: doc.version, status: 'abandoned' }
        this.#store.transaction(() => {
          const current = this.#detail(id, task.id)
          check(current.pending && hash(current.pending) === hash(pending) && !this.#store.get(receipts, key) &&
            !this.#store.get(receipts, operation), '原交付待核对记录已变化')
          delete current.pending
          save(current)
          this.#store.set(receipts, operation, { fingerprint: pending.fingerprint, reply })
          this.#store.set(receipts, key, { fingerprint, reply })
          this.#note(id, '群主已放弃「' + this.#noticeTitle(group, task) + '」' + doc.version + ' 的原交付，写入结果未知。')
        })
        return { reply }
      }
      delivery = reconcile(this.#store, this.#options, id, task, doc, detail, save)
    } else {
      this.#fresh(id, doc)
      check(this.#usable(group, task.id), '任务依据已变化，请修订后再交付')
      delivery = deliver(this.#store, this.#options, id, task, doc, detail, input, save, deliveryGrantId)
    }
    const reply = { taskId: task.id, version: doc.version, path: delivery.path, deliveryId: delivery.id,
      backup: delivery.backup }
    this.#flow.transaction(() => {
      this.#projects.recordDelivery(id, task.id, owner, doc.version, delivery.id)
      delete detail.pending
      delete detail.manualDelivery
      detail.history.push({ version: doc.version, path: delivery.path, receipt: delivery.id })
      detail.backup = delivery.backup
      save(detail)
      if (checking && pending) {
        this.#store.set(receipts, taskKey(id, pending.requestId), { fingerprint: pending.fingerprint, reply })
      }
      this.#store.set(receipts, key, { fingerprint, reply })
      if (req.acceptance) this.#store.set(receipts, req.acceptance.key, { fingerprint: req.acceptance.fingerprint, reply })
      this.#flow.record(id, task.id, checking ? 'verified' : 'saved', doc.version)
    })
    const title = '「' + this.#noticeTitle(group, task) + '」'
    if (checking) return { reply, publicStage: 'delivered', note: '已核实' + title + doc.version + ' 的原交付回执。' }
    return { reply, delivery, publicStage: 'delivered', note: title + doc.version +
      (deliveryGrantId ? ' 已验收并正式交付。' : ' 已正式交付。') }
  }

  async #projectGrants(id: string) {
    check(!this.#projects.getGroup(id).parentId, '请在项目大群中结项')
    if (!this.#options.projectGrants && !this.#options.revokeProjectGrants) return
    check(this.#options.projectGrants && this.#options.revokeProjectGrants, '请连接项目协作服务后核对结项清单')
    const snapshot = await this.#options.projectGrants(id)
    check(snapshot && typeof snapshot.closed === 'boolean', '请重新核对项目协作清单')
    return snapshot
  }

  #closeItems(id: string, snapshot?: ProjectGrants) {
    const groups = this.#projects.listGroups().filter(g => g.projectId === id)
    for (const group of groups) {
      this.#channel(group.groupId)
      check(!this.#frozen.has(group.groupId), '本群已暂停调度，等待交接确认')
    }
    const grants = snapshot ? grantItems(snapshot, id, this.#owner, groups) : []
    const pending = snapshot ? releasedItems(snapshot) : []
    const messages = this.#options.pendingMessages?.(groups.map(g => g.groupId)) ?? []
    return { groups, grants, pending: [...pending, ...messages] }
  }

  #closePlan(req: Request, snapshot?: ProjectGrants) {
    check(this.#projects.getGroup(req.id).status === 'active', '项目未运行或已经结项')
    const { groups, grants, pending } = this.#closeItems(req.id, snapshot)
    const confirmed = confirmedItems(req.input.checklist, grants, !!snapshot?.closed)
    for (const channel of groups) {
      for (const task of channel.tasks) {
        const detail = this.#detail(channel.groupId, task.id)
        check(!detail.pending, '请先核对尚未完成的交付')
        check(!detail.partnerFinish, '请先核对已验收的外部协作是否结束')
      }
    }
    return { groups, confirmed, additional: [...pending, ...grants] }
  }

  async #prepareClose(req: Request) {
    const snapshot = await this.#projectGrants(req.id)
    if (!snapshot) return
    const { confirmed, additional } = this.#closePlan(req, snapshot)
    this.#projects.verifyClose(req.id, this.#owner, confirmed, additional)
    if (!snapshot.closed) {
      this.#store.set(closing, req.key, req.fingerprint)
      await this.#options.revokeProjectGrants!(req.id, snapshot)
    }
    // A transfer or pause can arrive while waiting for the receipt.
    await this.#authorize(req.id, 'close')
    return snapshot
  }

  #close(req: Request, snapshot?: ProjectGrants): Result {
    const { groups, confirmed, additional } = this.#closePlan(req, snapshot)
    this.#projects.closeProject(req.id, this.#owner, confirmed, additional)
    this.#store.delete(closing, req.key)
    for (const channel of groups) {
      const scheduler = this.#scheduler(channel.groupId)
      const grant = deliveryGrant(this.#store, this.#options, channel.groupId)
      if (grant) revokeDelivery(this.#store, this.#options, channel.groupId, {
        conversationId: channel.groupId, requestId: req.requestId, deliveryGrantId: grant.id,
      })
      for (const task of channel.tasks) {
        const detail = this.#detail(channel.groupId, task.id)
        if (detail.announcement || detail.pauseId || detail.goalHold) {
          if (detail.announcement) this.#store.delete(announcements, taskKey(channel.groupId, detail.announcement))
          delete detail.announcement
          delete detail.goalHold
          delete detail.pauseId
          delete detail.question
          delete detail.modelBlockId
          delete detail.waits
          delete detail.waitBasis
          delete detail.initialWaitBasis
          this.#save(channel.groupId, task.id, detail)
        }
        scheduler.cancel(task.id, this.#owner, '项目已结项')
        if (task.status !== 'cancelled' && task.status !== 'accepted') {
          this.#flow.record(channel.groupId, task.id, 'stopped')
        }
      }
    }
    return { reply: { status: 'closed' }, note: '已结项，保留已交付版本和现有候选。' }
  }

  /** Explicitly recover after the host has resynchronized current permissions. */
  recover(conversationId?: string) {
    if (conversationId) {
      recoverModels(this.#store, conversationId, this.#options)
      this.#frozen.delete(conversationId)
    }
    this.#drain()
  }

  /** Called only on an explicit owner choice of a different workspace. */
  setWorkspace(directory: string) {
    if (this.#options.workspace === directory) return
    check(!this.#stopped && this.#pending.size === 0, '请等当前操作完成后再修改工作目录')
    this.#store.transaction(() => {
      for (const [id] of this.#channels) {
        const ws = new Workspace(this.#store, { ownerId: this.#owner, projectId: id })
        if (ws.binding()) ws.rebind(directory, this.#owner)
      }
    })
    this.#options.workspace = directory
  }

  #inFlight(id: string) {
    return [
      ...[...this.#pending.values()].filter(row => row.id === id).map(row => row.promise),
      ...[...this.#workers].filter(([, group]) => group === id).map(([worker]) => worker),
      ...[...this.#candidateJobs.values()].filter(row => row.id === id).map(row => row.promise),
      ...this.#taskReplies.inFlight(id),
      ...[...this.#reviews].filter(([group]) => group === id).map(([, job]) => job),
      ...[...this.#progressQueries.values()].filter(row => row.id === id).map(row => row.promise),
      ...[...this.#managerJobs.values()].filter(row => row.id === id).map(row => row.promise),
      ...[...this.#duplicateReviews].filter(([, group]) => group === id).map(([job]) => job),
    ]
  }

  schedulerComponent(id: string): SchedulerComponent {
    this.#channel(id)
    return readScheduler(this.#store, id)
  }

  /** Only the authorized joint replacement can publish this in its account
   * transaction. No local cache, worker or effect survives an outer rollback. */
  replaceSchedulerComponent(store: Store, id: string, expected: SchedulerComponent, next: SchedulerComponent): void {
    check(store === this.#store && store.inTransaction === true, '请在同一账号事务中更换调度组件')
    const current = this.schedulerComponent(id)
    check(expected?.implementation === current.implementation && expected.generation === current.generation,
      '调度组件已变化，请刷新后重试')
    check((next?.implementation === 'scan' || next?.implementation === 'priority') &&
      next.implementation !== current.implementation && Number.isSafeInteger(next.generation) &&
      next.generation === current.generation + 1, '调度组件或版本无效')
    check(!this.#frozen.has(id), '本群已暂停调度，等待交接确认')
    check(!this.#inFlight(id).length && ![...this.#active.values()].some(work => work.id === id),
      '请等待本群在途工作结束后再更换调度组件')
    const group = this.#projects.getGroup(id)
    check(group.ownerId === this.#owner && group.groupId === id && group.status === 'active',
      '项目未运行或已经结项')
    trialScheduler(store, this.#scheduler(id), group, current, next)
    store.set(schedulers, id, { implementation: next.implementation, generation: next.generation })
  }

  /** Prevent new work synchronously, then wait only for this channel's workers to stop. */
  async suspendForTransfer(id: string): Promise<void> {
    this.#channel(id)
    this.#frozen.add(id)
    this.#stopCandidateReviews(id)
    this.#clarifications.get(id)?.abort()
    this.#stopAnswers(id)
    this.#flow.transaction(() => {
      for (const task of this.#projects.getGroup(id).tasks) {
        if (task.status !== 'running') continue
        this.#interrupt(id, task)
        this.#flow.record(id, task.id, 'interrupted')
      }
    })
    for (const work of this.#active.values()) if (work.id === id) work.abort.abort()
    await Promise.allSettled(this.#inFlight(id))
  }

  #scope(id: string, publish = false) {
    this.#channel(id)
    if (publish) {
      check(![...this.#pending.values()].some(row => row.id === id && !row.committed) &&
        !this.#reviews.has(id) && ![...this.#progressQueries.values()].some(row => row.id === id) &&
        ![...this.#duplicateReviews.values()].includes(id), '本群仍有操作待核对')
    } else check(this.#inFlight(id).length === 0, '请先等待该群的在途工作结束或暂停后再移交')
    const { taskModelRevision, restoreTaskModel, onReassign, taskPromptRefs, restoreTaskPrompts } = this.#options
    return { store: this.#store, projects: this.#projects, scheduler: this.#scheduler(id), owner: this.#owner, id,
      frozen: this.#frozen.has(id), taskModelRevision, restoreTaskModel, onReassign, taskPromptRefs, restoreTaskPrompts }
  }

  snapshot(conversationId: string): unknown {
    return exportPacket(this.#scope(conversationId))
  }

  /** Only for publishing active progress. A receiving device cannot inherit a
   * live attempt. Build its suspended state in a savepoint and roll it back
   * before any I/O. Reuse the exact pause on a real disconnect or restart. */
  checkpoint(id: string): unknown {
    return this.#store.transaction(() => {
      const scope = this.#scope(id, true)
      const running = this.#projects.getGroup(id).tasks.filter(task => task.status === 'running')
      if (!running.length) return exportPacket(scope)
      const holds = running.map(task => {
        const key = taskKey(id, task.id)
        const worker = this.#active.get(key)
        check(worker && !worker.abort.signal.aborted && worker.task.attempt === task.attempt &&
          worker.ticket.actorId === task.assigneeId && !task.partner && !task.submission && !task.accepted &&
          !task.deliveryReceipt && !task.pause && !task.blockers.length, '请先核对本机在途工作')
        const run = worker.ticket.attempt
        const prior = this.#store.get<RecoveryPause>(recoveryPauses, key)
        if (!prior || prior.attempt !== task.attempt || prior.assignee !== task.assigneeId || prior.run !== run) {
          this.#store.set<RecoveryPause>(recoveryPauses, key, {
            attempt: task.attempt, assignee: task.assigneeId, run, at: this.#now(), pauseId: randomUUID(),
          })
        }
        return { task, ticket: worker.ticket }
      })
      const rollback = Symbol()
      let packet: ReturnType<typeof exportPacket> | undefined
      try {
        this.#store.transaction(() => {
          for (const { task, ticket } of holds) {
            const current = scope.scheduler.verify(ticket)
            check(current.sourceId === this.#owner && !current.delivery && !current.operation &&
              !current.receipts.length && !current.progress.length && !current.writeResources?.length,
            '当前执行包含待核对的操作')
            this.#interrupt(id, task)
          }
          packet = exportPacket(scope)
          throw rollback
        })
      } catch (error) {
        if (error !== rollback) throw error
      }
      check(packet, '未能保存项目进度')
      return packet
    })
  }

  restore(conversationId: string, snapshot: unknown, expectedDigest?: string, acknowledged?: unknown) {
    if (acknowledged !== undefined) {
      check(this.#store.inTransaction && this.#frozen.has(conversationId) &&
        ![closing, outstanding].some(bucket => this.#store.entries(bucket).some(([key]) => JSON.parse(key)[0] === conversationId)),
      '请核实未决交付和结项记录')
    }
    importPacket(this.#scope(conversationId), snapshot, expectedDigest, acknowledged)
  }

  #flushReplies(group: ProjectGroup) {
    const id = group.groupId, channel = this.#channels.get(id)
    if (!this.#options.reviewCandidate || !channel?.managerId) return
    const live = () => !this.#stopped && !this.#frozen.has(id) && this.#channels.get(id) === channel &&
      this.#currentManager(id, channel) && this.#options.canReview?.(id, channel.managerId!) !== false
    this.#taskReplies.flush(group, channel, live, taskId => this.#detail(id, taskId), taskId => {
      const current = this.#projects.getGroup(id)
      const task = current.tasks.find(row => row.id === taskId)
      if (current.status === 'active' && task?.status === 'accepted' && this.#usable(current, taskId)) return this.#doc(task)
    }, message => this.#note(id, message))
  }

  #stopCandidateReviews(id: string) {
    this.#taskReplies.stop(id)
    for (const job of this.#candidateJobs.values()) if (job.id === id) job.stop.abort()
  }

  // Reviews use their own slots. In particular a lengthy model answer must
  // never hold the receiver loop or the pipeline processing other groups.
  #startReviews(group: ProjectGroup) {
    const id = group.groupId, channel = this.#channels.get(id)
    if (!this.#options.reviewCandidate || !channel?.managerId || this.#frozen.has(id) ||
      !group.tasks.some(task => task.status === 'submitted') ||
      this.#stopped || group.status !== 'active' || this.#options.canReview?.(id,channel.managerId) === false) return
    if (!this.#currentManager(id, channel)) return
    const limit = this.#concurrency()
    for (const task of group.tasks) {
      if (this.#candidateJobs.size >= limit) break
      if (task.status !== 'submitted' || !task.submission || task.blockers.length ||
          this.#detail(id, task.id).successor || !task.partner &&
          task.assigneeId !== this.#owner && !channel.agents.includes(task.assigneeId)) continue
      const key = taskKey(id, task.id)
      if (this.#candidateJobs.has(key) || this.#active.has(key) ||
        this.#journal.view(group,task,channel.managerId)?.state !== 'pending') continue
      // A stale dependency/goal is handled by the revision machinery. Don't
      // send obsolete text to a model just to rediscover that its basis moved.
      if (this.#doc(task).basis !== this.#options.basis?.(id) ||
        task.dependsOn.some(dep => !this.#usable(group,dep))) continue
      const row = this.#store.transaction(() => {
        if (!this.#currentManager(id, channel)) return
        const current = this.#projects.getGroup(id)
        const submitted = current.tasks.find(t => t.id === task.id)
        if (current.status !== 'active' || current.goalVersion !== group.goalVersion ||
            submitted?.status !== 'submitted' || submitted.submission?.result !== task.submission?.result) return
        return this.#journal.claim(current, submitted, channel.managerId!)
      })
      if (!row) continue
      const stop = new AbortController()
      const promise = Promise.resolve().then(() => this.#reviewOne(group,task,channel,row,stop.signal))
        .catch(() => { if (!this.#stopped) this.#note(id,'管理员审核未完成，原成果仍在任务中。') })
        .finally(() => {
          this.#journal.release(row)
          this.#candidateJobs.delete(key)
          if (!this.#stopped) this.#drain()
        })
      this.#candidateJobs.set(key,{ id, stop, promise })
    }
  }

  async #reviewOne(group: ProjectGroup, task: ProjectTask, channel: LocalChannel, row: ReviewRecord, signal: AbortSignal) {
    const id=group.groupId, taskId=task.id, managerId=row.managerId
    const current=()=>{
      if (signal.aborted || this.#stopped || this.#frozen.has(id) || this.#channels.get(id)!==channel ||
          !this.#currentManager(id, channel) || !this.#journal.owns(id,taskId,row) ||
          this.#options.canReview?.(id,managerId)===false) return false
      const latest=this.#projects.getGroup(id)
      const candidate=latest.tasks.find(t=>t.id===taskId)
      return latest.status==='active' && latest.goalVersion===group.goalVersion && latest.goal===group.goal &&
        candidate?.status==='submitted' && candidate.submission?.result===row.source &&
        candidate.submission.version===row.version && candidate.assigneeId===task.assigneeId &&
        candidate.attempt===task.attempt && !candidate.blockers.length && !this.#detail(id,taskId).successor &&
        this.#doc(candidate).basis===this.#options.basis?.(id) && candidate.dependsOn.every(dep=>this.#usable(latest,dep))
    }
    const requestId='review.'+row.reviewId
    const input={conversationId:id,taskId,version:row.version,requestId}
    try {
      if (!current()) return
      await this.#authorize(id,'generate')
      if (!current()) return
      if (task.partner) {
        const grant=await this.#options.partnerGrant?.(id,task.partner.grantId)
        check(grant && grant.status==='active' && grant.id===task.partner.grantId && grant.agentId===task.assigneeId &&
          grant.taskId===taskId && grant.conversationId===id && grant.requesterId===this.#owner &&
          grant.expiresAt>this.#now() && this.#options.finishPartner,'外部协作授权已变化，未送审')
        if (!current()) return
      }
      const detail=this.#detail(id,taskId), source=this.#doc(task)
      const assigned=this.#scheduler(id).get(taskId,this.#owner)
      const correction=this.#revision(group,task,detail)
      const requirements:string[]=[]
      if (assigned.comparison) requirements.push(assignmentDetails(assigned.comparison))
      if (correction) requirements.push('当前修订要求\n'+correction.instructions)
      for (const turn of detail.replies??[]) {
        if (turn.expectedAssigneeId!==task.assigneeId) continue
        const prior = turn.managerQuestion ?? turn.question?.text
        if (prior) requirements.push('此前追问\n' + prior)
        requirements.push('本任务补充\n' + turn.text)
      }
      const evidence=task.dependsOn.map((dep,i)=>{
        const doc=this.#doc(findTask(group,dep))
        return '已通过的前置成果 '+(i+1)+' · '+doc.version+'\n'+doc.text
      })
      const generated = !task.partner && task.assigneeId!==this.#owner &&
        task.submission?.evidence===hash([source.runId,source.digest,task.assigneeId])
      const managerNote=this.#managerFeedback(group,task)
      const previous = generated && managerNote && !correction
        ? this.#repairDrafts(group, task, detail, row.repairs, source.basis, source.at) : []
      const packet = generated ? this.#options.reviewEvidence?.({
        scopeId:id, taskId, actorId:task.assigneeId, requestId:source.runId, text:source.text, title:task.title, previous,
      }) : undefined
      const receipts=packet?.receipts??[]
      evidence.push(...packet?.materials??[])
      if (managerNote) requirements.push(managerNote)
      const grantAtStart=deliveryGrant(this.#store,this.#options,id)
      const runId = this.submittedRun(id, this.view(id)!.tasks.find(t => t.id === taskId)!)
      const verdict=await this.#options.reviewCandidate!({
        ...input, managerId, reviewId:row.reviewId, goal:group.goal,title:task.title,
        criteria:task.criteria,requirements,evidence,content:source.text,current,signal,
      })
      if (!current()) return
      const reviewed = text(verdict.reason, '审核依据', 500).trim()
      check(['deliver', 'revise', 'clarify'].includes(verdict.decision), '管理员没有返回明确审核结论')
      // A model may return a syntactically valid approval for an acknowledgement,
      // a missing input or a complaint about a delivery feature it doesn't need.
      const noEvidence = verdict.decision === 'deliver' && generated ?
        this.#options.missingEvidence?.({title:task.title, receipts, content:source.text, criteria:task.criteria,
          explicitOnly:!!(task.dependsOn.length || task.materials.length || correction),
          supplements:(detail.replies??[]).filter(t=>t.expectedAssigneeId===task.assigneeId).map(t=>t.text)}) : undefined
      const missing = verdict.decision === 'deliver' ||
        (verdict.decision === 'clarify' && chatDeliveryExcuse(source.text, task.title))
        ? incompleteAnswer(source.text, task.title) ?? noEvidence : undefined
      const reason = missing ?? reviewed
      const decision = missing ? 'revise' : verdict.decision
      const auto=decision==='deliver' && grantAtStart?.available && !detail.manualDelivery &&
        deliveryGrant(this.#store,this.#options,id)?.id===grantAtStart.id ? grantAtStart.id : undefined
      await this.#request(decision==='deliver'?'project.accept':'manager.return',
        {...input,...(auto&&{deliveryGrantId:auto})},undefined,undefined,{row,current,decision,reason})
      if (decision==='deliver'&&!this.#stopped) {
        this.#options.onReviewed?.(id,taskId,row.version,runId)
      }
    } catch (error) {
      if (signal.aborted||this.#stopped||!this.#journal.owns(id,taskId,row))return
      const reason=this.#options.reviewError?.(error)??'审核未能完成，原成果已保留。请核对管理员模型和任务状态后重试。'
      this.#journal.finish(id,taskId,row,'blocked',reason)
      this.#flow.record(id, taskId, 'reviewBlocked', row.version)
      if (this.#channels.get(id)===channel&&!this.#frozen.has(id)) {
        await this.#post(id,'「'+this.#noticeTitle(group,task)+'」管理员审核未完成，已保留原成果，详情见任务。',requestId,channel)
      }
    } finally {
      if (!this.#stopped&&this.#journal.owns(id,taskId,row)) {
        this.#journal.finish(id,taskId,row,'blocked','审核期间任务依据或调度资格有变化，原答复已作废。')
        this.#flow.record(id, taskId, 'reviewInterrupted', row.version)
      }
    }
  }

  // Both sides of a repair must validate the same uninterrupted chain. The
  // host still has to verify each run and tool result on the current device.
  #repairDrafts(group: ProjectGroup, task: ProjectTask, detail: Detail, repairs: number,
    basis: string | undefined, at: number) {
    const drafts: { requestId: string, text: string }[] = []
    if (!Number.isSafeInteger(repairs) || repairs < 1 || repairs > 2 || task.assigneeId === this.#owner ||
      task.partner || task.partnerHistory?.length || task.previousAssignees.length || task.dependsOn.length ||
      task.materials.length || detail.previousTask || detail.interrupted || repliesForDraft(task, detail) ||
      !group.plans.some(plan => plan.id === task.planId && plan.goalVersion === group.goalVersion)) return drafts
    for (const submission of task.priorSubmissions.slice(-repairs).reverse()) {
      const draft = this.#store.get<Version>(docs, submission.result)
      if (!draft || draft.version !== submission.version || draft.basis !== basis ||
          !(draft.at <= at && at - draft.at <= 30 * 60_000) || draft.digest !== digest(draft.text) ||
          submission.evidence !== hash([draft.runId, draft.digest, task.assigneeId])) break
      drafts.push({ requestId: draft.runId, text: draft.text })
    }
    return drafts
  }

  #managerFeedback(group:ProjectGroup,task:ProjectTask) {
    if(!this.#options.reviewCandidate || !task.priorSubmissions.length)return
    for(let i=group.events.length-1;i>=0;i--){
      const event=group.events[i]
      if(event.taskId!==task.id || event.kind!=='revision')continue
      if(event.actorId===group.adminId)return '本群 AI 管理员退回意见，请针对原要求补做\n'+event.text
      break
    }
  }


  #drain() {
    if (this.#stopped) return
    // Use the same budget for all rooms and their claims. A decrease leaves existing tickets live.
    const limit = this.#concurrency()
    for (const [id] of this.#channels) {
      if (this.#active.size >= limit && (!this.#options.reviewCandidate || this.#candidateJobs.size >= limit)) break
      if (this.#frozen.has(id)) continue
      const group = this.#projects.getGroup(id)
      if (group.status !== 'active') continue
      this.#startReviews(group)
      if (this.#active.size >= limit) continue
      const scheduler = this.#scheduler(id, this.#now, limit)
      const ready = readyTasks(group, scheduler.list(this.#owner), this.schedulerComponent(id).implementation)
      for (const task of ready) {
        if (this.#active.size >= limit) break
        const key = taskKey(id, task.id)
        if (task.partner || task.assigneeId === this.#owner || this.#active.has(key) ||
          this.#detail(id, task.id).announcement) continue
        const work = this.#store.transaction(() => {
          const claimed = this.#projects.claimTask(id, task.id, task.assigneeId)
          const ticket = scheduler.claim(task.id, task.assigneeId, randomUUID())
          return { id, task: claimed, ticket, abort: new AbortController(), renewAt: this.#now() + leaseMs / 2 }
        })
        this.#active.set(key, work)
        const promise: Promise<void> = this.#execute(work)
          .finally(() => {
            if (this.#active.get(key) === work) this.#active.delete(key)
            this.#workers.delete(promise)
            this.#drain()
          })
        this.#workers.set(promise, id)
      }
    }
  }

  /** Recover only the original assignment. Never follow a dependency or copy a read grant.
   * The host will verify this signed message against the current worker, including after reassignment. */
  #assignmentMessage(group: ProjectGroup, task: ProjectTask, workId: string) {
    const id = group.groupId
    let detail = this.#detail(id, task.id)
    const seen = new Set<string>()
    while (detail.previousTask !== undefined) {
      const prior = this.#previousAssignment(group, task, detail)
      check(prior && !seen.has(task.id), '修订任务与原派工不符')
      seen.add(task.id)
      task = prior.task
      detail = prior.detail
    }
    // The scheduler preserves the original work id through corrections to accepted drafts.
    // A missing link must stop the request before it can look like an ordinary plan step.
    check(detail.previousVersion === undefined && (task.id === workId || seen.has(workId)), '修订任务缺少原派工记录')
    const origin = task.origin
    if (!origin && detail.sourceMessageId === undefined && task.dispatcherId === this.#owner) return
    const source = text(detail.sourceMessageId, '派工来源')
    // An open question receives its assignment from a signed reply. Only the source
    // and command receipt travel with the task. The request inbox stays local.
    const local = group.requests.find(r => r.taskId === task.id)
    check(task.id === workId && task.dispatcherId === group.adminId && origin &&
      (origin.partId === 'open' || origin.partId === 'direct' && origin.messageId === source) &&
      this.#store.get<Stored>(receipts, taskKey(id, source))?.reply.taskId === task.id &&
      (!local || local.authorId === this.#owner && local.status === 'assigned' &&
        local.messageId === origin.messageId && local.part.id === origin.partId), '派工消息与任务回执不符')
    return source
  }

  async #execute(work: Work) {
    const { id, task, ticket, abort } = work
    const publisher = this.#channel(id)
    const live = () => !abort.signal.aborted && !this.#stopped
    let guidance: string | undefined
    let modelBlocked = false
    try {
      await this.#authorize(id, 'generate')
      if (!live()) return
      const group = this.#projects.getGroup(id)
      const permit = this.#projects.workPermit(id, task.id, task.assigneeId, task.attempt)
      const assigned = this.#scheduler(id).verify(ticket)
      check(assigned.assignee === task.assigneeId && assigned.id === task.id, '任务分工已经变化，请重新确认')
      const upstream = task.dependsOn.map((ref, index) => {
        const source = findTask(group, ref)
        check(source.accepted && this.#usable(group, source.id),
          '前置成果未验收或需要重新核对')
        const doc = this.#doc(source)
        this.#fresh(id, doc)
        // Titles reflect the original assignment and can contain a figure
        // corrected later. Feed only the exact approved content as evidence.
        return '已验收材料 ' + (index + 1) + ' · ' + source.accepted.version + '\n' + doc.text
      })
      const basis = this.#options.basis?.(id)
      const detail = this.#detail(id, task.id)
      const revision = this.#revision(group, task, detail)
      const feedback = this.#managerFeedback(group, task)
      const replies = feedback ? detail.replies : repliesForDraft(task, detail)
      const title = revision ? '原始要求（历史）\n' : replies ? '原始任务要求\n' : ''
      const requirements = [title + task.title, '项目目标\n' + group.goal]
      if (assigned.comparison) {
        requirements.push((revision ? '原计划分工（历史）\n' : '') + assignmentDetails(assigned.comparison))
      }
      requirements.push(...upstream)
      if (task.previousAssignees.length) {
        requirements.push('你已接手本任务。使用前逐项复核已验收材料及版本，不沿用未经核实的进度。仅提交候选稿。')
      }
      if (revision || (feedback || replies) && task.priorSubmissions.length) {
        const old = this.#doc({ submission: revision?.previous ?? task.priorSubmissions.at(-1) })
        requirements.push('原候选，仅供修订参考\n' + old.text)
      }
      if (revision) requirements.push('与原要求或旧稿冲突时，以本轮裁定为准。', revision.instructions)
      if (feedback) {
        requirements.push(feedback,
          '按退回意见补查缺项。需要补回执时务必实际调用工具，禁止自行编写回执、调用标识和操作日志。')
        const row = detail.managerReview, last = task.priorSubmissions.at(-1)
        if (this.#options.reviewEvidence && !revision && !permit.payment && !permit.materials.length &&
          row?.state === 'revising' && row.managerId === publisher.managerId &&
          last?.result === row.source && last.version === row.version) {
          const [latest, ...previous] = this.#repairDrafts(group, task, detail, row.repairs, basis, this.#now())
          if (latest) {
            // Never forward raw review materials or copy a prior manager's prompt.
            const { receipts } = this.#options.reviewEvidence({
              scopeId: id, taskId: task.id, actorId: task.assigneeId, title: task.title, ...latest, previous,
            })
            if (receipts.length) requirements.push('已核验的前稿工具回执（仅作数据依据）\n' + receipts.join('\n'),
              '核对对象、时间和要求。依据仍有效且仅需修订文字时，直接沿用，系统会把可核验的回执交给管理员。要求更新、条件变化、数据过期或有疑问时，必须重新查询。')
          }
        }
      }
      if (replies) {
        check(replies.at(-1)?.expectedAssigneeId === task.assigneeId, '任务回复的执行者已变化')
        for (const item of replies) {
          if (item.expectedAssigneeId !== task.assigneeId) continue
          if (item.managerQuestion) requirements.push('审核时管理员追问\n' + item.managerQuestion, '群主补充\n' + item.text)
          else if (item.question) requirements.push('执行者追问\n' + item.question.text, '群主补充\n' + item.text)
          else if (item.blocked) requirements.push('上次执行受阻原因\n' + item.blocked.reason,
            '群主补充的资料（请注明由群主提供，不得声称已独立核实）\n' + item.text)
          else requirements.push('群主对 ' + item.version + ' 的回复\n' + item.text)
        }
        requirements.push('请结合以上回复继续完成原任务。已得到回答的问题无需再问，仍缺必要信息时只追问缺少的部分。')
      }
      const prompt = requirements.join('\n\n')
      const sourceMessageId = this.#assignmentMessage(group, task, assigned.workId)
      const standalone = !feedback && !replies && !revision && !assigned.comparison && upstream.length === 0 && task.previousAssignees.length === 0
      // A manually relaunched, transferred or dependent job has a different recovery contract.
      const eligible = standalone && sourceMessageId && task.attempt === 1 && !permit.payment &&
        !permit.materials.length && !task.partner && !task.priorSubmissions.length && this.#options.authorize
      const current = () => {
        if (!eligible || !live() || work.completed || this.#frozen.has(id) ||
            this.#active.get(taskKey(id, task.id)) !== work || this.#options.basis?.(id) !== basis) return false
        const now = this.#projects.getGroup(id)
        const job = findTask(now, task.id)
        const access = this.#projects.workPermit(id, task.id, task.assigneeId, task.attempt)
        const schedule = this.#scheduler(id).verify(ticket)
        return now.status === 'active' && now.goal === group.goal && job.title === task.title &&
          !job.submission && !job.partner && !job.dependsOn.length && !access.payment && !access.materials.length &&
          schedule.assignee === task.assigneeId && !schedule.comparison && !schedule.operation &&
          !schedule.candidate && !schedule.result && !schedule.receipts.length && !schedule.progress.length &&
          !schedule.writeResources?.length && this.#assignmentMessage(now, job, schedule.workId) === sourceMessageId
      }
      const authorize = async () => {
        if (!current()) return false
        await this.#authorize(id, 'generate')
        return current()
      }
      const repair = detail.managerReview
      if (feedback && repair?.state === 'revising' && repair.source === task.priorSubmissions.at(-1)?.result) {
        this.#flow.record(id, task.id, repair.repairs > 1 ? 'reworkAgain' : 'rework', repair.version)
      }
      const output = await this.#options.generate({
        conversationId: id, taskId: task.id, runId: ticket.runId,
        ...(sourceMessageId && { sourceMessageId }),
        ...(standalone ? { inlineTitle: task.title } : {}),
        ...(eligible && { recovery: { authorize, current } }),
        agentId: task.assigneeId, prompt, signal: abort.signal,
      }).catch(error => {
        guidance = this.#options.generationError?.(error)
        throw error
      })
      if (!live()) return
      work.completed = true
      await this.#authorize(id, 'generate')
      if (!live()) return
      const result = taskOutput(output, task.title)
      // The model cannot post a message. It can mistakenly report that as
      // a blocker even when it already has the answer. Send that turn through
      // review so the manager can ask for a clean answer on this same task.
      const kind = result.kind !== 'answer' && this.#options.reviewCandidate && sourceMessageId &&
        chatDeliveryExcuse(result.text, task.title) ? 'answer' : result.kind
      if (kind === 'blocked') {
        guidance = result.text
        modelBlocked = true
        throw new Error('任务执行受阻')
      }
      // Only the host can attest to the recipients and all model inputs. A
      // private answer, older draft, or borrowed material stays in task details.
      const replyMessageId = replies?.at(-1)?.replyMessageId
      const publicTurn = !task.partner && !task.partnerHistory?.length && !task.previousAssignees.length &&
        !detail.previousTask && !revision && !assigned.comparison && !task.dependsOn.length &&
        !permit.materials.length && !permit.payment &&
        !detail.replies?.some(turn => !turn.question?.messageId || !turn.replyMessageId)
      const postTurn = async () => {
        if (!this.#options.postTaskTurn || !sourceMessageId || !live() || this.#frozen.has(id) ||
          this.#channels.get(id) !== publisher || result.text.length > 600 || !publicTurn || task.priorSubmissions.length) return
        try {
          return await this.#options.postTaskTurn({
            conversationId: id, taskId: task.id, agentId: task.assigneeId, runId: ticket.runId,
            sourceMessageId, ...(replyMessageId && { replyMessageId }), kind, text: result.text,
            replyChain: detail.replies?.map(turn => turn.replyMessageId!), signal: abort.signal,
          })
        } catch {
          if (live()) this.#note(id, '执行者的群内回复未确认送达，请查看任务详情。')
        }
      }
      if (kind === 'question') {
        const question = this.#store.transaction(() => {
          this.#projects.workPermit(id, task.id, task.assigneeId, task.attempt)
          this.#scheduler(id).verify(ticket)
          this.#pause(id, task)
          const paused = this.#detail(id, task.id)
          const version = 'q' + ((paused.replies?.filter(turn => turn.question).length ?? 0) + 1)
          const previousVersion = task.priorSubmissions.at(-1)?.version
          paused.question = { version, text: result.text, ...(previousVersion && { previousVersion }) }
          this.#save(id, task.id, paused)
          return paused.question
        })
        this.#flow.record(id, task.id, 'question')
        const update = publicUpdate(this.#store, publisher, this.#projects.getGroup(id), [task.id], 'awaitingReply', task.assigneeId)
        const sent = await postTurn()
        if (!live() || this.#channels.get(id) !== publisher || this.#frozen.has(id)) return
        const current = this.#detail(id, task.id)
        if (current.question?.version !== question.version) return
        if (sent?.id) {
          current.question.messageId = sent.id
          this.#save(id, task.id, current)
          update()
        } else {
          const posted = await this.#post(id, '「' + this.#noticeTitle(group, task) + '」需要补充信息，请群主在任务详情中回复。',
            ticket.runId, publisher, task.assigneeId)
          if (typeof posted === 'object' && live() && this.#channels.get(id) === publisher) update()
        }
        return
      }
      const version = this.#store.transaction(() => {
        this.#projects.workPermit(id, task.id, task.assigneeId, task.attempt)
        const submitted = this.#submit(id, task, ticket, result.text, task.assigneeId, basis)
        if (this.#options.reviewCandidate && this.#options.postTaskTurn && publicTurn && sourceMessageId &&
            this.#channels.get(id) === publisher && (!task.priorSubmissions.length || feedback) &&
            result.text.length <= 4000) {
          const current = findTask(this.#projects.getGroup(id), task.id)
          this.#taskReplies.stage(id, publisher, current, sourceMessageId, replyMessageId)
        }
        if (standalone) this.#options.onGenerated?.(id, task.id, submitted)
        return submitted
      })
      this.#flow.record(id, task.id, 'generated', version)
      const review = this.#options.reviewCandidate ? '已交给本群 AI 管理员审核。'
        : this.#channel(id).ownerOnly ? '请在任务中预览验收。' : '待群主验收。'
      const submit = publicUpdate(this.#store, publisher, this.#projects.getGroup(id), [task.id], 'submitted', task.assigneeId)
      const note = !this.#options.reviewCandidate && replies && !task.priorSubmissions.length ? '已根据补充完成，结果可在任务详情查看。' :
        '「' + this.#noticeTitle(group, task) + '」' + version + ' 候选稿已生成，' + review
      const posted = (this.#options.reviewCandidate ? undefined : await postTurn()) ??
        (live() && await this.#post(id, note, ticket.runId, publisher, task.assigneeId))
      if (typeof posted === 'object' && !this.#stopped && this.#channels.get(id) === publisher) submit()
    } catch {
      if (!live()) return
      // A model adapter can discard a late answer on loss of authority before
      // returning it to us. Preserve the same recovery pause in that case.
      let interrupted = false
      if (this.#store.get(recoveryPauses, taskKey(id, task.id))) {
        try { await this.#authorize(id, 'generate') }
        catch { interrupted = true }
        if (!live()) return
      }
      const current = findTask(this.#projects.getGroup(id), task.id)
      const { attempt, assigneeId } = task
      if (current.attempt !== attempt || current.assigneeId !== assigneeId || current.status !== 'running') return
      const reason = '本次运行未完成，请检查模型、授权和任务状态后重试'
      if (interrupted) return this.#interruptWorkers(id, current)
      this.#store.transaction(() => {
        this.#pause(id, current, guidance || reason)
        if (modelBlocked) {
          const paused = this.#detail(id, task.id)
          this.#save(id, task.id, { ...paused, modelBlockId: paused.pauseId })
        }
      })
      this.#flow.record(id, task.id, modelBlocked ? 'blocked' : 'failed')
      // Pausing advances the attempt. Notify only while that exact pause is current.
      const paused = findTask(this.#projects.getGroup(id), task.id)
      try {
        await this.#authorize(id, 'generate')
      } catch {
        return
      }
      if (!live()) return
      const group = this.#projects.getGroup(id)
      const latest = findTask(group, task.id)
      if (latest.attempt !== paused.attempt || latest.assigneeId !== assigneeId ||
        latest.status !== 'paused') return
      // A pause reason can include a model's private reply or attachment text.
      // Keep that in the task and describe only the failure category in chat.
      const summary = !modelBlocked ? (guidance ? '运行环境或模型暂不可用' : '本次运行未完成')
        : /联网|网络|工具|查询|数据源|网页|检索|回执/u.test(guidance ?? '') ? '工具查询遇到阻碍'
        : '执行者遇到阻碍'
      const message = this.#revision(group, latest)
        ? '「' + this.#noticeTitle(group, latest) + '」' + reason + '。'
        : this.#channel(id).ownerOnly
          ? '「' + this.#noticeTitle(group, latest) + '」已暂停。' + summary + '，请在任务详情查看原因。'
          : '任务 ' + latest.id + ' 已暂停，待群主处理。'
      const pause = publicUpdate(this.#store, publisher, group, [task.id], 'paused')
      const posted = await this.#post(id, message, ticket.runId, publisher)
      if (typeof posted === 'object' && !this.#stopped && this.#channels.get(id) === publisher) pause()
    }
  }

  async #post(id: string, message: string, operation: string, publisher: ManagerCard, agentId?: string, replyTo?: string) {
    // A worker keeps its own voice. A delayed manager result cannot borrow the
    // replacement's identity, even when authority was refreshed during an await.
    if (this.#stopped || !agentId && !this.#currentManager(id, publisher)) return false
    try {
      const clientId = hash(['project-status', id, operation])
      const sent = await this.#options.post(id, message, agentId ?? publisher.managerId, clientId, replyTo)
      if (sent?.id && sent.clientId === clientId) return sent
      return true
    } catch {
      if (!this.#stopped) this.#note(id, '有一条进度消息未确认送达，详情请查看本机任务。')
      return false
    }
  }

  async idle() {
    while (this.#pending.size || this.#workers.size || this.#candidateJobs.size || this.#taskReplies.inFlight().length || this.#reviews.size || this.#progressQueries.size || this.#managerJobs.size) {
      await Promise.all([...this.#reviews.values(), ...this.#workers.keys(), ...this.#taskReplies.inFlight(),
        ...[...this.#pending.values(), ...this.#candidateJobs.values(), ...this.#progressQueries.values(), ...this.#managerJobs.values()].map(p => p.promise)])
    }
  }

  stop() {
    if (this.#stopped) return
    for (const id of new Set([...this.#active.values()].map(work => work.id))) {
      if (this.#channels.has(id)) this.#interruptWorkers(id)
    }
    this.#stopped = true
    this.#taskReplies.stop()
    for (const review of this.#clarifications.values()) review.abort()
    for (const job of this.#managerJobs.values()) job.stop.abort()
    for (const job of this.#candidateJobs.values()) job.stop.abort()
    for (const work of this.#active.values()) work.abort.abort()
  }
}
