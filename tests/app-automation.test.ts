import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { ProjectAutomation, type AutomationOptions, type Generation, type PartnerResult } from '../src/app/automation/index.ts'
import { hash } from '../src/app/automation/contracts.ts'
import { ProjectService, schedulePeriod } from '../src/app/projects/index.ts'
import { Workspace, digest } from '../src/app/workspace/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'chen'
const room: Conversation = {
  id: 'report', ownerId: owner, title: '双语年报', kind: 'project', agentIds: ['writer', 'translator', 'guest', 'mgr'],
  managerId: 'mgr', memberIds: [owner], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: id === 'guest' ? 'other' : owner, ownerName: '陈悦', shared: true, manager: id === 'mgr',
}))

const single = { steps: [{ id: 'sales', title: '销售额 315 万元', assigneeId: 'writer' }] }
const english: Conversation = {
  ...room, id: 'english', kind: 'task', title: '英文工作组', parentId: room.id,
  managerId: 'manager-en', agentIds: ['writer', 'guest', 'manager-en'], memberIds: [owner, 'other'],
}
function partnerResult(): PartnerResult {
  return {
    grant: {
      id: 'grant', conversationId: english.id, requesterId: owner, ownerId: 'other', agentId: 'guest',
      taskId: 'translation', payerId: owner, modelId: 'translator', materialVersion: 'section-three-v1',
      duration: 'once', status: 'active', revision: 1, createdAt: 1, expiresAt: Date.now() + 60_000,
      approvals: { invite: true, cooperate: true, materials: true, memoryHistory: true, payment: true },
    },
    agentName: '晓衡', requestId: 'assignment-message', replyId: 'result-message',
    title: '将第三章译成英语', text: 'Chapter III',
  }
}
const input = (requestId: string, data: Input = {}) => ({ conversationId: room.id, requestId, ...data })

function fixture(t: TestContext, extra: Partial<AutomationOptions> = {}) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-automation-'))
  const folder = realpathSync.native(temp.path)
  const workspace = join(folder, 'reports')
  mkdirSync(workspace)
  const store = new SqliteStore(join(folder, 'session.sqlite'))
  const generated: Generation[] = []
  const posts: { text: string, by?: string, id?: string }[] = []
  const options: AutomationOptions = {
    accountId: owner, workspace,
    generate: async data => {
      generated.push(data)
      return '候选稿\n' + data.prompt
    },
    post: async (_, text, by, id) => { posts.push({ text, by, id }) },
    ...extra,
  }
  const app = new ProjectAutomation(store, options)
  app.ensure(room, roster)
  const task = (id = 'sales') => app.view(room.id)!.tasks.find(x => x.id === id)!
  const cmd = (action: string, request: string, data: Input = {}) =>
    app.command('project.' + action, input(request, data))
  const step = (action: string, key: string, data: Input = {}) => cmd(action, key, { taskId: 'sales', ...data })
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
    temp.remove()
  })
  return { app, options, task, cmd, step, posts, generated, store, workspace }
}

const reviewChoice = (enabled: boolean) => ({ enabled, confirmed: true })
const decision = (planId: string) => ({ planId, goalVersion: 1, confirmed: true })

test('群主审批只影响新计划，待批不公开、不占执行名额，拒绝整份计划并保留原回执', async t => {
  const { app, cmd, generated, posts, task, store } = fixture(t)
  const projects = new ProjectService(store)
  assert.equal(app.view(room.id)!.reviewPlans, false)
  assert.throws(() => projects.setPlanReview(room.id, 'writer', true), /群主/)
  await assert.rejects(cmd('setPlanReview', 'invalid', { enabled: true }), /确认/)
  await cmd('setPlanReview', 'on', reviewChoice(true))
  await assert.rejects(cmd('plan', 'stale', { ...single, expectedReview: false }), /设置已变化/)
  const plan = { steps: [{...single.steps[0], dueAt: 1}, { id: 'translate', assigneeId: 'translator',
    title: '翻译成英文', dependsOn: ['sales'] }] }
  const receipt = await cmd('plan', 'annual', plan)
  await app.review(room.id)
  await app.idle()
  assert.deepEqual(task().blockers, ['计划待审批'])
  assert.deepEqual(task('translate').blockers, ['计划待审批', '等待前置成果'])
  assert.deepEqual([posts.length, generated.length], [0, 0])
  const packet = JSON.parse(JSON.stringify(app.snapshot(room.id)))
  const queued = packet.tasks.records.filter((r: {kind: string}) => r.kind === 'work')
  assert.deepEqual(queued.map((r: {value: {admitted: boolean}}) => r.value.admitted), [false, false])
  await assert.rejects(cmd('pause', 'pause', {taskId:'sales'}), /审批/)
  await cmd('setPlanReview', 'off', reviewChoice(false))
  await assert.rejects(cmd('plan', 'other', { steps: [
    { id: 'later', assigneeId: 'writer', title: '依赖未批准计划', dependsOn: ['sales'] },
  ] }), /待审批/)
  await cmd('direct', 'independent', {agentId:'writer', text:'独立任务'})
  await app.idle()
  assert.deepEqual(generated.map(g => g.sourceMessageId), ['independent'])
  assert.equal(app.view(room.id)!.pendingPlans!.length, 1)
  app.setCopyRetention(room.id, 'sales', 'writer', 7)
  await cmd('rejectPlan', 'reject', decision('annual'))
  assert.equal(app.copyRetention(room.id, 'sales').days, 7)
  assert.deepEqual(await cmd('plan', 'annual', plan), receipt)
  await assert.rejects(cmd('approvePlan', 'late', decision('annual')), /变化/)
  assert.deepEqual([task().status, task('translate').status], ['cancelled', 'cancelled'])
  assert.deepEqual(app.view(room.id)!.pendingPlans, [])
  const next = fixture(t)
  next.app.restore(room.id, app.snapshot(room.id))
  assert.equal(next.task().status, 'cancelled')
})

test('审批重新核对调度资格、成员及原目标，过期计划仍可由群主拒绝', async t => {
  let allowed = true
  const { app, cmd, generated, task } = fixture(t, { authorize: async () => allowed })
  await cmd('setPlanReview', 'on', reviewChoice(true))
  await cmd('plan', 'annual', single)
  allowed = false
  await assert.rejects(cmd('approvePlan', 'denied', decision('annual')), /调度/)
  allowed = true
  app.ensure({ ...room, agentIds: ['mgr'] }, roster)
  await assert.rejects(cmd('approvePlan', 'removed', decision('annual')), /执行者/)
  app.ensure(room, roster)
  await cmd('proposeGoal', 'goal', { baseVersion: 1, goal: '调整统计范围' })
  await assert.rejects(cmd('approvePlan', 'hold', decision('annual')), /目标/)
  await cmd('decideGoal', 'keep', {ids:['goal'], expectedVersion:1, goal:room.title})
  await assert.rejects(cmd('approvePlan', 'stale', decision('annual')), /失效/)
  await cmd('rejectPlan', 'reject', decision('annual'))
  assert.equal(task().status, 'cancelled')
  assert.equal(generated.length, 0)
})

test('待审批的点名分工随项目交接，接管端批准一次，原消息和新设置均可带回', async t => {
  const a = fixture(t), b = fixture(t)
  await a.cmd('setPlanReview', 'on', reviewChoice(true))
  await a.cmd('direct', 'original', { agentId: 'writer', text: '核对附件' })
  await a.app.idle()
  assert.match(a.posts[0].text, /等待群主.*批准/)
  assert.equal(a.generated.length, 0)
  await a.app.suspendForTransfer(room.id)
  const outgoing = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
  const [plan] = a.app.view(room.id)!.pendingPlans!
  await assert.rejects(a.cmd('approvePlan', 'frozen', decision(plan.id)), /交接/)
  const {digest: _digest, ...changed} = structuredClone(outgoing)
  changed.project.plans[0].status = 'published'
  assert.throws(() => b.app.restore(room.id, {...changed, digest:hash(changed)}), /缺少群主批准/)
  b.app.restore(room.id, outgoing)
  assert.equal(b.app.view(room.id)!.reviewPlans, true)
  assert.deepEqual(b.app.view(room.id)!.pendingPlans, [plan])
  await b.cmd('setPlanReview', 'off', reviewChoice(false))
  const approve = () => b.cmd('approvePlan', 'approval', decision(plan.id))
  await Promise.all([approve(), approve()])
  await b.app.idle()
  assert.deepEqual(b.generated.map(g => g.sourceMessageId), ['original'])
  assert.equal(b.task(plan.steps[0].taskId).status, 'submitted')
  await b.app.suspendForTransfer(room.id)
  a.app.restore(room.id, b.app.snapshot(room.id), outgoing.digest)
  a.app.recover(room.id)
  assert.equal(a.app.view(room.id)!.reviewPlans, false)
  assert.deepEqual(a.app.view(room.id)!.pendingPlans, [])
  await a.cmd('approvePlan', 'approval', decision(plan.id))
  assert.equal(a.generated.length, 0)
})

test('管理员点名建议准确提示待批，批准后保留原消息，原分工的修订不重走审批', async t => {
  const notices: string[] = []
  const { app, cmd, generated } = fixture(t, {
    managerCandidates: () => [{id:'writer', name:'作者', role:'撰写', abilities:[]}],
    answerManager: async () => ({ assigneeId: 'writer' }),
    post: async (_, text, _by, clientId) => {
      notices.push(text)
      return {id:'post-' + notices.length, clientId:clientId!}
    },
  })
  await cmd('setPlanReview', 'on', reviewChoice(true))
  await app.observe(room.id, {id:'manager-message', authorId:owner, text:'@管理员 请安排撰写销售报告'})
  await app.idle()
  assert.match(notices[0], /拟由「作者」.*等待群主.*批准/)
  const [plan] = app.view(room.id)!.pendingPlans!
  assert.equal(plan.kind, 'message')
  assert.equal(generated.length, 0)
  await cmd('approvePlan', 'ok', decision(plan.id))
  await app.idle()
  const taskId = plan.steps[0].taskId
  assert.equal(generated[0].sourceMessageId, 'manager-message')
  assert.ok(app.managerAssigned(room.id, taskId, 'manager-message', 'writer'))
  await cmd('accept', 'accept', { taskId })
  await cmd('revise', 'fix', { taskId, text: '群主按原分工修订' })
  assert.deepEqual(app.view(room.id)!.pendingPlans, [])
})

test('周期任务按期审批，大群审批不改变小群的外部协作授权', async t => {
  const partner = partnerResult()
  const { app, cmd, store, generated } = fixture(t, {
    partnerGrant: async () => partner.grant, finishPartner: async () => {},
  })
  await cmd('setPlanReview', 'on', reviewChoice(true))
  const spec = { title: '核对日报', assigneeId: 'writer', cadence: 'daily' as const,
    firstAt: Date.now() - 86400000, timeZone: 'Asia/Shanghai' }
  const schedule = new ProjectService(store).changeSchedule(room.id, owner, {action:'create',requestId:'daily',spec})
  const periods = [0,1].map(i => schedulePeriod(schedule.id, spec, i))
  for (const period of periods) await cmd('plan', period.requestId, { steps: [period.step] })
  assert.deepEqual(app.view(room.id)!.pendingPlans!.map(p => p.kind), ['schedule', 'schedule'])
  await cmd('rejectPlan', 'skip', decision(periods[0].requestId))
  await cmd('approvePlan', 'run', decision(periods[1].requestId))
  await app.idle()
  assert.deepEqual(generated.map(g => g.taskId), [periods[1].step.id])
  app.ensure(english, roster)
  assert.equal(app.view(english.id)!.reviewPlans, false)
  await assert.rejects(cmd('setPlanReview', 'sub', {conversationId:english.id, ...reviewChoice(true)}), /大群/)
  await app.receivePartnerResult(partner)
  assert.equal(app.view(english.id)!.tasks[0].status, 'submitted')
  assert.equal(generated.length, 1)
  fixture(t).app.restore(room.id, app.snapshot(room.id))
})

test('P02 / P07 a direct message, retry, and observer cannot create duplicate work', async t => {
  const { app, cmd, generated, posts, store } = fixture(t)
  const direct = { text: '请翻译第三章', agentId: 'writer' }
  const [first, replay] = await Promise.all([cmd('direct', 'message', direct), cmd('direct', 'message', direct)])
  assert.deepEqual(first, replay)
  await app.idle()
  const service = new ProjectService(store)
  service.review(room.id)
  assert.deepEqual(await cmd('direct', 'message', direct), first)
  await assert.rejects(cmd('direct', 'message', { ...direct, text: '换了要求' }), /同一请求/)
  await assert.rejects(cmd('direct', 'observer', { ...direct, origin: 'observer' }), /真人直接/)
  assert.equal(generated.length, 1)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].by, 'writer')
  assert.equal(generated[0].sourceMessageId, 'message')
  assert.equal(service.getGroup(room.id).requests[0].taskId, generated[0].taskId)
  await cmd('direct', 'different', direct)
  await app.idle()
  assert.equal(generated.length, 2)
  assert.equal(generated[1].sourceMessageId, 'different')
  assert.equal(app.view(room.id)!.tasks.length, 2)
})

test('P27 local bilingual flow shares only accepted prerequisites, verifies backup and delivery', async t => {
  const backups = new Map<string, Buffer>()
  const { app, cmd, posts, task, generated, workspace } = fixture(t, {
    backupPort: {
      async put(item, bytes) { backups.set(item.deliveryId, Buffer.from(bytes)); return item.deliveryId },
      async get(_, id) { return backups.get(id)! },
    },
  })
  await cmd('plan', 'plan', {
    steps: [
      ...single.steps, { id: 'other', title: '说明', assigneeId: 'writer' },
      { id: 'english', title: '翻译为英文', assigneeId: 'translator', dependsOn: ['sales'] },
    ],
  })
  await app.idle()
  assert.match(posts[0].text, /工作计划/)
  assert.equal(posts[0].by, room.managerId)
  assert.equal(task().status, 'submitted')
  assert.equal(task('other').status, 'submitted')
  assert.equal(task('english').status, 'waiting')
  await cmd('accept', 'ok', { taskId: 'sales', version: 'v1' })
  await app.idle()
  assert.equal(task('english').status, 'submitted')
  assert.equal(generated.length, 3)
  assert.ok(generated.every(call => call.sourceMessageId === undefined))
  assert.match(generated[2].prompt, /销售额 315/)
  assert.doesNotMatch(generated[2].prompt, /说明/)
  await cmd('accept', 'ok-en', { taskId: 'english' })
  const submit = { taskId: 'english', version: 'v1', filename: '英文稿.md', backup: true }
  const result = await cmd('deliver', 'send-en', submit)
  assert.deepEqual(await cmd('deliver', 'send-en', submit), result)
  assert.equal(task('english').status, 'delivered')
  assert.equal(task('english').reason, '备份已核验')
  assert.equal(backups.size, 1)
  const bytes = readFileSync(join(workspace, '英文稿.md'))
  assert.deepEqual([...backups.values()][0], bytes)
  assert.equal(task('english').text, bytes.toString('utf8'))
  assert.equal(posts.length, 7)
})

test('P09 / P19 immutable publication, no unsafe overwrite, revised content needs fresh approval', async t => {
  const { app, task, cmd, step, store, workspace } = fixture(t)
  await cmd('plan', 'p1', single)
  await app.idle()
  await assert.rejects(step('deliver', 'early', { filename: 'test.md' }), /尚未验收/)
  assert.deepEqual(readdirSync(workspace), [])
  await step('revise', 'manual', { text: '已修订', version: 'v1' })
  assert.equal(task().version, 'v2')
  await assert.rejects(step('accept', 'stale', { version: 'v1' }), /候选版本/)
  await step('accept', 'ap1', { version: 'v2' })
  await assert.rejects(step('deliver', 'escape', { filename: '../x.txt' }))
  await assert.rejects(step('deliver', 'script', { filename: 'y.cmd' }))
  writeFileSync(join(workspace, 'current.txt'), '本地已更新')
  await assert.rejects(step('deliver', 'collision', { filename: 'current.txt' }), /原件版本/)
  assert.equal(readFileSync(join(workspace, 'current.txt'), 'utf8'), '本地已更新')
  await step('deliver', 'publication', { filename: '年报.md' })
  assert.equal(task().reason, '仅本地')
  const { taskId } = await step('revise', 'correct', { text: '数字修正' }) as { taskId: string }
  assert.notEqual(taskId, 'sales')
  assert.equal(task(taskId).status, 'submitted')
  assert.equal(task(taskId).version, 'v3')
  await assert.rejects(cmd('deliver', 'stale-approval', { taskId, filename: 'v3.md' }))
  await cmd('accept', 'next-approval', { taskId, version: 'v3' })
  await cmd('deliver', 'new-file', { taskId, filename: 'v3.md' })
  assert.equal(readFileSync(join(workspace, '年报.md'), 'utf8'), '已修订')
  assert.equal(readFileSync(join(workspace, 'v3.md'), 'utf8'), '数字修正')
  const ws = new Workspace(store, { ownerId: owner, projectId: room.id })
  const versions = ws.deliveries()
  assert.equal(versions.length, 2)
  assert.equal(versions[1].revisionOf, versions[0].id)
  assert.deepEqual(task(taskId).history, [{ version: 'v2', path: '年报.md' }, { version: 'v3', path: 'v3.md' }])
})

test('P10 a disputed submission is not accepted or delivered', async t => {
  const { app, cmd, step, store, workspace } = fixture(t)
  await cmd('plan', 'p1', single)
  await app.idle()
  const service = new ProjectService(store)
  const dispute = service.openDispute(room.id, 'sales', owner, '两种语言的销售额不符')
  await assert.rejects(step('accept', 'early'), /专业分歧/)
  await assert.rejects(step('deliver', 'early-file', { filename: 'todo.md' }))
  assert.deepEqual(readdirSync(workspace), [])
  service.resolveDispute(room.id, dispute.id, owner, '已核对原始数字，原文正确', false)
  await step('accept', 'ok')
  await step('deliver', 'publish', { filename: 'report.md' })
  assert.equal(readdirSync(workspace).length, 1)
})

test('stale completion after a pause cannot be accepted. A replacement run has a new id', async t => {
  let finish!: (value: string) => void
  let started!: () => void
  const first = new Promise<string>(resolve => { finish = resolve })
  const waiting = new Promise<void>(resolve => { started = resolve })
  const calls: Generation[] = []
  const { app, task, step, cmd } = fixture(t, { generate: async input => {
    calls.push(input)
    if (calls.length > 1) return '重新生成'
    started()
    return first
  } })
  await cmd('plan', 'p', single)
  await waiting
  await step('pause', 'pause')
  assert.equal(task().status, 'paused')
  assert.ok(calls[0].signal.aborted)
  finish('已过期的内容')
  await app.idle()
  assert.equal(task().text, undefined)
  await step('resume', 'resume')
  await app.idle()
  assert.notEqual(calls[0].runId, calls[1].runId)
  assert.equal(task().text, '重新生成')
})

test('多个在途生成在失权后按快照顺序暂停，其他群和正常模型失败互不影响', async t => {
  const other = { ...room, id: 'separate', title: '独立项目', managerId: 'separate-manager',
    agentIds: ['writer', 'separate-manager'] }
  const first = Promise.withResolvers<string>(), second = Promise.withResolvers<string>()
  const third = Promise.withResolvers<string>(), separate = Promise.withResolvers<string>()
  const ready = Promise.withResolvers<void>()
  const pending = new Map([['sales', first], ['second', second], ['third', third], ['separate', separate]])
  let denied = false
  const { app, cmd, task } = fixture(t, {
    authorize: async id => id !== room.id || !denied,
    generate: async input => {
      const key = input.conversationId === other.id ? 'separate' : input.taskId
      const job = pending.get(key)!
      pending.delete(key)
      if (!pending.size) ready.resolve()
      return job.promise
    },
  })
  try {
    app.ensure(other, [...roster, { ...roster.at(-1)!, id: other.managerId }])
    await cmd('plan', 'p', { steps: [...single.steps,
      { id: 'second', title: '成本', assigneeId: 'writer' },
      { id: 'third', title: '预测', assigneeId: 'writer' }] })
    await cmd('plan', 'other', { ...single, conversationId: other.id })
    await ready.promise
    app.checkpoint(room.id)
    third.reject(new Error('仅本次模型失败'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(task('third').status, 'failed')
    assert.equal(task().status, 'running')
    assert.equal(task('second').status, 'running')
    const expected = app.checkpoint(room.id)
    app.checkpoint(other.id)
    denied = true
    second.resolve('迟到的第二项')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(task().status, 'paused')
    assert.equal(task('second').status, 'paused')
    assert.equal(app.view(other.id)!.tasks[0].status, 'running')
    first.resolve('迟到的第一项')
    separate.resolve('正常完成')
    await app.idle()
    assert.deepEqual(app.snapshot(room.id), expected)
    assert.equal(app.view(other.id)!.tasks[0].text, '正常完成')
  } finally {
    for (const job of [first, second, third, separate]) job.resolve('结束')
  }
})

test('failure stays local and retry is explicit after restart', async t => {
  const { app, cmd, store, options, task } = fixture(t, {
    generate: async () => { throw new Error('private value stays out of the group') },
  })
  await cmd('plan', 'p', single)
  await app.idle()
  assert.equal(task().status, 'failed')
  assert.doesNotMatch(JSON.stringify(app.view(room.id)), /private value/)
  app.stop()
  const resumed = new ProjectAutomation(store, { ...options, generate: async () => '继续' })
  resumed.ensure(room, roster)
  resumed.recover()
  await resumed.idle()
  assert.equal(resumed.view(room.id)!.tasks[0].status, 'failed')
  await resumed.command('project.retry', input('retry', { taskId: 'sales' }))
  await resumed.idle()
  assert.equal(resumed.view(room.id)!.tasks[0].text, '继续')
  resumed.stop()
})

test('authority and member failures leave no partial project or dispatch', async t => {
  let revoked = false
  const { app, cmd, generated, step, workspace } = fixture(t, {
    authorize: async (_, kind) => kind !== 'deliver' || !revoked,
  })
  for (const assigneeId of ['guest', 'mgr', 'unknown']) {
    await assert.rejects(cmd('plan', 'p', { steps: [{ title: '私密', assigneeId }] }))
  }
  await assert.rejects(cmd('plan', 'p', {
    steps: [{ id: 'a', title: '循环', assigneeId: 'writer', dependsOn: ['a'] }],
  }))
  assert.deepEqual(app.view(room.id)!.tasks, [])
  assert.equal(generated.length, 0)
  await cmd('plan', 'p', single)
  await app.idle()
  await step('accept', 'verify')
  revoked = true
  await assert.rejects(step('deliver', 'reject'), /调度资格/)
  assert.deepEqual(readdirSync(workspace), [])
  app.ensure({ ...room, ownerId: 'not-me' }, roster)
  assert.equal(app.view(room.id), undefined)
  await assert.rejects(cmd('direct', 'not-allowed', { agentId: 'writer', text: '工作' }))
})

test('P20 closing a project includes all task groups and checks the reviewed checklist', async t => {
  const { app, cmd, step } = fixture(t)
  const sub: Conversation = { ...room, kind: 'task', title: '译文', id: 'translation', parentId: room.id, managerId: 'submanager' }
  app.ensure(sub, roster)
  await cmd('plan', 'first', single)
  await app.idle()
  const checklist = await cmd('checklist', 'inspect')
  await app.command('project.plan', input('second', { ...single, conversationId: sub.id }))
  await app.idle()
  await assert.rejects(cmd('close', 'stale', { checklist }), /清单有变化/)
  await cmd('close', 'confirmed', { checklist: await cmd('checklist', 'inspect-again') })
  assert.equal(app.view(room.id)!.status, 'closed')
  assert.equal(app.view(sub.id)!.status, 'closed')
  assert.equal(app.view(sub.id)!.tasks[0].status, 'cancelled')
  await assert.rejects(step('accept', 'late'))
})

test('P02 direct assignment retains its signed message reference over a retry and a handoff', async t => {
  const a = fixture(t, { generate: async () => { throw new Error('offline') } })
  const b = fixture(t)
  const result = await a.cmd('direct', 'original-signed-message', {
    text: '整理附件', agentId: 'writer', sourceMessageId: 'untrusted-field',
  }) as { taskId: string }
  await a.app.idle()
  assert.equal(a.task(result.taskId).status, 'failed')
  await a.app.suspendForTransfer(room.id)
  b.app.restore(room.id, JSON.parse(JSON.stringify(a.app.snapshot(room.id))))
  await b.cmd('retry', 'retry-receipt', { taskId: result.taskId, sourceMessageId: 'another-untrusted-field' })
  await b.app.idle()
  assert.equal(b.generated.length, 1)
  assert.equal(b.generated[0].sourceMessageId, 'original-signed-message')
  assert.equal(b.generated[0].conversationId, room.id)
  assert.equal(b.generated[0].taskId, result.taskId)
})

test('R13 in-flight and waiting consumers stop together and retry against the new approved chain', async t => {
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const { app, cmd, task, step } = fixture(t, { generate: async ({ taskId, signal, prompt }) => {
    if (taskId === 'aggregate') {
      started()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      return '旧的迟到结果'
    }
    return prompt
  } })
  await cmd('plan', 'p', { steps: [...single.steps,
    { id: 'aggregate', title: '合稿', assigneeId: 'writer', dependsOn: ['sales'] },
    { id: 'cover', title: '封面', assigneeId: 'translator', dependsOn: ['aggregate'] }] })
  await app.idle()
  await step('accept', 'sales-ok')
  await running
  const fixed = await step('revise', 'correct', { text: '改为 316 万元' }) as { taskId: string }
  await app.idle()
  assert.equal(task('aggregate').status, 'failed')
  assert.equal(task('aggregate').text, undefined)
  assert.equal(task('cover').status, 'failed')
  const handoff = fixture(t)
  handoff.app.restore(room.id, app.snapshot(room.id))
  assert.equal(handoff.task('cover').status, 'failed')
  assert.equal(handoff.task('aggregate').status, 'failed')
  await assert.rejects(cmd('retry', 'too-soon', { taskId: 'aggregate' }), /前置成果/)
  await cmd('accept', 'ok2', fixed)
  await assert.rejects(cmd('retry', 'cover-first', { taskId: 'cover' }), /前置成果/)
  const draft = await cmd('retry', 'retry-draft', { taskId: 'aggregate' }) as { taskId: string }
  await app.idle()
  assert.notEqual(draft.taskId, 'aggregate')
  assert.match(task(draft.taskId).text!, /316/)
  assert.doesNotMatch(task(draft.taskId).text!, /315|迟到/)
  assert.equal(task('aggregate').status, 'cancelled')
  await cmd('accept', 'draft-ok', { taskId: draft.taskId })
  const cover = await cmd('retry', 'retry-cover', { taskId: 'cover' }) as { taskId: string }
  await app.idle()
  assert.equal(task(cover.taskId).status, 'submitted')
  assert.deepEqual(task(cover.taskId).dependsOn, [draft.taskId])
  const other = fixture(t)
  other.app.restore(room.id, app.snapshot(room.id))
  assert.equal(other.task(cover.taskId).text, task(cover.taskId).text)
})

test('R13 changing an input of an unapproved draft retains its old evidence and permits a new review', async t => {
  const { app, cmd, step, task } = fixture(t)
  await cmd('plan', 'plan', {
    steps: [...single.steps, { id: 'draft', title: '翻译', dependsOn: ['sales'], assigneeId: 'translator' }],
  })
  await app.idle()
  await step('accept', 'v1')
  await app.idle()
  const original = task('draft').text
  const replacement = await step('revise', 'fix', { text: '销售额 317 万元' }) as { taskId: string }
  await assert.rejects(cmd('accept', 'stale', { taskId: 'draft' }), /前置成果/)
  await cmd('accept', 'v2', replacement)
  const revised = await cmd('revise', 'translate', { taskId: 'draft', text: '3.17 million' }) as { taskId: string }
  assert.equal(task('draft').status, 'cancelled')
  assert.equal(task('draft').text, original)
  assert.equal(task(revised.taskId).version, 'v2')
  assert.deepEqual(task(revised.taskId).dependsOn, [replacement.taskId])
  await cmd('accept', 'approve', revised)
  const other = fixture(t)
  other.app.restore(room.id, app.snapshot(room.id))
  assert.equal(other.task('draft').text, original)
  assert.equal(other.task(revised.taskId).status, 'accepted')
})

test('P27 / P31 verified guest results enter owner review, never run locally, and close after acceptance', async t => {
  const packet = partnerResult()
  let live = structuredClone(packet.grant)
  let permitted = false
  let attempts = 0
  const { app, generated, workspace, options, store } = fixture(t, {
    authorize: async () => permitted,
    partnerGrant: async () => live,
    finishPartner: async (id, grant) => {
      assert.equal(id, english.id)
      assert.equal(grant, 'grant')
      if (++attempts === 1) throw new Error('lost ack')
      live.status = 'finished'
    },
  })
  app.ensure(english, roster)
  const receipt = { taskId: 'translation', version: 'v1' }
  const accept = { ...receipt, conversationId: english.id, requestId: 'accept' }
  await assert.rejects(app.command('partner.receive', { ...packet }), /项目操作/)
  await assert.rejects(app.receivePartnerResult(packet), /调度资格/)
  permitted = true
  await assert.rejects(app.command('project.direct', {
    conversationId: english.id, requestId: 'local-impersonation', agentId: 'guest', text: packet.title,
  }), /本人智能体/)
  const [first, replay] = await Promise.all([app.receivePartnerResult(packet), app.receivePartnerResult(packet)])
  assert.deepEqual(first, receipt)
  assert.deepEqual(replay, first)
  assert.equal(app.view(english.id)!.tasks.length, 1)
  assert.equal(app.view(english.id)!.tasks[0].text, packet.text)
  assert.equal(app.view(english.id)!.tasks[0].assigneeId, 'guest')
  assert.equal(attempts, 0)
  await assert.rejects(app.command('project.revise', { ...accept, requestId: 'edit', text: '直接修改' }), /重新委托/)
  await assert.rejects(app.receivePartnerResult({ ...packet, text: 'changed' }), /同一请求/)
  live.materialVersion = 'section-three-v2'
  await assert.rejects(app.command('project.accept', accept), /委托/)
  live.status = 'revoked'
  await assert.rejects(app.command('project.accept', accept), /授权/)
  assert.equal(attempts, 0)
  live = structuredClone(packet.grant)
  await app.command('project.accept', accept)
  assert.equal(attempts, 1)
  assert.equal(app.view(english.id)!.tasks[0].reason, '已验收，协作结束待核对')
  assert.equal(generated.length, 0)
  app.stop()
  const resumed = new ProjectAutomation(store, options)
  resumed.ensure(room, roster)
  resumed.ensure(english, roster)
  await Promise.all([resumed.review(english.id), resumed.review(english.id)])
  assert.equal(attempts, 2)
  await resumed.command('project.accept', accept)
  await resumed.review(english.id)
  assert.equal(attempts, 2)
  assert.equal(live.status, 'finished')
  assert.equal(resumed.view(english.id)!.tasks[0].status, 'accepted')
  await resumed.command('project.deliver', { ...accept, requestId: 'final', filename: '英文.md' })
  assert.equal(readFileSync(join(workspace, '英文.md'), 'utf8'), packet.text)
  const revised = await resumed.command('project.revise', {
    ...accept, requestId: 'owner-edit', text: 'Chapter Three',
  }) as { taskId: string, version: string }
  const next = resumed.view(english.id)!.tasks.find(t => t.id === revised.taskId)!
  assert.equal(next.status, 'submitted')
  assert.equal(next.assigneeId, owner)
  assert.equal(next.version, 'v2')
  await resumed.command('project.accept', { ...accept, ...revised, requestId: 'review-edit' })
  assert.equal(attempts, 2)
  assert.equal(generated.length, 0)
  resumed.stop()
})

test('P27 handoff preserves the guest result but requires current authorization on the new device', async t => {
  const result = partnerResult()
  let live = false
  const a = fixture(t, { partnerGrant: async () => result.grant, finishPartner: async () => {} })
  const b = fixture(t, {
    partnerGrant: async () => live ? result.grant : undefined,
    finishPartner: async () => { live = false },
  })
  a.app.ensure(english, roster)
  b.app.ensure(english, roster)
  const receipt = await a.app.receivePartnerResult(result)
  await a.app.suspendForTransfer(english.id)
  b.app.restore(english.id, JSON.parse(JSON.stringify(a.app.snapshot(english.id))))
  const accept = { ...receipt, requestId: 'accept', conversationId: english.id }
  await assert.rejects(b.app.command('project.accept', accept), /授权/)
  live = true
  await b.app.command('project.accept', accept)
  assert.equal(live, false)
  assert.equal(b.app.view(english.id)!.tasks[0].status, 'accepted')
  assert.equal(b.generated.length + a.generated.length, 0)
})

test('P09 a lost project receipt after the file commit is recovered without another write', async t => {
  let memory = 'original'
  const { app, store, workspace, cmd, step, task, options } = fixture(t, { basis: () => memory })
  await cmd('plan', 'p', single)
  await app.idle()
  await step('accept', 'ok')
  const binding = new Workspace(store, { ownerId: owner, projectId: room.id })
  const originalSet = store.set.bind(store)
  store.set = (bucket, key, value) => {
    if (bucket === 'app.automation.commands' && key === JSON.stringify([room.id, 'publish'])) {
      throw new Error('injected receipt failure')
    }
    originalSet(bucket, key, value)
  }
  try {
    await assert.rejects(step('deliver', 'publish', { filename: '交付.md' }), /receipt failure/)
  } finally { store.set = originalSet }
  assert.equal(binding.deliveries().length, 1)
  assert.equal(task().reason, '原交付待核对')
  await assert.rejects(step('reconcile', 'publish'), /交付待核对/)
  app.stop()
  memory = 'new'
  writeFileSync(join(workspace, '交付.md'), '本地修改')
  const resumed = new ProjectAutomation(store, options)
  resumed.ensure(room, roster)
  const result = await resumed.command('project.reconcile', input('recover', { taskId: 'sales', version: 'v1' }))
  assert.deepEqual(await resumed.command('project.deliver', input('publish', {
    taskId: 'sales', filename: '交付.md',
  })), result)
  assert.equal(resumed.view(room.id)!.tasks[0].status, 'delivered')
  assert.equal(binding.deliveries().length, 1)
  assert.equal(readFileSync(join(workspace, '交付.md'), 'utf8'), '本地修改')
  resumed.stop()
})

test('R13 a correction blocks delivery of old dependent work until its own reviewed revision', async t => {
  const { app, task, step, cmd, workspace } = fixture(t)
  await cmd('plan', 'plan', {
    steps: [...single.steps, { id: 'report', title: '汇总', dependsOn: ['sales'], assigneeId: 'writer' }],
  })
  await app.idle()
  await step('accept', 'accept-sales')
  await app.idle()
  await cmd('accept', 'accept-summary', { taskId: 'report' })
  const corrected = await step('revise', 'correct', { text: '销售额改为 316 万元' }) as { taskId: string }
  await assert.rejects(cmd('deliver', 'old', { taskId: 'report' }), /依据已变化/)
  assert.deepEqual(readdirSync(workspace), [])
  await assert.rejects(cmd('revise', 'too-early', { taskId: 'report', text: '新汇总' }), /前置成果/)
  await cmd('accept', 'new-sales', { taskId: corrected.taskId })
  await assert.rejects(cmd('deliver', 'still-old', { taskId: 'report' }), /依据已变化/)
  const report = await cmd('revise', 'new-summary', { taskId: 'report', text: '汇总修订为 316 万元' }) as { taskId: string }
  assert.deepEqual(task(report.taskId).dependsOn, [corrected.taskId])
  await cmd('accept', 'accept-correction', { taskId: report.taskId })
  await cmd('deliver', 'fixed', { taskId: report.taskId, filename: '汇总.md' })
  assert.equal(readFileSync(join(workspace, '汇总.md'), 'utf8'), '汇总修订为 316 万元')
})

test('long-running generation keeps its ticket only through a live authority review', async t => {
  let now = 0
  let started!: () => void
  let finish!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const model = new Promise<void>(resolve => { finish = resolve })
  const { app, task, cmd } = fixture(t, { now: () => now, generate: async () => {
    started()
    await model
    return '长报告完成'
  } })
  await cmd('plan', 'p', single)
  await running
  now = 151000
  await app.review(room.id)
  now = 301000
  finish()
  await app.idle()
  assert.equal(task().status, 'submitted')
  assert.equal(task().text, '长报告完成')
})

test('P17 return to the original workstation verifies the prior cut and keeps local delivery history', async t => {
  const a = fixture(t)
  const b = fixture(t)
  await a.cmd('plan', 'p', single)
  await a.app.idle()
  await a.step('accept', 'ok')
  mkdirSync(join(a.workspace, '正式'))
  await a.step('deliver', 'publish', { filename: '正式/报告.md' })
  const original = a.task().path
  await a.app.suspendForTransfer(room.id)
  const outgoing = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
  assert.doesNotMatch(JSON.stringify(outgoing), /正式[\\/]/)
  b.app.restore(room.id, outgoing)
  assert.equal(b.task().path, '报告.md')
  const { taskId } = await b.step('revise', 'fix', { text: '根据原记录修正数字' }) as { taskId: string }
  await b.cmd('accept', 'ok-new', { taskId })
  await b.app.suspendForTransfer(room.id)
  const incoming = JSON.parse(JSON.stringify(b.app.snapshot(room.id)))
  assert.throws(() => a.app.restore(room.id, incoming), /本机记录/)
  assert.throws(() => a.app.restore(room.id, incoming, incoming.digest), /移交后/)
  assert.equal(a.app.view(room.id)!.tasks.length, 1)
  a.app.restore(room.id, incoming, outgoing.digest)
  a.app.recover(room.id)
  assert.equal(a.task().path, original)
  assert.equal(a.task(taskId).history?.[0]?.path, original)
  assert.equal(a.task(taskId).status, 'accepted')
  await a.cmd('deliver', 'publish-new', { taskId, filename: '修订稿.md' })
  assert.equal(readFileSync(join(a.workspace, '修订稿.md'), 'utf8'), '根据原记录修正数字')
  assert.equal(readFileSync(join(a.workspace, original!), 'utf8'), a.task().text)
  assert.deepEqual(readdirSync(b.workspace), [])
  assert.throws(() => a.app.restore(room.id, incoming, outgoing.digest), /移交后/)
  assert.equal(a.task(taskId).status, 'delivered')
})

test('P08 private pause asks about public impact only and waits for the owner to relay', async t => {
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const { app, cmd, step, task, posts } = fixture(t, {
    generate: async ({ taskId, signal }) => {
      if (taskId === 'sales') {
        started()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        return 'late'
      }
      return '独立章节'
    },
  })
  await cmd('plan', 'p', {
    steps: [...single.steps,
      { id: 'aggregate', title: '合稿', assigneeId: 'translator', dependsOn: ['sales'] },
      { id: 'chapter2', title: '第二章', assigneeId: 'translator' }],
  })
  await running
  const privateInput = { agentId: 'writer', privateConversationId: 'private-id' }
  await assert.rejects(step('pausePrivate', 'wrong', { ...privateInput, agentId: 'translator' }), /负责/)
  await assert.rejects(step('pausePrivate', 'extra', { ...privateInput, text: '本周困难' }), /私聊正文/)
  await step('pausePrivate', 'pause', privateInput)
  await app.idle()
  assert.equal(task().reason, '本人工作已暂停，等待转达确认')
  assert.equal(task('aggregate').status, 'waiting')
  assert.equal(task('chapter2').status, 'submitted')
  assert.equal(posts.find(p => p.text.includes('@管理员'))?.by, 'writer')
  assert.equal(posts.find(p => p.text.includes('有 1 项工作直接依赖'))?.by, 'mgr')
  assert.doesNotMatch(JSON.stringify(posts), /private-id|本周困难|同意转达|late/)
  await step('relayPause', 'relay', privateInput)
  await step('relayPause', 'again', privateInput)
  assert.equal(posts.filter(p => p.text.includes('同意转达')).length, 1)
  assert.equal(task().status, 'paused')
  assert.notEqual(task().reason, '本人工作已暂停，等待转达确认')
})

test('uncertain plan publication blocks execution and explicit retry reuses the original message id', async t => {
  const attempts: { text: string, id?: string }[] = []
  const { cmd, app, generated, task, step } = fixture(t, {
    post: async (_, summary, _sender, id) => {
      attempts.push({ text: summary, id })
      if (attempts.length === 1) throw new Error('dropped acknowledgment')
    },
  })
  await cmd('plan', 'p', single)
  await app.idle()
  assert.equal(generated.length, 0)
  assert.equal(task().status, 'failed')
  await step('retry', 'r')
  await app.idle()
  assert.deepEqual(attempts[1], attempts[0])
  assert.equal(generated.length, 1)
  assert.equal(task().status, 'submitted')
  await cmd('plan', 'p', single)
  assert.equal(generated.length, 1)
})

test('independent tasks execute concurrently up to the configured limit', async t => {
  let occupied = 0
  let peak = 0
  const { app, cmd } = fixture(t, { concurrency: 3, generate: async () => {
    peak = Math.max(peak, ++occupied)
    await new Promise<void>(resolve => setImmediate(resolve))
    occupied--
    return 'done'
  } })
  const steps = Array.from({ length: 10 }, (_, n) => ({
    id: 't' + n, title: '门店 ' + n, assigneeId: 'writer',
  }))
  await cmd('plan', 'p', { steps })
  await app.idle()
  assert.equal(peak, 3)
  assert.equal(occupied, 0)
  assert.ok(app.view(room.id)!.tasks.every(t => t.status === 'submitted'))
})

test('P29 the administrator asks once, does not dispatch without an assignee, and never claims empty groups', async t => {
  let now = 0
  const checked: string[] = []
  const { app, cmd, posts, generated } = fixture(t, {
    now: () => now,
    authorize: async (_, kind) => { checked.push(kind); return true },
  })
  await app.review(room.id)
  await app.observe(room.id, { id: 'ordinary', authorId: owner, text: '收到，谢谢' })
  await app.observe(room.id, { id: 'other', authorId: 'not-owner', text: '请提交' })
  assert.equal(checked.length, 0)
  await app.observe(room.id, { id: 'intro', authorId: owner, text: '你好' })
  assert.deepEqual(posts.map(p => p.by), [room.managerId])
  const request = { id: 'ambiguous', authorId: owner, text: '把那份报告改成英文' }
  await app.observe(room.id, request)
  await app.observe(room.id, request)
  now = 179999
  await app.review(room.id)
  assert.equal(posts.length, 1)
  now++
  await Promise.all([app.review(room.id), app.review(room.id)])
  assert.equal(posts.length, 2)
  assert.match(posts[1].text, /对象、范围/)
  assert.equal(generated.length, 0)
  now += 600000
  await app.review(room.id)
  assert.equal(posts.length, 2)
  await cmd('direct', 'answer', { text: '仅改甲报告第三章', agentId: 'writer', replyTo: request.id })
  await app.idle()
  assert.equal(generated.length, 1)
  assert.match(generated[0].prompt, /仅改甲报告第三章/)
  assert.equal(generated[0].sourceMessageId, 'answer')
  now += 600000
  await app.review(room.id)
  assert.equal(posts.length, 3)
  assert.equal(app.view(room.id)!.tasks.length, 1)
})

test('P21 updated project memory invalidates prior acceptance and requires a fresh revision', async t => {
  let basis = 'memory-1'
  const { app, task, cmd, step, workspace } = fixture(t, { basis: () => basis })
  await cmd('plan', 'p', single)
  await app.idle()
  basis = 'memory-2'
  await assert.rejects(step('accept', 'stale'), /记忆已变化/)
  assert.match(task().reason!, /记忆已变化/)
  await step('revise', 'review', { text: '修订后正文' })
  await step('accept', 'accept')
  basis = 'memory-3'
  await assert.rejects(step('deliver', 'stale-delivery'), /记忆已变化/)
  assert.equal(readdirSync(workspace).length, 0)
  const { taskId } = await step('revise', 'new-review', { text: '修订后正文' }) as { taskId: string }
  await cmd('accept', 'accept-new', { taskId })
  await cmd('deliver', 'publish-new', { taskId })
  assert.equal(task(taskId).status, 'delivered')
})

test('a failed backup never relabels a local success or rewrites the original', async t => {
  let received: Buffer | undefined
  let corrupted = true
  let puts = 0
  const { app, task, cmd, step, workspace } = fixture(t, {
    backupPort: {
      async put(_, bytes) { received = Buffer.from(bytes); puts++; return 'blob' },
      async get() { return corrupted ? Buffer.from('坏数据') : received! },
    },
  })
  await cmd('plan', 'plan', single)
  await app.idle()
  await step('accept', 'confirm')
  await step('deliver', 'backup', { filename: 'item.txt', backup: true })
  assert.equal(task().status, 'delivered')
  assert.match(task().reason!, /重试/)
  const file = join(workspace, 'item.txt')
  assert.deepEqual(readFileSync(file), received)
  writeFileSync(file, '群主事后改动')
  corrupted = false
  await step('backup', 'retry')
  assert.equal(task().reason, '备份已核验')
  assert.equal(puts, 1)
  assert.equal(readFileSync(file, 'utf8'), '群主事后改动')
})

test('P17 / P24 a handoff retains evidence without copying workspace privileges or executing twice', async t => {
  const source = fixture(t)
  const target = fixture(t)
  await source.cmd('plan', 'plan', {
    steps: [...single.steps, { id: 'next', title: '摘要', assigneeId: 'writer', dependsOn: ['sales'] }],
  })
  await source.app.idle()
  await source.step('accept', 'ok')
  await source.app.idle()
  await source.step('deliver', 'publish', { filename: 'source.md' })
  await source.app.suspendForTransfer(room.id)
  await source.app.suspendForTransfer(room.id)
  await assert.rejects(source.cmd('plan', 'no-longer-authorized', single), /暂停调度/)
  const packet = JSON.parse(JSON.stringify(source.app.snapshot(room.id)))
  assert.doesNotMatch(JSON.stringify(packet), /maxfo-automation-|ticket|leaseUntil/)
  assert.throws(() => target.app.restore(room.id, { ...packet, owner: 'other' }))
  assert.throws(() => target.app.restore(room.id, { ...packet, documents: [] }))
  // A valid packet digest alone is insufficient. Every decision must still
  // agree with the same candidate, reviewer, scheduler and command ledger.
  for (const change of ['reviewer', 'receipt', 'event', 'text']) {
    const { digest: _, ...copy } = structuredClone(packet)
    if (change === 'reviewer') copy.project.tasks[0].accepted.reviewerId = 'other'
    if (change === 'receipt') copy.commands.find(([, c]: [string, { reply: { deliveryId?: string } }]) =>
      c.reply.deliveryId)[1].reply.taskId = 'next'
    if (change === 'event') copy.project.events.find((e: { kind: string }) => e.kind === 'delivered').ref = 'other'
    if (change === 'text') {
      const doc = copy.documents[0][1]
      doc.text = '另一份同版本候选'
      doc.digest = digest(doc.text)
    }
    assert.throws(() => target.app.restore(room.id, { ...copy, digest: hash(copy) }), /验收|交付|候选/)
    assert.equal(target.app.view(room.id)!.tasks.length, 0)
  }
  assert.equal(target.app.view(room.id)!.tasks.length, 0)
  target.app.restore(room.id, packet)
  target.app.restore(room.id, packet)
  assert.equal(target.task().status, 'delivered')
  assert.equal(target.task('next').text, source.task('next').text)
  assert.deepEqual(readdirSync(target.workspace), [])
  await target.cmd('accept', 'another', { taskId: 'next' })
  await target.cmd('deliver', 'second', { taskId: 'next', filename: 'target.md' })
  target.app.restore(room.id, packet)
  assert.equal(target.task('next').status, 'delivered')
  assert.equal(target.generated.length, 0)
  assert.deepEqual(readdirSync(target.workspace), ['target.md'])
  await assert.rejects(target.step('backup', 'not-on-this-machine'))
})

test('transfer fences a live run, waits for the worker, and transfers its pause condition', async t => {
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const source = fixture(t, { generate: async ({ signal }) => {
    entered()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return '晚到的回答'
  } })
  const target = fixture(t)
  await source.cmd('plan', 'p', single)
  await started
  assert.throws(() => source.app.snapshot(room.id), /在途/)
  await source.app.suspendForTransfer(room.id)
  assert.equal(source.task().status, 'paused')
  target.app.restore(room.id, source.app.snapshot(room.id))
  target.app.recover(room.id)
  await target.app.idle()
  assert.equal(target.task().status, 'paused')
  assert.equal(target.generated.length, 0)
  await target.step('resume', 'go')
  await target.app.idle()
  assert.equal(target.task().status, 'submitted')
  assert.equal(target.generated.length, 1)
  assert.doesNotMatch(target.task().text!, /晚到/)
})
