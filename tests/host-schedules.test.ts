import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type Generation } from '../src/app/automation/index.ts'
import { ProjectService, schedulePeriod, type CloseItem, type ProjectGroup } from '../src/app/projects/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { HostControl } from '../src/host/control.ts'
import { Rooms } from '../src/host/rooms.ts'
import { HostSchedules } from '../src/host/schedules.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input, TakeoverPreview } from '../src/shared/api.ts'

const hour = 3_600_000
const day = 24 * hour
const first = Date.parse('2026-01-31T01:00:00Z')
const owner = 'chen'
const project = 'report'
const spec = { title: '汇总本期销售额', assigneeId: 'writer', cadence: 'daily' as const,
  firstAt: first, timeZone: 'Asia/Shanghai' }
const request = (requestId: string, fields: Input = {}) => ({ conversationId: project, requestId, ...fields })
const create = (override: Input = {}) => request('weekly-request', { ...spec, ...override })

/** Real SQLite, automation, scheduler, project, and handoff. Only the network
 * authority, chat receipt, clock and model are controlled by the test. */
function fixture(t: TestContext) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-schedules-'))
  const room: Conversation = {
    id: project, ownerId: owner, title: '项目群', kind: 'project', agentIds: ['writer', 'guest', 'mgr'],
    memberIds: [owner], managerId: 'mgr', unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
  }
  const child: Conversation = { ...room, id: 'team', kind: 'task', parentId: room.id, managerId: 'submanager' }
  const agents: Agent[] = room.agentIds.map(id => ({
    id, name: id, role: id, ownerId: id === 'guest' ? 'other' : owner, ownerName: owner, shared: true, manager: id === 'mgr',
  }))
  const rooms = {
    accountId: owner, state: { agents },
    room(key: string) {
      assert.ok([project, child.id].includes(key))
      return key === project ? room : child
    },
  }
  const state = {
    now: first, live: true, canRun: true, permitted: true, loseReceipt: false,
    beforePlan: undefined as (() => Promise<void>) | undefined,
  }
  const control = {
    status: () => ({ canRun: state.canRun, paused: !state.canRun }),
    authorize: async () => state.canRun && state.permitted,
  }
  const now = () => state.now
  const calls: Generation[] = []
  const sent: string[] = []
  function open() {
    const store = new SqliteStore(join(temp.path, 'session.sqlite'))
    const automation = new ProjectAutomation(store, {
      now, accountId: owner, workspace: temp.path,
      authorize: async (_, kind) => {
        if (kind === 'dispatch') await state.beforePlan?.()
        return state.live && control.authorize()
      },
      generate: async data => { calls.push(data); return '候选稿：' + data.prompt },
      post: async (_, note) => {
        sent.push(note)
        if (state.loseReceipt && note.startsWith('工作计划')) throw new Error('response lost')
      },
    })
    automation.ensure(room, rooms.state.agents)
    automation.ensure(child, rooms.state.agents)
    const schedules = new HostSchedules(store, {
      now, accountId: owner, rooms, control, automation, live: () => state.live,
    })
    return { automation, schedules, store, service: new ProjectService(store, { now }) }
  }
  const site = open()
  async function close() {
    state.live = false
    site.automation.stop()
    await site.automation.idle()
    site.store.close()
  }
  t.after(async () => { await close(); temp.remove() })
  return Object.assign(site, { rooms, room, child, state, calls, sent,
    async restart(advance: number) {
      await close()
      state.now += advance
      assert.equal(await site.schedules.tick(project), 0)
      state.live = true
      Object.assign(site, open())
    },
    async tick(key = project) {
      const count = await site.schedules.tick(key)
      await site.automation.idle()
      return count
    },
  })
}

test('U187 / P20 restart finds every missing date once and keeps the accepted version and an unknown announcement', async t => {
  const s = fixture(t)
  s.state.now--
  const saved = await s.schedules.command('schedule.create', create())
  assert.deepEqual(await s.schedules.command('schedule.create', create()), saved)
  await assert.rejects(s.schedules.command('schedule.create', create({ title: '修改了要求' })), /同一请求/)
  assert.equal(await s.tick(), 0)
  s.state.now++
  const counts = await Promise.all([s.tick(), s.tick()])
  assert.equal(counts[0] + counts[1], 1)
  const task = s.automation.view(project)!.tasks[0]
  assert.equal(task.status, 'submitted')
  await s.automation.command('project.accept', request('accept', { taskId: task.id, version: task.version }))
  s.state.now += day
  s.state.loseReceipt = true
  assert.equal(await s.tick(), 1)
  assert.equal(s.automation.view(project)!.tasks[1].status, 'failed')
  assert.equal(s.calls.length, 1)
  s.state.loseReceipt = false
  s.room.archived = true
  await s.restart(3 * day)
  assert.equal(s.calls.length, 1)
  assert.equal(await s.tick(), 3)
  assert.equal(await s.tick(), 0)
  const tasks = s.automation.view(project)!.tasks
  assert.deepEqual(tasks.map(row => row.status), ['accepted', 'failed', 'submitted', 'submitted', 'submitted'])
  assert.deepEqual(tasks.map(row => row.title), ['2026-01-31', '2026-02-01', '2026-02-02', '2026-02-03', '2026-02-04']
    .map(date => '日报 · ' + date + '｜' + spec.title))
  assert.equal(s.calls.length, 4)
  assert.equal(s.sent.filter(note => note.startsWith('工作计划')).length, 5)
  assert.equal(s.schedules.view(project)[0].nextAt, first + 5 * day)
  await s.restart(0)
  assert.equal(await s.tick(), 0)
  assert.equal(s.automation.view(project)!.tasks[0].id, task.id)
  assert.equal(s.automation.view(project)!.tasks[0].version, task.version)
})

test('P13 only the current owner with a live lease and an eligible local agent can authorize a schedule', async t => {
  const s = fixture(t)
  const save = (input: Input = {}) => s.schedules.command('schedule.create', create(input))
  s.room.ownerId = 'another'
  await assert.rejects(save(), /群主/)
  s.room.ownerId = owner
  for (const assigneeId of ['guest', 'mgr', 'person', owner]) await assert.rejects(save({ assigneeId }), /本人智能体/)
  for (const bad of [{ firstAt: 0 }, { firstAt: NaN }, { cadence: 'hourly' }, { timeZone: 'Moon/City' },
    { title: ' ' }, { title: 'x'.repeat(2001) }]) await assert.rejects(save(bad))
  s.state.permitted = false
  await assert.rejects(save(), /调度资格/)
  assert.deepEqual(s.schedules.view(project), [])
  s.state.permitted = true
  const saved = await save()
  s.state.canRun = false
  await assert.rejects(s.schedules.command('schedule.pause', request('pause', saved)), /调度资格/)
  assert.equal(await s.tick(), 0)
  s.state.canRun = true
  s.state.permitted = false
  assert.equal(await s.tick(), 0)
  s.state.permitted = true
  s.room.agentIds = ['guest']
  assert.equal(await s.tick(), 0)
  assert.match(s.schedules.view(project)[0].reason!, /授权/)
  s.room.agentIds = ['writer']
  assert.equal(await s.tick(), 1)
  assert.equal(s.calls[0].agentId, 'writer')
})

test('A pause arriving during authorization prevents publication. Resume fills gaps, old requests cannot undo it, and stop is final', async t => {
  const s = fixture(t)
  const saved = await s.schedules.command('schedule.create', create({ cadence: 'weekly' }))
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  s.state.beforePlan = () => { entered.resolve(); return gate.promise }
  const ticking = s.tick()
  await entered.promise
  const pause = () => s.schedules.command('schedule.pause', request('pause', saved))
  await pause()
  gate.resolve()
  assert.equal(await ticking, 0)
  assert.equal(s.calls.length, 0)
  assert.equal(s.schedules.view(project)[0].issued, 0)
  await s.restart(14 * day)
  assert.equal(await s.tick(), 0)
  assert.equal(s.schedules.view(project)[0].status, 'paused')
  assert.equal(s.schedules.view(project)[0].nextAt, first)
  await s.schedules.command('schedule.resume', request('resume', saved))
  await pause()
  assert.equal(await s.tick(), 3)
  assert.equal(s.schedules.view(project)[0].nextAt, first + 21 * day)
  await s.schedules.command('schedule.stop', request('stop', saved))
  await assert.rejects(s.schedules.command('schedule.resume', request('new-resume', saved)), /状态/)
  await s.restart(7 * day)
  assert.equal(await s.tick(), 0)
  assert.equal(s.schedules.view(project)[0].status, 'stopped')
  assert.equal(s.automation.view(project)!.tasks.length, 3)
  assert.ok(!s.service.closeChecklist(project).some(item => item.kind === 'periodic'))
})

test('P20 closing a parent requires the current schedule decisions, and preserve never reactivates a child schedule', async t => {
  const s = fixture(t)
  const conversationId = s.child.id
  const saved = await s.schedules.command('schedule.create', create({ conversationId, firstAt: first + day }))
  const checklist = () => s.automation.command('project.checklist', { conversationId: project }) as Promise<CloseItem[]>
  const old = await checklist()
  assert.deepEqual(old.map(i => [i.groupId, i.id, i.kind]), [[conversationId, saved.scheduleId, 'periodic']])
  await s.schedules.command('schedule.pause', request('pause', { ...saved, conversationId }))
  await assert.rejects(s.automation.command('project.close', request('close1', { checklist: old })), /清单/)
  const current = await checklist()
  await s.automation.command('project.close', request('close2', {
    checklist: current.map(i => ({ ...i, action: 'preserve' })),
  }))
  await s.restart(2 * day)
  assert.equal(await s.tick(conversationId), 0)
  assert.equal(s.schedules.view(conversationId)[0].status, 'stopped')
  assert.equal(s.calls.length, 0)
  assert.equal(s.service.exportGroup(conversationId, owner).closedItems?.[0].action, 'preserve')
})

test('P30 global changes hold missing periods. A targeted change leaves unrelated periods eligible', async t => {
  const s = fixture(t)
  const saved = await s.schedules.command('schedule.create', create())
  const period = schedulePeriod(saved.scheduleId, spec, 0)
  const plan = (title: string) => s.automation.command('project.plan', request(period.requestId, {
    steps: [{ ...period.step, title }],
  }))
  await assert.rejects(plan('替换任务要求'), /期次或要求/)
  assert.equal(s.schedules.view(project)[0].issued, 0)
  await s.automation.command('project.proposeGoal', request('all', { baseVersion: 1, goal: '变更报告范围' }))
  assert.match(s.schedules.view(project)[0].reason!, /目标待裁定/)
  await assert.rejects(plan(period.step.title), /目标待裁定/)
  assert.equal(await s.tick(), 0)
  s.state.now += day
  await s.automation.command('project.decideGoal', request('keep', {
    ids: ['all'], expectedVersion: 1, goal: s.room.title,
  }))
  assert.equal(await s.tick(), 2)
  await s.automation.command('project.proposeGoal', request('first-only', {
    baseVersion: 2, goal: '首期另附说明', affected: [period.step.id],
  }))
  s.state.now += day
  assert.equal(await s.tick(), 1)
  assert.equal(s.calls.length, 3)
})

test('P13 schedule history and issued periods survive A to B to A without conveying membership or dispatch rights', async t => {
  const a = fixture(t)
  const b = fixture(t)
  const saved = await a.schedules.command('schedule.create', create())
  assert.equal(await a.tick(), 1)
  await a.automation.suspendForTransfer(project)
  const packet = a.automation.snapshot(project) as { digest: string, project: ProjectGroup }
  a.state.canRun = false
  b.state.canRun = false
  for (const alter of [
    (group: ProjectGroup) => { group.obligations[0].schedule!.spec.assigneeId = 'guest' },
    (group: ProjectGroup) => { group.obligations[0].schedule!.issued = 0 },
    (group: ProjectGroup) => { group.obligations[0].schedule!.issued = 2 },
    (group: ProjectGroup) => { group.obligations[0].schedule!.changes[0].action = 'resume' },
    (group: ProjectGroup) => { group.plans[0].publishedAt = first - 1 },
    (group: ProjectGroup) => { group.tasks[0].title = '已篡改' },
    (group: ProjectGroup) => {
      const change = group.events.find(e => e.kind === 'schedule-create')!
      const plan = group.events.find(e => e.kind === 'plan')!
      group.events[change.seq - 1] = { ...plan, seq: change.seq }
      group.events[plan.seq - 1] = { ...change, seq: plan.seq }
    },
    (group: ProjectGroup) => { group.obligations = [] },
  ]) {
    const changed = structuredClone(packet.project)
    alter(changed)
    assert.throws(() => b.service.importGroup(project, owner, changed), /周期/)
  }
  b.automation.restore(project, packet)
  a.state.now = b.state.now = first + 2 * day
  assert.equal(await a.tick(), 0)
  assert.equal(await b.tick(), 0)
  b.state.canRun = true
  assert.equal(await b.tick(), 2)
  assert.equal(b.calls.length, 2)
  await b.schedules.command('schedule.pause', request('pause', saved))
  await b.automation.suspendForTransfer(project)
  const back = b.automation.snapshot(project)
  b.state.canRun = false
  a.automation.restore(project, back, packet.digest)
  a.state.canRun = true
  a.automation.recover(project)
  assert.equal(a.schedules.view(project)[0].status, 'paused')
  assert.equal(a.schedules.view(project)[0].issued, 3)
  a.state.now += day
  assert.equal(await a.tick(), 0)
  await a.schedules.command('schedule.resume', request('resume', saved))
  assert.equal(await a.tick(), 1)
  assert.equal(new Set([...a.calls, ...b.calls].map(x => x.taskId)).size, 4)
  assert.equal(a.automation.view(project)!.tasks.length, 4)
})

test('Calendar uses the original monthly date, compensates for shifts and never makes a second task in the repeated hour', () => {
  const monthly = { ...spec, cadence: 'monthly' as const, firstAt: Date.parse('2024-01-31T01:00:00Z') }
  assert.deepEqual([0, 1, 2, 3].map(i => new Date(schedulePeriod('a', monthly, i).at).toISOString().slice(0, 10)),
    ['2024-01-31', '2024-02-29', '2024-03-31', '2024-04-30'])
  const spring = { ...spec, firstAt: Date.parse('2026-03-07T07:30:00Z'), timeZone: 'America/New_York' }
  assert.equal(schedulePeriod('a', spring, 1).at, Date.parse('2026-03-08T07:30:00Z'))
  assert.equal(schedulePeriod('a', spring, 2).at, Date.parse('2026-03-09T06:30:00Z'))
  const fall = { ...spring, firstAt: Date.parse('2026-10-31T05:30:00Z') }
  assert.equal(schedulePeriod('a', fall, 1).at, Date.parse('2026-11-01T05:30:00Z'))
  assert.equal(schedulePeriod('a', fall, 2).at, Date.parse('2026-11-02T06:30:00Z'))
})

test('A long absence is recovered in bounded windows with no permanent cutoff or skipped dates', async t => {
  const s = fixture(t)
  s.state.now = first + 17 * day
  await s.schedules.command('schedule.create', create())
  assert.equal(await s.tick(), 16)
  assert.equal(await s.tick(), 2)
  assert.equal(await s.tick(), 0)
  assert.equal(s.calls.length, 18)
  assert.equal(new Set(s.calls.map(c => c.taskId)).size, 18)
})

test('P13 embedded cloud fences the old client, transfers the schedule and lets only the new client dispatch missed periods', async t => {
  const workspace = mkdtempDisposableSync(join(tmpdir(), 'maxfo-schedule-cloud-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const devices = ['old', 'new'].map(deviceId => new SyncClient({
    deviceId, masterKey: randomBytes(32), call: (action, input, token) => cloud.call(action, input, token),
    openStore: () => new SqliteStore(),
  }))
  const active: Array<{ automation: ProjectAutomation, control: HostControl }> = []
  t.after(async () => {
    for (const { automation, control } of active) {
      control.close()
      automation.stop()
      await automation.idle()
    }
    for (const device of devices) device.expire()
    db.close()
    workspace.remove()
  })
  const [a, b] = devices
  const password = randomUUID()
  const account = await a.register('周期安排', password)
  const { id: assigneeId } = await a.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '写作', shared: false,
  })
  const { id: conversationId } = await a.call<{ id: string }>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '定期汇报', memberIds: [], agentIds: [assigneeId],
  })
  const { id: childId } = await a.call<{ id: string }>('chat.create', {
    requestId: randomUUID(), kind: 'task', parentId: conversationId, title: '销售组', memberIds: [], agentIds: [assigneeId],
  })
  await b.login(account.username, password)
  await b.unlockHistory(account.recoveryKey!)
  let clock = first
  const now = () => clock
  async function prepare(client: SyncClient) {
    const calls: string[] = []
    const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
    const accountId = rooms.accountId
    const automation = new ProjectAutomation(client.store, {
      accountId, workspace: workspace.path, now,
      authorize: (id, kind) => control.authorize(id, kind),
      generate: async input => { calls.push(input.taskId); return '本期候选稿' },
      post: async (id, text, agentId, clientId) => {
        const sent = await client.send(id, text, { agentId, clientId })
        if (sent.status !== 'sent') throw new Error('missing receipt')
      },
    })
    for (const key of [conversationId, childId]) automation.ensure(rooms.view(rooms.room(key)), rooms.state.agents)
    const control: HostControl = new HostControl(client, rooms, {
      recover: id => automation.recover(id),
      restore: (id, snapshot, digest) => automation.restore(id, snapshot, digest),
      snapshot: id => automation.snapshot(id),
      suspendForTransfer: id => automation.suspendForTransfer(id),
    })
    active.push({ automation, control })
    await control.refresh()
    const schedules = new HostSchedules(client.store, {
      accountId, now, rooms, automation, control, live: () => true,
    })
    return { automation, control, schedules, calls }
  }
  const one = await prepare(a)
  const two = await prepare(b)
  const input = create({ conversationId, assigneeId })
  const saved = await one.schedules.command('schedule.create', input)
  await assert.rejects(two.schedules.command('schedule.create', input), /调度资格/)
  assert.equal(await one.schedules.tick(conversationId), 1)
  await one.automation.idle()
  const future = create({ conversationId: childId, assigneeId, cadence: 'weekly', firstAt: first + 90 * day })
  const weekly = await one.schedules.command('schedule.create', future)
  const cancelled = await one.schedules.command('schedule.create', { ...future, title: '已停用', requestId: 'cancelled' })
  await one.schedules.command('schedule.stop', request('stop', { conversationId: childId, ...cancelled }))
  await one.control.refresh()
  await two.control.refresh()
  const review = () => two.control.command('control.preview', { conversationId }) as Promise<TakeoverPreview>
  const takeover = ({ headHash, expectedFence }: TakeoverPreview) => two.control.command('control.takeover', {
    conversationId, headHash, expectedFence, requestId: randomUUID(), confirmed: true,
  })
  const before = await review()
  assert.equal(before.schedules[1].status, 'active')
  await one.schedules.command('schedule.pause', request('pause', { conversationId: childId, ...weekly }))
  await one.control.refresh()
  await assert.rejects(takeover(before), /进度已变化/)
  const preview = await review()
  assert.equal(preview.tasks.length, 1)
  assert.deepEqual(preview.schedules.map(s => [s.id, s.group, s.status, s.issued, s.nextAt]), [
    [saved.scheduleId, '定期汇报', 'active', 1, first + day],
    [weekly.scheduleId, '销售组', 'paused', 0, first + 90 * day],
  ])
  assert.doesNotMatch(JSON.stringify(preview), /weekly-request|已停用|候选稿|requestId|changes/)
  assert.deepEqual(two.schedules.view(childId), [])
  assert.equal(two.control.status(conversationId).canRun, false)
  await takeover(preview)
  clock += 2 * day
  assert.equal(await one.schedules.tick(conversationId), 0)
  await one.control.refresh()
  await two.control.refresh()
  assert.equal(two.control.status(conversationId).canRun, true)
  assert.equal(two.schedules.view(conversationId)[0].id, saved.scheduleId)
  assert.equal(two.schedules.view(childId)[0].status, 'paused')
  assert.equal(await one.schedules.tick(conversationId), 0)
  assert.equal(await two.schedules.tick(conversationId), 2)
  await two.automation.idle()
  assert.deepEqual([one.calls.length, two.calls.length], [1, 2])
  assert.equal(await two.schedules.tick(conversationId), 0)
  assert.deepEqual(two.automation.view(conversationId)!.tasks.map(task => task.id), [...one.calls, ...two.calls])
})
