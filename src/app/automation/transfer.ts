import { basename } from 'node:path'
import type { Store } from '../../kernel/store/index.ts'
import type { Task, TaskScheduler } from '../../harness/tasks/index.ts'
import type { ProjectGroup, ProjectService } from '../projects/index.ts'
import type { ProjectView } from '../../shared/api.ts'
import { Workspace, digest } from '../workspace/index.ts'
import { check, hash, taskKey, text, type AutomationOptions, type Detail, type Reply, type TaskPromptRefs, type TaskQuestion, type Version } from './contracts.ts'
import { verifyPause } from './waits.ts'

export const details = 'app.automation.tasks'
export const docs = 'app.automation.documents'
export const receipts = 'app.automation.commands'
export const savedReceipts = 'app.automation.savedCommands'
export const notes = 'app.automation.notes'
const frozenModels = 'app.automation.frozenModels'
const frozenPrompts = 'app.automation.frozenPrompts'
const imports = 'app.automation.handoffs'

export interface Stored {
  fingerprint: string
  reply: Reply
}

interface Scope extends Pick<AutomationOptions, 'taskModelRevision' | 'restoreTaskModel' | 'onReassign' |
  'taskPromptRefs' | 'restoreTaskPrompts'> {
  store: Store
  projects: ProjectService
  scheduler: TaskScheduler
  owner: string
  id: string
  frozen: boolean
}

interface Packet {
  contract: 'automation/1'
  owner: string
  id: string
  project: ReturnType<ProjectService['exportGroup']>
  tasks: ReturnType<TaskScheduler['exportScope']>
  documents: [string, Version][]
  links: [string, Detail][]
  commands: [string, Stored][]
  notes: ProjectView['events']
  /** A digest conveys a requirement, never a local authorization. Null means the source had a gap. */
  modelRevisions?: [string, string | null][]
  promptRefs?: [string, TaskPromptRefs][]
}

export interface ReassignedFinish {
  taskId: string
  assignees: string[]
  at: number
  retentionDays?: number
}

function checkedRetention(choice: Detail['copyRetention']) {
  if (choice === undefined) return
  check(choice && Number.isSafeInteger(choice.revision) && choice.revision > 0 &&
    (choice.days === null || Number.isSafeInteger(choice.days) && choice.days >= 0 && choice.days <= 3650) &&
    Object.keys(choice).length === 2, '任务副本保留设置无效')
  return choice.days ?? undefined
}

/** Read a terminal event only from a verified automation packet. An old holder
 * needs the time of completion, never another assignee's documents or rights. */
export function reassignedFinishes(input: unknown, owner: string, projectId: string, id: string): ReassignedFinish[] {
  const { digest, ...packet } = input as Packet & { digest: string }
  const group = packet.project
  check(packet.contract === 'automation/1' && packet.id === id && packet.owner === owner &&
    group?.groupId === id && group.projectId === projectId && group.ownerId === owner &&
    Array.isArray(group.tasks), '改派任务来源不符')
  const inTask = (t: ProjectGroup['tasks'][number]) =>
    !t.formal && t.status === 'accepted' && t.accepted?.reviewerId === group.adminId
  const tasks = group.tasks.filter(t => t.previousAssignees?.length &&
    (inTask(t) || t.deliveryReceipt || t.status === 'cancelled' || group.status === 'closed'))
  if (!tasks.length) return []
  check(digest === hash(packet) && Array.isArray(group.events) && Array.isArray(packet.links),
    '改派任务的交接记录不完整')
  const links = new Map(packet.links)
  const events = new Map<string, ProjectGroup['events'][number]>()
  const changes = new Map<string, { count: number, last: number }>()
  group.events.forEach((event, index) => {
    if (event.kind === 'reassigned' && event.taskId) {
      check(event.seq === index + 1 && event.groupId === id &&
        (event.actorId === owner || event.actorId === group.adminId), '任务改派依据不符')
      changes.set(event.taskId, { count: (changes.get(event.taskId)?.count ?? 0) + 1, last: event.seq })
      return
    }
    if (!['accepted', 'delivered', 'retired', 'closed'].includes(event.kind)) return
    const key = JSON.stringify([event.kind, event.taskId])
    check(!events.has(key) && event.seq === index + 1 && event.groupId === id &&
      Number.isSafeInteger(event.at) && event.at >= 0, '任务结束记录重复或时间无效')
    events.set(key, event)
  })
  check(links.size === packet.links.length && new Set(group.tasks.map(t => t.id)).size === group.tasks.length,
    '改派任务编号重复')
  return tasks.map(task => {
    const kind = inTask(task) ? 'accepted' : task.deliveryReceipt ? 'delivered' : task.status === 'cancelled' ? 'retired' : 'closed'
    const event = events.get(JSON.stringify([kind, kind === 'closed' ? undefined : task.id]))
    const change = changes.get(task.id)
    check(event && event.actorId === (kind === 'retired' || kind === 'accepted' ? group.adminId : owner) &&
      Array.isArray(task.previousAssignees) && change && change.count === task.previousAssignees.length &&
      change.last < event.seq, '改派任务缺少结束依据')
    if (kind === 'accepted') {
      check(task.accepted && event.ref === task.accepted.version && task.submission?.version === event.ref,
        '改派任务的管理员验收版本不匹配')
    }
    if (kind === 'delivered') {
      const last = links.get(task.id)?.history.at(-1)
      check(task.status === 'accepted' && task.accepted && task.accepted.version === task.submission?.version &&
        event.ref === task.deliveryReceipt && last?.receipt === task.deliveryReceipt &&
        last?.version === task.accepted.version, '改派任务的交付回执不匹配')
    }
    const days = checkedRetention(links.get(task.id)?.copyRetention)
    return { taskId: task.id, assignees: [...task.previousAssignees, task.assigneeId], at: event.at,
      ...(days !== undefined && { retentionDays: days }) }
  })
}

function commandsFor(store: Store, id: string) {
  return store.entries<Stored>(receipts).filter(([key]) => JSON.parse(key)[0] === id)
}

function versionRefs(group: ProjectGroup) {
  const refs = new Map<string, string>()
  for (const task of group.tasks) {
    const submissions = [...task.priorSubmissions]
    if (task.submission) submissions.push(task.submission)
    for (const { result, version } of submissions) {
      check(!refs.has(result), '交接清单含重复候选引用')
      refs.set(result, version)
    }
  }
  return refs
}

function localTasks(group: ProjectGroup) {
  return group.tasks.filter(t => t.assigneeId && t.assigneeId !== group.ownerId && !t.partner && !t.partnerHistory?.length)
}

function revision(value: unknown) {
  check(value === null || typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), '任务模型配置摘要无效')
  return value
}

function exportModels(scope: Scope, group: ProjectGroup) {
  const { store, id, frozen, taskModelRevision } = scope
  if (!taskModelRevision) return
  // Reconstruct the acknowledged handoff even if the source changed its
  // general settings while another device was running this project.
  const prior = store.get<Packet['modelRevisions']>(frozenModels, id)
  if (prior && frozen) return prior
  if (prior) store.delete(frozenModels, id)
  const rows: Packet['modelRevisions'] = localTasks(group).map(task =>
    [task.id, revision(taskModelRevision(id, task.id) ?? null)])
  if (!rows.length) return
  if (frozen) store.set(frozenModels, id, rows)
  return rows
}

function exportPrompts({ store, id, frozen, taskPromptRefs }: Scope, group: ProjectGroup) {
  if (!taskPromptRefs) return
  // A frozen pre-upgrade cut had model receipts alone. Rebuild that exact packet until recovery.
  const prior = store.get<Packet['promptRefs']>(frozenPrompts, id)
  if (frozen && (prior || store.get(frozenModels, id))) return prior
  if (prior) store.delete(frozenPrompts, id)
  const rows: Packet['promptRefs'] = localTasks(group).map(t => [t.id, taskPromptRefs(id, t.id)])
  if (!rows.length) return
  if (frozen) store.set(frozenPrompts, id, rows)
  return rows
}

/** A matching control head skips import. The local service could still have changed. */
export function recoverModels(store: Store, id: string, { taskModelRevision, restoreTaskModel }: AutomationOptions) {
  store.transaction(() => {
    store.delete(frozenPrompts, id)
    const models = store.get<Packet['modelRevisions']>(frozenModels, id)
    if (!models) return
    for (const [taskId, expected] of models) {
      if (expected && expected === taskModelRevision?.(id, taskId)) continue
      check(restoreTaskModel, '当前设备无法核对移交任务的模型授权')
      store.transaction(() => restoreTaskModel(id, taskId, expected ?? undefined, false))
    }
    store.delete(frozenModels, id)
  })
}

function restoreBindings(scope: Scope, group: ProjectGroup, packet: Packet, base?: Packet) {
  const { id, store, onReassign, restoreTaskModel } = scope
  const tasks = localTasks(group)
  const originals = new Map(base?.project.tasks.map(task => [task.id, task]))
  const models = packet.modelRevisions
  const prompts = packet.promptRefs
  if (prompts !== undefined) {
    check(Array.isArray(prompts) && prompts.length === tasks.length && prompts.every((row, index) =>
      Array.isArray(row) && row.length === 2 && row[0] === tasks[index].id), '移交任务提示词清单不完整')
    check(scope.restoreTaskPrompts, '当前设备无法核对移交任务的提示词')
  }
  if (models !== undefined) {
    check(Array.isArray(models) && models.length === tasks.length && models.every((row, index) =>
      Array.isArray(row) && row.length === 2 && row[0] === tasks[index].id), '移交任务模型清单不完整')
    check(restoreTaskModel, '当前设备无法核对移交任务的模型授权')
    for (const [, value] of models) revision(value)
  }
  tasks.forEach((task, index) => {
    const old = originals.get(task.id)
    const reassigned = !!old && old.previousAssignees.length !== task.previousAssignees.length
    if (old) {
      const chain = [...task.previousAssignees, task.assigneeId]
      check(hash(chain.slice(0, old.previousAssignees.length + 1)) ===
        hash([...old.previousAssignees, old.assigneeId]), '原任务的改派记录已变化')
    }
    if (models && restoreTaskModel) {
      store.transaction(() => restoreTaskModel(id, task.id, models[index][1] ?? undefined, reassigned))
    } else if (old && reassigned && onReassign) {
      // Old packets had no model information. Leave unchanged assignments alone.
      store.transaction(() => onReassign(id, task.id, old.assigneeId, task.assigneeId))
    }
    if (prompts) scope.restoreTaskPrompts!(id, task.id, prompts[index][1])
  })
  if (scope.frozen && prompts) store.set(frozenPrompts, id, prompts)
  else store.delete(frozenPrompts, id)
  if (scope.frozen && models) store.set(frozenModels, id, models)
  else store.delete(frozenModels, id)
}

/** Only product facts are transferable. A target must bind its own authorized workspace. */
export function exportPacket(scope: Scope) {
  const { store, projects, scheduler, owner, id } = scope
  return store.transaction(() => {
    const group = projects.getGroup(id)
    const links: [string, Detail][] = []
    const workspace = new Workspace(store, { projectId: id, ownerId: owner })
    check(!workspace.pending().length, '交付待核对，暂时不能移交')
    for (const task of group.tasks) {
      const meta = store.get<Detail>(details, taskKey(id, task.id)) ?? { history: [] }
      check(!meta.pending && !meta.announcement, '请先核实在途交付或计划发布状态')
      // Transfer the formal version reference, never the source directory or a write grant.
      links.push([task.id, { ...meta, history: meta.history.map(h => ({ ...h, path: basename(h.path) })) }])
    }
    const documents: [string, Version][] = []
    for (const [ref, version] of versionRefs(group)) {
      const doc = store.get<Version>(docs, ref)
      check(doc && doc.version === version && digest(doc.text) === doc.digest, '候选内容不完整')
      documents.push([ref, doc])
    }
    const commands = commandsFor(store, id)
    for (const [, command] of commands) {
      if (command.reply.path) command.reply.path = basename(command.reply.path)
    }
    const packet: Packet = {
      contract: 'automation/1', owner, id, links, commands, documents,
      project: projects.exportGroup(id, owner),
      tasks: scheduler.exportScope(owner),
      notes: store.get(notes, id) ?? [],
    }
    const prompts = exportPrompts(scope, group)
    const models = exportModels(scope, group)
    if (models) packet.modelRevisions = models
    if (prompts) packet.promptRefs = prompts
    return { ...packet, digest: hash(packet) }
  })
}

function verifyReplies(id: string, task: ProjectGroup['tasks'][number], meta: Detail, commands: Map<string, Stored>,
  released: Task['released']) {
  if (!meta.replies && !meta.question && meta.modelBlockId === undefined) return
  check(!task.partner && !task.partnerHistory?.length && (!meta.replies || Array.isArray(meta.replies)),
    '任务回复与本地分工不符')
  if (meta.modelBlockId !== undefined) {
    check(meta.modelBlockId === meta.pauseId && task.status === 'paused' && !task.pause?.private &&
      !meta.question && !meta.waits && !meta.goalHold && !meta.interrupted && !meta.successor && !task.submission &&
      text(meta.failure, '上次受阻原因', 2000), '模型受阻记录与暂停状态不符')
  }
  const versions = new Map(task.priorSubmissions.map((draft, index) => [draft.version, index]))
  let previous = -1
  let turn = 0
  const question = (row: TaskQuestion) => {
    const index = row.previousVersion === undefined ? -1 : versions.get(row.previousVersion)
    check(row.version === 'q' + ++turn && index !== undefined && index >= previous &&
      text(row.text, '待补充的问题', 8000) && (row.messageId === undefined ||
        meta.sourceMessageId && text(row.messageId, '追问消息编号')), '任务追问与原派工或版本不符')
    previous = index
  }
  for (const item of meta.replies ?? []) {
    const command = commands.get(taskKey(id, text(item.requestId, '回复编号')))
    if (item.managerQuestion !== undefined) {
      check(!item.question && !item.replyMessageId && !item.blocked &&
        text(item.managerQuestion, '管理员追问', 500), '管理员追问与候选回复不符')
    }
    if (item.blocked) {
      const index = item.blocked.previousVersion === undefined ? -1 : versions.get(item.blocked.previousVersion)
      check(!item.question && !item.replyMessageId && index !== undefined && index >= previous &&
        text(item.blocked.reason, '上次受阻原因', 2000) &&
        released.some(wait => wait.id === item.version && wait.revision === 1 && !wait.operationId && !wait.step),
      '补充资料与受阻记录不符')
      previous = index
    } else if (item.question) {
      question(item.question)
      check(item.version === item.question.version, '任务回复与原问题不符')
    } else {
      const index = versions.get(item.version)
      check(index !== undefined && index > previous, '任务回复与候选版本不符')
      previous = index
    }
    const { replyMessageId } = item
    check(replyMessageId === undefined || item.question?.messageId && text(replyMessageId, '群内回复编号'),
      '群内回复缺少原追问')
    check(command?.reply.taskId === task.id && [task.assigneeId, ...task.previousAssignees].includes(item.expectedAssigneeId) &&
      command.fingerprint === hash(['project.reply', { conversationId: id, taskId: task.id,
        version: item.version, expectedAssigneeId: item.expectedAssigneeId, ...(replyMessageId && { replyMessageId }),
        text: text(item.text, '任务回复', 8000), requestId: item.requestId }]), '任务回复与候选版本或原始回执不符')
  }
  if (meta.question) {
    question(meta.question)
    check(previous === task.priorSubmissions.length - 1 && task.status === 'paused' && !task.submission &&
      !meta.failure && !meta.waits && !meta.goalHold && !meta.successor && !meta.interrupted, '待补充任务与暂停状态不符')
  }
}

function checkProjections(scope: Scope, group: ProjectGroup, links: Map<string, Detail>,
  commands: Map<string, Stored>, documents: Map<string, Version>) {
  const scheduled = new Map(scope.scheduler.list(scope.owner).map(t => [t.id, t]))
  const decisions = new Map<string, ProjectGroup['events'][number]>()
  for (const event of group.events) {
    if (event.kind !== 'accepted' && event.kind !== 'delivered') continue
    const key = taskKey(event.kind, event.taskId!)
    check((event.actorId === scope.owner || event.kind === 'accepted' && event.actorId === group.adminId) &&
      event.taskId && !decisions.has(key), '验收或正式交付的来源不符')
    decisions.set(key, event)
  }
  const written = new Set([...commands.values()].flatMap(({ reply }) => reply.deliveryId
    ? [hash([reply.taskId, reply.version, reply.deliveryId, reply.path])] : []))
  check(scheduled.size === group.tasks.length && links.size === group.tasks.length, '调度清单与项目分工不符')
  for (const task of group.tasks) {
    const projected = scheduled.get(task.id)
    const meta = links.get(task.id)
    check(projected && projected.assignee === (task.partner ? scope.owner : task.assigneeId) &&
      projected.assignmentRev === task.previousAssignees.length + 1 &&
      projected.requirement === task.title &&
      hash(projected.dependencies?.map(s => s.taskId) ?? []) === hash(task.dependsOn), '移交分工已变化')
    check(meta && !meta.pending && !meta.announcement && Array.isArray(meta.history) &&
      meta.history.every(entry => basename(entry.path) === entry.path), '交付历史不完整')
    checkedRetention(meta.copyRetention)
    verifyReplies(scope.id, task, meta, commands, projected.released)
    const review = meta.managerReview
    if (review !== undefined) {
      const match = [...task.priorSubmissions, task.submission].find(doc =>
        doc && doc.result === review.source && doc.version === review.version)
      check(match && ['pending', 'reviewing', 'revising', 'awaitingReply', 'blocked', 'delivered'].includes(review.state) &&
        text(review.reviewId, '审核编号') && text(review.managerId, '管理员') &&
        Number.isSafeInteger(review.attempt) && review.attempt > 0 &&
        Number.isSafeInteger(review.repairs) && review.repairs >= 0 && review.repairs <= 2 &&
        (review.state === 'blocked' ? review.retryable === true : review.retryable === undefined) &&
        (['pending','reviewing'].includes(review.state) ? review.reason === undefined :
          text(review.reason, '审核意见', review.state === 'blocked' ? 2000 : 500)),
        '管理员审核记录与候选不符')
      if (review.state === 'delivered') {
        check(task.accepted?.reviewerId === group.adminId && task.accepted.version === review.version &&
          task.accepted.evidence === review.reason, '管理员交付记录缺少对应验收')
      }
    }
    const proof = meta.followUp
    check(proof === undefined || proof && Number.isSafeInteger(proof.attempt) && proof.attempt > 0 &&
      proof.attempt <= task.attempt && Number.isSafeInteger(proof.nudgedAt) &&
      group.events.some(e => e.kind === 'follow-up' && e.taskId === task.id && e.at === proof.nudgedAt),
    '催问回执与任务记录不符')
    check(!meta.partnerFinish || task.partner && task.accepted, '协作结束记录与验收状态不符')
    check(meta.goalHold === undefined || meta.goalHold === true && task.status === 'paused' &&
      !meta.failure && !task.partner && (group.parentId || task.blockers.includes('目标待裁定')),
    '目标暂停记录与任务不符')
    if (meta.sourceMessageId !== undefined) {
      const source = text(meta.sourceMessageId, '派工来源')
      check(!task.partner && task.origin && (task.origin.partId === 'open' ||
        task.origin.partId === 'direct' && task.origin.messageId === source) &&
        commands.get(taskKey(scope.id, source))?.reply.taskId === task.id, '派工消息与任务回执不符')
    }
    const candidate = projected.candidate
    check(task.submission?.result === candidate?.ref && task.submission?.version === candidate?.version &&
      task.accepted?.version === projected.accepted?.version, '候选版本与验收依据不一致')
    if (task.submission && !task.partner) {
      const doc = documents.get(task.submission.result)
      check(doc && doc.version === task.submission.version && [task.assigneeId, scope.owner].some(actor =>
        task.submission!.evidence === hash([doc.runId, doc.digest, actor])), '候选内容与提交证据不符')
    }
    const acceptance = decisions.get(taskKey('accepted', task.id))
    const delivery = decisions.get(taskKey('delivered', task.id))
    check(!!acceptance === !!task.accepted && !!delivery === !!task.deliveryReceipt, '缺少验收或正式交付记录')
    if (task.accepted) {
      check(acceptance?.ref === task.accepted.version && task.accepted.reviewerId === acceptance.actorId &&
        projected.accepted?.actorId === task.accepted.reviewerId && projected.accepted.evidence === task.accepted.evidence,
      '验收人、版本或依据不一致')
      decisions.delete(taskKey('accepted', task.id))
    }
    for (const basis of [meta.waitBasis, meta.initialWaitBasis]) {
      check(basis === undefined || meta.waits && typeof basis === 'string' &&
        /^[a-f0-9]{64}$/.test(basis), '暂停的项目记忆依据无效')
    }
    if (task.status === 'paused') {
      verifyPause(projected, meta, scope.owner, requestId =>
        commands.get(taskKey(scope.id, requestId))?.fingerprint)
    } else check(!meta.waits, '任务状态与暂停条件不符')
    if (task.deliveryReceipt) {
      const last = meta.history.at(-1)
      check(last?.receipt === task.deliveryReceipt && last.version === task.accepted?.version &&
        acceptance && delivery && delivery.ref === task.deliveryReceipt && delivery.seq > acceptance.seq &&
        written.has(hash([task.id, last.version, last.receipt, last.path])), '正式交付记录冲突')
      decisions.delete(taskKey('delivered', task.id))
    }
    check(!meta.previousTask || scheduled.has(meta.previousTask), '修订缺少原工作')
    check(!meta.successor || scheduled.has(meta.successor), '缺少本次修订记录')
  }
  check(!decisions.size, '验收或交付缺少对应任务')
}

/** Only an extension of the locally acknowledged cut can come back to a prior device. */
function checkContinuation(base: Packet, next: Packet) {
  const documents = new Map(next.documents)
  const commands = new Map(next.commands)
  const links = new Map(next.links)
  check(documents.size === next.documents.length && commands.size === next.commands.length,
    '交接中含重复候选或命令')
  for (const [id, old] of base.documents) {
    const doc = documents.get(id)
    check(doc && hash(doc) === hash(old), '已有候选丢失或被替换')
  }
  for (const [key, old] of base.commands) {
    const command = commands.get(key)
    check(command && hash(command) === hash(old), '本机命令回执与接回记录冲突')
  }
  for (const [taskId, old] of base.links) {
    const link = links.get(taskId)
    check(link && link.previousTask === old.previousTask && link.previousVersion === old.previousVersion &&
      link.sourceMessageId === old.sourceMessageId &&
      (!old.replies || hash(link.replies?.slice(0, old.replies.length) ?? []) === hash(old.replies)) &&
      (link.pauseId !== old.pauseId || !link.goalHold || old.goalHold) &&
      (!old.successor || link.successor === old.successor) &&
      hash(link.history.slice(0, old.history.length)) === hash(old.history), '修订依据或历史交付与本机不符')
    if (old.pauseId) {
      const supplement = link.replies?.find(turn => turn.blocked && turn.version === old.pauseId)
      if (link.modelBlockId === old.pauseId || supplement) {
        check(old.modelBlockId === old.pauseId && (supplement?.blocked?.reason ?? link.failure) === old.failure,
          '补充资料对应的受阻记录与本机不符')
      }
    }
    const choice = old.copyRetention
    if (choice) {
      const nextChoice = link.copyRetention
      check(nextChoice && (nextChoice.revision > choice.revision ||
        nextChoice.revision === choice.revision && nextChoice.days === choice.days), '任务副本保留设置已回退')
      if (choice.days !== null && base.project.tasks.some(t => t.id === taskId &&
        (t.deliveryReceipt || !t.formal && t.accepted?.reviewerId === base.project.adminId))) {
        check(nextChoice.days !== null && nextChoice.days <= choice.days, '已交付任务不能延长副本保留期')
      }
    }
    if (link.pauseId && link.pauseId === old.pauseId && old.waits) {
      check(link.initialWaitBasis === old.initialWaitBasis, '本机暂停的初始依据已变化')
      const changed = link.waitBasis !== old.waitBasis
      check(old.waits.every(w => link.waits?.some(next => next.kind === w.kind &&
        (changed ? next.revision > w.revision : next.revision >= w.revision))),
        '本机暂停条件丢失或版本倒退')
    }
  }
  check(hash(next.notes.slice(0, base.notes.length)) === hash(base.notes), '本机项目记录有缺失')
}

function verifiedPacket(value: unknown, id: string, owner: string) {
  check(value && typeof value === 'object', '交接内容无效')
  const { digest, ...packet } = value as Packet & { digest: string }
  check(packet.contract === 'automation/1' && packet.id === id && packet.owner === owner &&
    packet.project.groupId === id && packet.project.ownerId === owner && digest === hash(packet),
  '交接来源、范围或校验信息不匹配')
  return packet
}

/** A lost acceptance receipt can coexist with a later confirmation of the same
 * candidate. It is local evidence only. No other unsynced command can cross. */
export function reviewProgress(id: string, owner: string, previous: unknown, original: unknown, incoming: unknown) {
  const base = verifiedPacket(previous, id, owner)
  const local = verifiedPacket(original, id, owner)
  const next = verifiedPacket(incoming, id, owner)
  checkContinuation(base, local)
  checkContinuation(base, next)
  checkContinuation({ ...local, commands: base.commands, notes: base.notes }, next)
  const group = local.project
  const prior = base.project
  check(group.status === 'active' && prior.status === 'active' &&
    hash([group.goals, group.disputes, group.obligations, group.plans, group.goalVersion]) ===
    hash([prior.goals, prior.disputes, prior.obligations, prior.plans, prior.goalVersion]) &&
    group.tasks.length === prior.tasks.length, '本机另有目标、计划或未决事项，请保留本机并放弃此次接管')
  const destination = new Map(next.project.tasks.map(t => [t.id, t]))
  const details = new Map(local.links)
  for (const task of group.tasks) {
    const target = destination.get(task.id)
    const old = prior.tasks.find(t => t.id === task.id)
    const meta = details.get(task.id)
    check(old && target && meta && !meta.manualDelivery && !meta.partnerFinish && !meta.waits &&
      !task.partner && !task.partnerHistory?.length && task.deliveryReceipt === old.deliveryReceipt &&
      task.deliveryReceipt === target.deliveryReceipt && task.assigneeId === old.assigneeId &&
      task.assigneeId === target.assigneeId && task.previousAssignees.length === old.previousAssignees.length &&
      hash(task.submission ?? null) === hash(old.submission ?? null) &&
      (!task.accepted || hash([task.accepted, task.submission]) === hash([target.accepted, target.submission])) &&
      (task.status !== 'cancelled' || target.status === 'cancelled') &&
      (task.status !== 'paused' || task.pause?.private === false && ['paused', 'submitted', 'accepted'].includes(target.status)),
    '本机有不同的候选、验收、暂停或交付记录，无法直接采用')
  }
  const commands = new Map(next.commands)
  const extra = local.commands.filter(([key, receipt]) => {
    const remote = commands.get(key)
    if (remote) {
      check(hash(remote) === hash(receipt), '任务回执不一致')
      return false
    }
    const [, requestId] = JSON.parse(key)
    const { taskId, version } = receipt.reply
    check(taskId && version && taskKey(id, requestId) === key &&
      destination.get(taskId)?.accepted?.version === version &&
      hash(receipt.reply) === hash({ taskId, version }) &&
      receipt.fingerprint === hash(['project.accept', { conversationId: id, requestId, taskId, version }]),
    '本机另有未同步指令，无法直接采用')
    return true
  })
  return { base, extra }
}

/** The caller verifies authenticated provenance and the latest control generation first.
 * expectedDigest is taken from the local, previously acknowledged handoff, never the sender. */
export function importPacket(scope: Scope, input: unknown, expectedDigest?: string, acknowledged?: unknown) {
  const { store, projects, scheduler, owner, id } = scope
  check(input && typeof input === 'object', '交接内容无效')
  const { digest: actual, ...packet } = structuredClone(input) as Packet & { digest: string }
  check(packet.contract === 'automation/1' && packet.owner === owner && packet.id === id &&
    actual === hash(packet), '交接来源、范围或校验信息不匹配')
  store.transaction(() => {
    const prior = store.get<string>(imports, id)
    const current = expectedDigest === undefined ? undefined : exportPacket(scope)
    let base: Packet | undefined = current
    if (base) {
      check(current?.digest === expectedDigest, '本机移交后已有变化，不能覆盖当前进度')
      if (current?.digest === actual) {
        // Even an untouched handoff may return to a different local default.
        restoreBindings(scope, projects.getGroup(id), packet, base)
        return
      }
      if (acknowledged !== undefined) {
        check(scope.frozen && current, '请先停止在途任务')
        const selected = reviewProgress(id, owner, acknowledged, current, input)
        base = selected.base
        for (const [key, receipt] of selected.extra) {
          check(!store.get(savedReceipts, key), '本机验收记录已变化')
          store.set(savedReceipts, key, receipt)
          store.delete(receipts, key)
        }
      }
      checkContinuation(base, packet)
    } else {
      if (prior === actual) return
      check(!prior && !commandsFor(store, id).length && !projects.getGroup(id).tasks.length,
        '已有本机记录，不能覆盖当前进度')
    }
    projects.importGroup(id, owner, packet.project, current?.project, acknowledged ? base?.project : undefined)
    if (base) {
      // Restore only the changed records to a nonempty scheduler. Its own
      // continuity checks validate the base, the immutable facts and sequence.
      const priorRows = new Map(base.tasks.head.index.map(r => [JSON.stringify([r.kind, r.id]), r.hash]))
      const changed = new Set(packet.tasks.head.index.flatMap(r => {
        const key = JSON.stringify([r.kind, r.id])
        return priorRows.get(key) === r.hash ? [] : [key]
      }))
      const records = packet.tasks.records.filter(r => changed.has(JSON.stringify([r.kind, r.id])))
      scheduler.importState(owner, { ...packet.tasks, baseDigest: base.tasks.head.digest, records },
        packet.tasks.head.digest, acknowledged && current ? { base: base.tasks, expectedLocal: current.tasks.head.digest } : undefined)
      // Re-export while still in this transaction. This rejects any suspended
      // external effect or approval unsuitable for a device-to-device handoff.
      check(hash(scheduler.exportScope(owner)) === hash(packet.tasks), '接回的任务清单不完整')
    } else scheduler.importScope(owner, packet.tasks)
    const group = projects.getGroup(id)
    const links = new Map(packet.links)
    check(packet.links.length === links.size, '任务引用重复')
    checkProjections(scope, group, links, new Map(packet.commands), new Map(packet.documents))
    const refs = versionRefs(group)
    const existingDocs = new Map(base?.documents)
    for (const [ref, doc] of packet.documents) {
      check(refs.has(ref) && refs.get(ref) === doc.version && digest(text(doc.text, '原文', 4000000)) === doc.digest &&
        (existingDocs.has(ref) || !store.get(docs, ref)), '候选内容缺失、重复或被更改')
      if (!existingDocs.has(ref)) store.set(docs, ref, doc)
      refs.delete(ref)
    }
    check(!refs.size, '候选清单不完整')
    // Only the originating workspace can supply its directory names, including
    // when another device added a revision referring to an older delivery.
    const localHistory = new Map(base?.links.flatMap(([taskId]) =>
      (store.get<Detail>(details, taskKey(id, taskId))?.history ?? []).map(h => [h.receipt, h] as const)))
    for (const [taskId, detail] of links) {
      detail.history = detail.history.map(h => localHistory.get(h.receipt) ?? h)
      store.set(details, taskKey(id, taskId), detail)
    }
    const existingCommands = new Map(base?.commands)
    for (const [key, receipt] of packet.commands) {
      const [room, operation] = JSON.parse(key)
      check(room === id && key === taskKey(id, text(operation, '请求编号')) &&
        /^[a-f0-9]{64}$/.test(receipt.fingerprint) && (existingCommands.has(key) || !store.get(receipts, key)),
        '请求回执不属于该项目')
      const saved = store.get<Stored>(savedReceipts, key)
      check(!saved || hash(saved) === hash(receipt), '旧请求与本机保留记录冲突')
      if (!existingCommands.has(key)) store.set(receipts, key, receipt)
    }
    check(Array.isArray(packet.notes), '移交事件无效')
    restoreBindings(scope, group, packet, base)
    store.set(notes, id, packet.notes)
    store.set(imports, id, actual)
  })
}
