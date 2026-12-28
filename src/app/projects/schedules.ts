import { fingerprint, member, owner, required, requireThat } from './rules.ts'
import type { Change } from './plan.ts'
import type { Obligation, PeriodicSchedule, PlanInput, ProjectGroup, ScheduleChange, ScheduleSpec } from './types.ts'

const names = { daily: '日报', weekly: '周报', monthly: '月报' }
const verbs = { create: '新增', pause: '暂停', resume: '恢复', stop: '停止' }
const day = 86_400_000
const periodPrefix = 'schedule.plan.'
const taskPrefix = 'schedule.task.'

/** Calendar arithmetic is anchored to the original wall clock, even after a short
 * month, a daylight-saving transition or a move to another device's time zone. */
function calendar(timeZone: string) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
    })
  } catch { throw new Error('请检查周期安排的时区') }
}

function wallTime(zone: Intl.DateTimeFormat, at: number) {
  const p = Object.fromEntries(zone.formatToParts(at).map(part => [part.type, Number(part.value)]))
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, p.fractionalSecond)
}

export function schedulePeriod(id: string, spec: ScheduleSpec, index: number) {
  const zone = calendar(spec.timeZone)
  const target = new Date(wallTime(zone, spec.firstAt))
  if (spec.cadence === 'monthly') {
    const date = target.getUTCDate()
    target.setUTCMonth(target.getUTCMonth() + index + 1, 0)
    target.setUTCDate(Math.min(date, target.getUTCDate()))
  } else target.setUTCDate(target.getUTCDate() + index * (spec.cadence === 'daily' ? 1 : 7))
  const local = target.getTime()
  let at = spec.firstAt
  if (index > 0) {
    // Prefer the earlier occurrence of a repeated hour. A nonexistent hour
    // moves forward by the clock gap for this occurrence only.
    const options = [local - day, local + day].map(t => local - (wallTime(zone, t) - t))
    at = options.find(t => wallTime(zone, t) === local) ?? Math.max(...options)
  }
  const date = target.toISOString().slice(0, 10)
  const key = id + '.' + index
  return {
    at, requestId: periodPrefix + key,
    step: { id: taskPrefix + key, title: names[spec.cadence] + ' · ' + date + '｜' + spec.title,
      assigneeId: spec.assigneeId, dependsOn: [] as string[] },
  }
}

function validateSpec(spec: ScheduleSpec) {
  requireThat(required(spec.title, '周期工作要求').length <= 2000 && !spec.title.includes('\0')
    && required(spec.assigneeId).length <= 192 && !spec.assigneeId.includes('\0')
    && typeof spec.cadence === 'string' && Object.hasOwn(names, spec.cadence) && Number.isSafeInteger(spec.firstAt)
    && spec.firstAt > 0 && spec.firstAt < Date.UTC(9999, 0, 1)
    && required(spec.timeZone, '时区').length <= 128, '周期安排无效')
  calendar(spec.timeZone)
}

function identity(group: ProjectGroup, requestId: string, spec: ScheduleSpec) {
  return 'schedule.' + fingerprint([group.ownerId, group.groupId, requestId, spec])
}
function label(spec: ScheduleSpec) { return names[spec.cadence] + ' · ' + spec.title }
function changeRef(id: string, change: PeriodicSchedule['changes'][number]) {
  return fingerprint([id, change.action, change.requestId])
}

export function scheduleStatus(item: Obligation) {
  return item.status !== 'active' ? 'stopped' : item.schedule?.changes.at(-1)?.action === 'pause' ? 'paused' : 'active'
}

export function scheduleOnHold(group: ProjectGroup, root: ProjectGroup) {
  // A targeted change freezes its affected tasks only. A parent-wide hold
  // applies to all work in a child group, as in the project eligibility check.
  return [group, root].some(g => g.goals.some(p =>
    ['pending', 'conflict'].includes(p.status) && (g !== group || !p.affected)))
}

function validTransition(previous: ScheduleChange['action'] | undefined, action: ScheduleChange['action']) {
  if (!previous) return action === 'create'
  return previous !== 'stop' && (action === 'stop' || action === (previous === 'pause' ? 'resume' : 'pause'))
}

function localAgent(group: ProjectGroup, id: string) {
  const person = member(group, id)
  requireThat(person.kind === 'agent' && person.ownerId === group.ownerId && person.id !== group.adminId,
    '请选择群主在本群的智能体')
}

export function changeSchedule({ group, emit }: Change, actor: string, input: ScheduleChange) {
  owner(group, actor)
  const { requestId, action } = input
  requireThat(required(requestId).length <= 192, '请求编号无效')
  const id = action === 'create' ? identity(group, requestId, input.spec) : required(input.scheduleId)
  for (const existing of group.obligations) {
    const previous = existing.schedule?.changes.find(c => c.requestId === requestId)
    if (!previous) continue
    requireThat(existing.id === id && previous.action === action, '同一请求编号不能提交不同的周期安排')
    return existing
  }
  let item = group.obligations.find(o => o.id === id)
  if (action === 'create') {
    requireThat(!item, '周期安排编号冲突')
    validateSpec(input.spec)
    const spec = structuredClone(input.spec)
    item = { id, label: label(spec), kind: 'periodic', status: 'active', schedule: { spec, issued: 0, changes: [] } }
    group.obligations.push(item)
  }
  requireThat(item?.kind === 'periodic' && item.schedule, '周期安排不存在')
  if (action === 'create' || action === 'resume') localAgent(group, item.schedule.spec.assigneeId)
  requireThat(item.status === 'active' && validTransition(item.schedule.changes.at(-1)?.action, action),
    '周期安排状态已变化，请刷新核对')
  item.schedule.changes.push({ requestId, action })
  if (action === 'stop') item.status = 'closed'
  emit('schedule-' + action, actor, verbs[action] + '周期安排「' + item.label + '」', undefined, changeRef(id, input))
  return item
}

/** Check inside the project transaction, after any asynchronous authority check.
 * A pause, close, or second wakeup may have arrived while awaiting dispatch. */
export function claimPeriod({ group, root, now }: Change, actor: string, input: PlanInput) {
  if (!input.id?.startsWith(periodPrefix)) {
    requireThat(!input.steps.some(s => s.id?.startsWith(taskPrefix)), '请勿占用周期任务编号')
    return
  }
  owner(group, actor)
  const id = input.id.slice(periodPrefix.length, input.id.lastIndexOf('.'))
  const item = group.obligations.find(o => o.id === id)
  requireThat(item?.schedule && scheduleStatus(item) === 'active', '当前周期安排已暂停或停止')
  requireThat(!scheduleOnHold(group, root), '目标待裁定，暂缓周期派工')
  const schedule = item.schedule
  localAgent(group, schedule.spec.assigneeId)
  const expected = schedulePeriod(id, schedule.spec, schedule.issued)
  requireThat(expected.at <= now && expected.requestId === input.id && fingerprint(input.steps) === fingerprint([expected.step]),
    '周期任务的期次或要求已变化')
  schedule.issued++
}

/** The receiving device can recover the assignment, never an old live grant. */
export function verifySchedules(group: ProjectGroup) {
  const commands = new Set<string>()
  const history = group.events.filter(e => e.kind.startsWith('schedule-') || e.kind === 'plan' && e.ref?.startsWith(periodPrefix))
  const events = new Map(history.map(e => [e.ref, e]))
  requireThat(events.size === history.length, '周期事件记录重复')
  const plans = new Map(group.plans.filter(p => p.id.startsWith(periodPrefix)).map(p => [p.id, p]))
  const tasks = new Map(group.tasks.filter(t => t.id.startsWith(taskPrefix)).map(t => [t.id, t]))
  for (const item of group.obligations) {
    const schedule = item.schedule
    if (!schedule) continue
    const { changes, spec, issued } = schedule
    validateSpec(spec)
    requireThat(item.kind === 'periodic' && Array.isArray(changes) && changes.length
      && item.id === identity(group, changes[0].requestId, spec) && item.label === label(spec)
      && spec.assigneeId !== group.adminId && spec.assigneeId !== group.ownerId
      && Number.isSafeInteger(issued) && issued >= 0 && issued <= plans.size, '周期安排与原要求不符')
    let prior: ScheduleChange['action'] | undefined
    let seq = 0
    const transitions: { seq: number, enabled: boolean }[] = []
    for (const change of changes) {
      const event = events.get(changeRef(item.id, change))
      requireThat(required(change.requestId).length <= 192 && !commands.has(change.requestId)
        && validTransition(prior, change.action) && event?.actorId === group.ownerId
        && event.kind === 'schedule-' + change.action && event.seq > seq, '周期安排缺少群主确认或顺序已变化')
      events.delete(event.ref)
      commands.add(change.requestId)
      prior = change.action
      seq = event.seq
      transitions.push({ seq, enabled: prior === 'create' || prior === 'resume' })
    }
    requireThat(item.status === (group.status === 'closed' || prior === 'stop' ? 'closed' : 'active'),
      '周期安排状态与原决定不符')
    let position = 0
    let lastPlan = 0
    for (let i = 0; i < issued; i++) {
      const expected = schedulePeriod(item.id, spec, i)
      const plan = plans.get(expected.requestId)
      const task = tasks.get(expected.step.id)
      const event = events.get(expected.requestId)
      requireThat(event?.kind === 'plan' && event.actorId === group.ownerId && event.seq > lastPlan,
        '周期派工顺序或派工方不符')
      while (transitions[position + 1]?.seq < event.seq) position++
      requireThat(transitions[position].seq < event.seq && transitions[position].enabled, '周期派工缺少有效安排')
      requireThat(plan?.authorId === group.ownerId && plan.taskIds[0] === expected.step.id
        && task?.planId === plan.id && task.title === expected.step.title && plan.publishedAt >= expected.at
        && fingerprint(plan.steps) === fingerprint([expected.step]), '周期任务与原期次不符')
      lastPlan = event.seq
      tasks.delete(expected.step.id)
      events.delete(expected.requestId)
      plans.delete(expected.requestId)
    }
  }
  requireThat(!plans.size && !tasks.size && !events.size, '周期安排或派工依据缺失')
}
