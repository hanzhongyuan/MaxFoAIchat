import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { TaskReviewer, TaskScheduler, type TaskSpec } from '../src/harness/tasks/index.ts'
import { installation, validateSettings, workLog } from '../src/host/config.ts'
import { HostDuplicates } from '../src/host/duplicates.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, Input, Settings } from '../src/shared/api.ts'

const owner = 'project-owner'
const round = 'december'
const scopeId = 'sales'
const reason = '要求生成相同的差异清单'
type Call = { model: string, reasoning_effort?: string, messages: { role: string, content: string }[], tools?: unknown }
const items = (call: Call): TaskSpec[] => JSON.parse(call.messages[1].content).items
const result = (call: Call) => ({
  suspects: items(call).slice(0, 2).map(task => task.id), reason, contrary: '可能有复核要求', uncertain: '复核是否必要',
})
const completion = (content: string) => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
const tasks = (batch: string, count: number): TaskSpec[] => Array.from({ length: count }, (_, i) => ({
  id: batch + i, requirement: '核对销售额', assignee: 'writer',
}))

function configuration(endpoint: string): Settings {
  return validateSettings({
    workspace: process.cwd(), notifications: true, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: {
      provider: 'local', endpoint, model: 'writer-model', effort: 'low', roles: ['chat', 'review'],
      overrides: { review: { model: 'review-model', effort: 'high' } },
    },
  })
}

function fixture(t: TestContext) {
  const store = new SqliteStore()
  const settings = configuration('http://127.0.0.1:11434/v1')
  const calls: Call[] = []
  const policy = {
    run: true, review: true, report: true, authorize: async () => true,
    reply: async (call: Call, _signal?: AbortSignal | null) => Response.json(completion(JSON.stringify(result(call)))),
  }
  const scheduler = new TaskScheduler(store, {
    scopeId, concurrency: 1,
    authorize: a => (a.action !== 'review' || policy.review) && (a.action !== 'report' || policy.report),
  })
  const host = new HostDuplicates(store, {
    accountId: owner, settings: () => settings, canRun: scope => scope === scopeId && policy.run,
    authorize: async scope => scope === scopeId && await policy.authorize(),
    modelPort: { fetch: async (url, init) => {
      assert.equal(store.inTransaction, false)
      assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      const call: Call = JSON.parse(String(init?.body))
      calls.push(call)
      return policy.reply(call, init?.signal)
    } },
  })
  t.after(async () => { await host.close(); store.close() })
  const dispatch = (requestId: string, rows: TaskSpec[], roundId = round) =>
    scheduler.dispatch({ sourceId: owner, requestId, roundId, tasks: rows })
  const review = (roundId = round) => host.review(scheduler, roundId)
  const reviewer = new TaskReviewer(store, scheduler)
  return { store, policy, calls, settings, host, scheduler, dispatch, review, reviewer, log: () => workLog(store) }
}

function project(t: TestContext, fail = new Set<string>()) {
  const f = fixture(t)
  const room: Conversation = {
    id: scopeId, title: '月报', ownerId: owner, kind: 'project', agentIds: ['writer', 'checker', 'mgr'],
    managerId: 'mgr', memberIds: [owner], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
  }
  const roster = room.agentIds.map(id => ({
    id, name: id, role: id, ownerId: owner, ownerName: '核对人', manager: id === 'mgr', shared: false,
  }))
  const reviews: Promise<void>[] = []
  const prompts = new Map<string, string>()
  const app = new ProjectAutomation(f.store, {
    accountId: owner, workspace: process.cwd(), post: async () => {},
    generate: async work => {
      prompts.set(work.taskId, work.prompt)
      if (fail.has(work.taskId)) throw new Error('offline')
      return '候选稿'
    },
    reviewDuplicates: (scheduler, roundId) => {
      const job = f.host.review(scheduler, roundId)
      reviews.push(job)
      return job
    },
  })
  app.ensure(room, roster)
  const command = async (name: string, input: Input) => {
    const result = await app.command('project.' + name, { requestId: randomUUID(), conversationId: scopeId, ...input })
    await app.idle()
    await Promise.all(reviews)
    return result as { taskId: string }
  }
  const plan = (steps: Input[]) => command('plan', { steps })
  return { ...f, app, command, plan, prompts, room, roster }
}

test('HX04 · 群主计划按实际步骤绑定结构化分工，准确区分相交、相同和独立复核，修订保留原职责', async t => {
  const { plan, command, scheduler, calls, app, reviewer, prompts } = project(t)
  const basis = { object: '明细表', version: 'v3', period: '十二月', operation: '核对金额', output: '差异清单' }
  const split = (id: string, first: number, independentResult?: string) => ({
    id, title: '核实业务 ' + id, assigneeId: 'writer',
    comparison: {
      ...basis, range: { first, last: first + 99 },
      division: { planItem: id, independentResult },
    },
  })
  const { taskId } = await plan([{
    title: '负责人未指定步骤编号', assigneeId: 'writer', comparison: { ...basis, range: '门店A' },
  }])
  assert.equal(scheduler.get(taskId, owner).comparison?.division?.planItem, taskId)
  await plan([
    ...Array.from({ length: 6 }, (_, i) => split('a' + i, 1)),
    ...Array.from({ length: 5 }, (_, i) => split('b' + i, 100)),
    split('other', 300), split('check1', 600, '独立计算底稿甲'), split('check2', 600, '独立计算底稿乙'),
  ])
  assert.deepEqual(reviewer.groups(owner, scopeId).map(g => g.items.length).sort(), [5, 6])
  assert.match(prompts.get('a0')!, /明细表[\s\S]*v3[\s\S]*十二月[\s\S]*第 1 至 100 行[\s\S]*核对金额[\s\S]*差异清单/)
  assert.doesNotMatch(prompts.get('a0')!, /底稿|门店A|第 100 至 199 行/)
  assert.match(prompts.get('check1')!, /独立计算底稿甲/)
  assert.doesNotMatch(prompts.get('check1')!, /独立计算底稿乙/)
  assert.equal(calls.length, 0)
  await plan(Array.from({ length: 5 }, (_, i) => split('added' + i, 1)))
  assert.equal(calls.length, 1)
  assert.equal(items(calls[0]).length, 11)
  for (const row of items(calls[0])) assert.equal(row.comparison?.division?.planItem, row.id)
  await command('accept', { taskId: 'a0', version: 'v1' })
  const corrected = await command('revise', { taskId: 'a0', version: 'v1', text: '修订候选稿' })
  const next = scheduler.get(corrected.taskId, owner)
  assert.equal(next.supersedes, 'a0')
  assert.deepEqual(next.comparison, scheduler.get('a0', owner).comparison)
  assert.deepEqual(reviewer.groups(owner, scopeId).map(g => g.items.length).sort((a, b) => a - b), [5, 11])
  assert.doesNotThrow(() => app.snapshot(scopeId))
})

test('HX04 · 下游换版仅计算新任务，旧分工仍可追溯，不随重派传给下一次生成', async t => {
  const { plan, command, scheduler, calls, prompts } = project(t, new Set(['prior', 'scoped']))
  const common = { title: '核对金额', assigneeId: 'writer' }
  const source = { id: 'source', title: '核实依据', assigneeId: 'checker' }
  const comparison = { object: '旧版专属明细表', version: '旧版标记', range: '旧版范围' }
  await plan([
    source, { id: 'prior', ...common, dependsOn: ['source'] },
    { id: 'scoped', ...common, title: '核对门店', dependsOn: ['source'], comparison },
    ...Array.from({ length: 9 }, (_, i) => ({ id: 'plain' + i, ...common })),
  ])
  await command('accept', { taskId: 'source' })
  assert.match(prompts.get('scoped')!, /旧版专属明细表/)
  const corrected = await command('revise', { taskId: 'source', text: '新批准的材料' })
  await command('accept', { taskId: corrected.taskId })
  const replacement = await command('retry', { taskId: 'prior' })
  const scoped = await command('retry', { taskId: 'scoped' })
  assert.equal(scheduler.get('prior', owner).status, 'CANCELLED')
  assert.equal(scheduler.get('scoped', owner).comparison?.object, comparison.object)
  assert.match(prompts.get(scoped.taskId)!, /新批准的材料/)
  assert.doesNotMatch(prompts.get(scoped.taskId)!, /旧版/)
  assert.equal(calls.length, 0)
  await plan([{ id: 'extra', ...common }])
  assert.equal(calls.length, 1)
  const ids = items(calls[0]).map(task => task.id)
  assert.equal(ids.length, 11)
  assert.ok(ids.includes(replacement.taskId) && !ids.includes('prior'))
})

test('HX04 · 自报分工、换人和直接指派不能规避计数，拒绝伪造计划项、非法区间和越权字段', async t => {
  const { plan, command, scheduler, calls, app, room, roster } = project(t)
  const step = { id: 'item', title: '核对', assigneeId: 'writer' }
  for (const comparison of [
    { division: { planItem: 'other' } }, { range: { first: 99, last: 1 } }, { range: { first: 0, last: 1 } },
    { range: { first: 1.25, last: 2 } }, { range: { first: 1, last: 2, ticket: {} } },
    { division: { independentResult: true } }, { scopeId: 'foreign' }, { operation: ['cancel'] },
  ]) await assert.rejects(plan([{ ...step, comparison }]), /分工|成果|比较依据/)
  assert.deepEqual(scheduler.list(owner), [])
  await plan(Array.from({ length: 10 }, (_, i) => ({
    ...step, id: 'step' + i, assigneeId: i % 2 ? 'writer' : 'checker', comparison: { division: true },
    priority: 999, acceptance: false, inputVersions: [{ sourceId: 'other', ref: 'private', version: 'x' }],
    scopeId: 'other', roundId: 'other', supersedes: 'other',
  })))
  assert.equal(calls.length, 0)
  const direct = await command('direct', {
    agentId: 'writer', text: step.title, comparison: { object: 'other', version: 'v1', range: '门店B' },
  })
  assert.equal(calls.length, 1)
  assert.equal(items(calls[0]).length, 11)
  assert.ok(items(calls[0]).some(row => row.id === direct.taskId))
  for (const row of scheduler.list(owner)) {
    assert.equal(row.roundId, scopeId)
    assert.equal(row.comparison, undefined)
    assert.equal(row.acceptance, true)
    assert.equal(row.priority, undefined)
    assert.equal(row.supersedes, undefined)
    assert.equal(row.inputVersions, undefined)
  }
  app.ensure({ ...room, ownerId: 'other' }, roster)
  await assert.rejects(plan([step]), /不是该项目的调度方/)
  assert.equal(calls.length, 1)
})

test('HX04 · 第 11 项才核查，同轮已完成项计入，补投、改版、下轮和不同要求不累加', async t => {
  const { scheduler, dispatch, review, calls, reviewer, log } = fixture(t)
  const batch = tasks('first', 10)
  for (let i = 0; i < 20; i++) dispatch('batch', batch)
  const finish = (id: string) => {
    const ticket = scheduler.claim(id, 'writer', randomUUID())
    assert.equal(scheduler.submit(ticket, { ref: 'private-' + id, version: 'v1' }).status, 'DONE')
  }
  for (const task of batch) finish(task.id)
  dispatch('revision', [{ ...tasks('revised', 1)[0], supersedes: batch[0].id }])
  dispatch('different', [{ ...tasks('other', 1)[0], requirement: '核对 销售额' }])
  dispatch('next', tasks('next', 2), 'january')
  await review()
  await review('january')
  assert.equal(calls.length, 0)
  dispatch('eleventh', [{ ...tasks('last', 1)[0], requirement: '\r\n核对销售额  \n' }])
  const before = scheduler.list(owner)
  await Promise.all([review(), review()])
  assert.deepEqual(scheduler.list(owner), before)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, 'review-model')
  assert.equal(calls[0].reasoning_effort, 'high')
  assert.equal(calls[0].tools, undefined)
  assert.deepEqual(calls[0].messages.map(m => m.role), ['system', 'user'])
  assert.equal(items(calls[0]).length, 11)
  assert.ok(!items(calls[0]).some(t => t.id === 'first0'))
  assert.doesNotMatch(JSON.stringify(calls[0]), /private-|project-owner|next0|writer-model/)
  assert.equal(reviewer.reports(owner, round)[0].count, 11)
  assert.equal(log().length, 1)
  assert.match(log()[0].status, /11 项.*相同的差异清单.*复核要求.*复核是否必要.*按原计划执行/)
  finish('last0')
  await review()
  assert.equal(calls.length, 1)
})

test('HX04 · 明确分段和独立复核排除，部分重叠的范围分别计数，完全相同才累计', async t => {
  const { dispatch, review, reviewer, calls } = fixture(t)
  function split(id: string, first: number, independentResult?: string): TaskSpec {
    return {
      id, assignee: 'writer', requirement: '按计划核对 ' + id,
      comparison: {
        object: 'sheet', version: 'v2', operation: 'sum', output: 'delta', range: { first, last: first + 99 },
        division: { planItem: id, independentResult },
      },
    }
  }
  dispatch('plan', [
    ...Array.from({ length: 12 }, (_, i) => split('separate' + i, 300 + i * 100)),
    ...Array.from({ length: 12 }, (_, i) => split('independent' + i, 2000, 'result' + i)),
    ...Array.from({ length: 6 }, (_, i) => split('a' + i, 1)),
    ...Array.from({ length: 5 }, (_, i) => split('b' + i, 100)),
  ])
  assert.deepEqual(reviewer.groups(owner, round).map(group => group.items.length).sort(), [5, 6])
  await review()
  assert.equal(calls.length, 0)
  dispatch('same', Array.from({ length: 5 }, (_, i) => split('c' + i, 1)))
  await review()
  assert.equal(calls.length, 1)
  assert.equal(items(calls[0]).length, 11)
  for (const task of items(calls[0])) assert.deepEqual(task.comparison?.range, { first: 1, last: 100 })
})

test('HX04 · 核查期间可正常完成，后到的任务合并到下一次核查，过期结果不报告', { timeout: 10000 }, async t => {
  const { policy, dispatch, review, scheduler, calls, reviewer, log } = fixture(t)
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  policy.reply = async call => {
    entered.resolve()
    await release.promise
    return Response.json(completion(JSON.stringify(result(call))))
  }
  dispatch('first', tasks('first', 11))
  const first = review()
  try {
    await entered.promise
    const ticket = scheduler.claim('first0', 'writer', 'live')
    assert.equal(scheduler.submit(ticket, { ref: 'done', version: 'v1' }).status, 'DONE')
    dispatch('added', tasks('added', 1))
    assert.equal(review(), first)
    dispatch('final', tasks('final', 1))
    assert.equal(review(), first)
    assert.equal(calls.length, 1)
  } finally { release.resolve() }
  await first
  assert.deepEqual(calls.map(c => items(c).length), [11, 13])
  assert.deepEqual(reviewer.reports(owner, round).map(r => r.count), [13])
  assert.equal(log().length, 1)
  assert.match(log()[0].status, /13 项/)
})

test('HX04 · 调度端暂停时终止本项目核查，迟到的有效回复不能发布，交接快照解除等待', { timeout: 10000 }, async t => {
  const { policy, host, dispatch, review, scheduler, reviewer, calls, log } = fixture(t)
  const entered = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  policy.reply = async (call, signal) => {
    assert.ok(signal)
    entered.resolve(signal)
    signal.addEventListener('abort', () => release.resolve(), { once: true })
    await release.promise
    return Response.json(completion(JSON.stringify(result(call))))
  }
  dispatch('first', tasks('first', 11))
  const pending = review()
  const signal = await entered.promise
  try {
    assert.throws(() => scheduler.exportScope(owner), /pending review/)
    await host.suspend('another-project')
    assert.equal(signal.aborted, false)
    dispatch('second', tasks('second', 1))
    assert.equal(review(), pending)
    const stopped = host.suspend(scopeId)
    assert.equal(signal.aborted, true)
    await stopped
    await pending
    assert.equal(calls.length, 1)
    assert.deepEqual(reviewer.reports(owner, round), [])
    assert.deepEqual(log(), [])
    assert.doesNotThrow(() => scheduler.exportScope(owner))
  } finally { release.resolve() }
})

test('HX04 · 未启用、演示模式、非本机端点和撤权都不能借用其他岗位，授权等待期间重查范围', async t => {
  const { policy, dispatch, review, calls, scheduler, settings, log } = fixture(t)
  dispatch('batch', tasks('item', 11))
  const model = structuredClone(settings.model)
  for (const patch of [
    { roles: ['chat', 'planning'] as const }, { provider: 'demo' as const },
    { endpoint: 'https://example.invalid/v1' }, { endpoint: 'http://bad@localhost:1234/' },
  ]) {
    settings.model = { ...model, ...patch, roles: [...('roles' in patch ? patch.roles! : model.roles)] }
    await review()
  }
  settings.model = model
  policy.run = false
  await review()
  policy.run = true
  policy.review = false
  await review()
  policy.review = true
  policy.authorize = async () => false
  await review()
  policy.authorize = async () => {
    scheduler.dispatch({
      sourceId: owner, requestId: 'amend', roundId: round, expectedPlanVersion: 1, tasks: [],
      amendments: [{ taskId: 'item0', revision: 1, basis: '门店变更', replace: { requirement: '核对另一家门店' } }],
    })
    return true
  }
  await review()
  assert.equal(calls.length, 0)
  assert.deepEqual(log(), [])
})

for (const change of ['binding', 'report', 'authority']) {
  test('HX04 · 发送后复核模型、报告权限及设备资格 / ' + change, async t => {
    const { policy, dispatch, review, calls, reviewer, settings, log } = fixture(t)
    dispatch('batch', tasks('item', 11))
    policy.reply = async call => {
      if (change === 'binding') settings.model.overrides!.review.model = 'changed'
      if (change === 'report') policy.report = false
      if (change === 'authority') policy.authorize = async () => false
      return Response.json(completion(JSON.stringify(result(call))))
    }
    await review()
    assert.equal(calls.length, 1)
    assert.deepEqual(reviewer.reports(owner, round), [])
    assert.deepEqual(log(), [])
  })
}

test('HX04 · 服务报错、跨组编号和调度指令只记录一次安全提示，未改变授权及调度', async t => {
  const { policy, dispatch, review, calls, reviewer, settings, scheduler, log } = fixture(t)
  dispatch('batch', tasks('item', 11))
  const before = scheduler.list(owner)
  for (const [i, reply] of [
    Response.json({ error: 'secret-service-error' }, { status: 400 }),
    Response.json(completion(JSON.stringify({ reason: 'bad-ref', suspects: ['foreign'] }))),
    Response.json(completion(JSON.stringify({ reason: 'bad-command', suspects: ['item0'], cancel: true }))),
  ].entries()) {
    settings.model.overrides!.review.model = 'audit-' + i
    policy.reply = async () => reply
    await review()
    await review()
  }
  assert.deepEqual(calls.map(c => c.model), ['audit-0', 'audit-1', 'audit-2'])
  assert.deepEqual(reviewer.reports(owner, round), [])
  assert.deepEqual(scheduler.list(owner), before)
  assert.equal(log().length, 3)
  assert.doesNotMatch(JSON.stringify(log()), /secret-service-error|bad-ref|bad-command|foreign|cancel/)
})

function reviewDirectory() {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  return mkdtempDisposableSync(join(root, 'maxfo-review-'))
}

test('工作台 · 真实派工经本机 HTTP 模拟服务核查，等待报告时所有候选照常提交，疑点不发群', { timeout: 30000 }, async t => {
  const calls: Call[] = []
  const releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const reviewSignals: AbortSignal[] = []
  const server = createServer(async (req, res) => {
    const body: Buffer[] = []
    for await (const chunk of req) body.push(chunk)
    const call: Call = JSON.parse(Buffer.concat(body).toString())
    calls.push(call)
    const review = call.model === 'review-model'
    if (review) await releases[calls.filter(c => c.model === 'review-model').length - 1]?.promise
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(completion(review ? JSON.stringify(result(call)) : '核对候选稿')))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    releases.forEach(release => release.resolve())
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = 'http://127.0.0.1:' + address.port + '/v1'
  const dir = reviewDirectory()
  const install = installation(realpathSync.native(dir.path), 'embedded')
  install.modelPort = { fetch: async (url, init) => {
    assert.equal(String(url), endpoint + '/chat/completions')
    if (JSON.parse(String(init?.body)).model === 'review-model') reviewSignals.push(init!.signal!)
    return fetch(url, init)
  } }
  const db = new SqliteStore()
  const session = new Session(install, createCloud(db))
  t.after(async () => { releases.forEach(release => release.resolve()); await session.close(); db.close(); dir.remove() })
  const { data: registered } = await session.call('register', { username: 'reviewtest', password: randomUUID() })
  assert.equal(registered.settings!.model.roles.includes('review'), false)
  await session.call('settings.save', { settings: { ...registered.settings, model: configuration(endpoint).model } })
  const { data: agent } = await session.call('agent.create', { name: '核对员', role: '核对金额', requestId: randomUUID() })
  const assigneeId = agent.agents[0].id
  const { data: project } = await session.call('create', {
    kind: 'project', title: '本月销售额', agentIds: [assigneeId], requestId: randomUUID(),
  })
  const conversationId = project.activeId!
  const plan = (requestId: string, size: number) => session.call('project.plan', {
    requestId, conversationId,
    steps: Array.from({ length: size }, (_, i) => ({ id: requestId + i, title: '核对本月销售额', assigneeId })),
  })
  async function until(ok: (state: AppState) => boolean) {
    const deadline = Date.now() + 12000
    let diagnostic
    do {
      const { data } = await session.call('state', {})
      if (ok(data)) return data
      diagnostic = { notice: data.notice, control: data.projects[0].control,
        tasks: data.projects[0].tasks.map(task => [task.status, task.reason]), models: calls.map(c => c.model) }
      await delay(30)
    } while (Date.now() < deadline)
    assert.fail('未观察到预期的任务状态或审查记录。' + JSON.stringify(diagnostic))
  }
  await plan('first', 10)
  await plan('first', 10)
  const submitted = (state: AppState) => state.projects[0].tasks.filter(task => task.status === 'submitted').length
  await until(state => submitted(state) === 10)
  assert.equal(calls.filter(c => c.model === 'review-model').length, 0)
  await plan('extra', 1)
  const inFlight = await until(state => submitted(state) === 11 && calls.some(c => c.model === 'review-model'))
  assert.equal(inFlight.records.filter(row => row.action === '任务审查').length, 0)
  releases[0].resolve()
  const done = await until(state => state.records.some(row => row.action === '任务审查'))
  assert.equal(submitted(done), 11)
  assert.equal(calls.filter(c => c.model === 'writer-model').length, 11)
  const reviews = calls.filter(c => c.model === 'review-model')
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].tools, undefined)
  assert.equal(reviews[0].reasoning_effort, 'high')
  assert.equal(items(reviews[0]).length, 11)
  assert.ok(done.records.some(row => row.project === conversationId && row.status.includes(reason)))
  assert.ok(!done.messages.some(message => message.text.includes(reason)))
  await plan('twelfth', 1)
  await until(state => submitted(state) === 12 && calls.filter(c => c.model === 'review-model').length === 2)
  const paused = await session.call('control.pause', { conversationId, requestId: randomUUID() })
  assert.equal(paused.data.projects[0].control?.canRun, false)
  assert.equal(reviewSignals[1].aborted, true)
  releases[1].resolve()
  const after = (await session.call('state', {})).data
  assert.deepEqual(after.records.filter(row => row.action === '任务审查'), done.records.filter(row => row.action === '任务审查'))
  assert.ok(!after.messages.some(message => message.text.includes(reason)))
})

test('手动检查 · 同轮累计、回执重放、在途合并和已有报告均不重复请求', { timeout: 15000 }, async t => {
  const { app, plan, command, scheduler, calls, settings, policy, log } = project(t)
  const check = (requestId: string) => app.command('project.reviewDuplicates',
    { conversationId: scopeId, requestId, confirmed: true })
  const step = (id: string) => ({ id, title: '盘点蓝笔数量', assigneeId: 'writer' })
  await plan(Array.from({ length: 10 }, (_, i) => step('stock-' + i)))
  await command('accept', { taskId: 'stock-0', version: 'v1' })
  assert.deepEqual(await check('ten'), { status: 'none' })
  settings.model.roles = ['chat']
  await plan([step('stock-10')])
  assert.equal(calls.length, 0)
  settings.model.roles.push('review')
  const before = scheduler.list(owner)
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  policy.reply = async request => {
    started.resolve()
    await release.promise
    return Response.json(completion(JSON.stringify(result(request))))
  }
  try {
    assert.deepEqual(await check('ten'), { status: 'none' })
    assert.deepEqual(await check('eleven'), { status: 'requested' })
    await started.promise
    assert.deepEqual(await check('eleven'), { status: 'requested' })
    assert.deepEqual(await check('pending'), { status: 'checking' })
    await assert.rejects(command('plan', { requestId: 'eleven', steps: [step('wrong')] }), /同一请求编号/)
    assert.equal(calls.length, 1)
    assert.equal(log().length, 0)
  } finally { release.resolve() }
  assert.deepEqual(await command('reviewDuplicates', { requestId: 'eleven', confirmed: true }), { status: 'requested' })
  assert.deepEqual(await check('fresh'), { status: 'reported' })
  assert.equal(calls.length, 1)
  assert.equal(items(calls[0]).length, 11)
  assert.ok(items(calls[0]).some(item => item.id === 'stock-0'))
  assert.equal(log().length, 1)
  assert.deepEqual(scheduler.list(owner), before)
})

test('手动检查 · 仅已确认的当前群可调用本机审查岗位，暂停后拒收迟到答复', { timeout: 30000 }, async t => {
  const dir = reviewDirectory()
  const install = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const released = Promise.withResolvers<void>(), started = Promise.withResolvers<AbortSignal>()
  const calls: Call[] = []
  install.modelPort = { fetch: async (_url, init) => {
    const call: Call = JSON.parse(String(init?.body))
    calls.push(call)
    if (call.model !== 'review-model') return Response.json(completion('不应传入核查的候选稿'))
    started.resolve(init!.signal!)
    init!.signal!.addEventListener('abort', () => released.resolve(), { once: true })
    await released.promise
    return Response.json(completion(JSON.stringify(result(call))))
  } }
  const session = new Session(install, createCloud(db))
  t.after(async () => { released.resolve(); await session.close(); db.close(); dir.remove() })
  const { data } = await session.call('register', { username: 'manualreview', password: randomUUID() })
  const model = configuration('http://127.0.0.1:11434/v1').model
  const configure = (on: boolean) => session.call('settings.save', { settings: { ...data.settings, model: on
    ? model : { ...model, roles: ['chat'], overrides: {} } } })
  await configure(false)
  const agent = await session.call('agent.create', { name: '小禾', role: '盘点', requestId: randomUUID() })
  const assigneeId = agent.data.agents[0].id
  async function create(title: string) {
    const room = await session.call('create', { kind: 'project', title, agentIds: [assigneeId], requestId: randomUUID() })
    const conversationId = room.data.activeId!
    await session.call('project.plan', { conversationId, requestId: randomUUID(), steps: [
      { id: 'source', assigneeId, title: '提供盘点依据' },
      ...Array.from({ length: 11 }, (_, i) => ({ id: title + i, assigneeId, title, dependsOn: ['source'] })),
    ] })
    return conversationId
  }
  const neighbor = await create('核对纸张')
  const conversationId = await create('核对蓝笔')
  const check = (values: Input = {}) => session.call('project.reviewDuplicates',
    { conversationId, requestId: randomUUID(), confirmed: true, ...values })
  await assert.rejects(check(), /启用任务审查/)
  await configure(true)
  await assert.rejects(check({ conversationId: neighbor }), /请打开/)
  for (const values of [{ confirmed: false }, { confirmed: 'true' }, { requestId: '' }, { roundId: neighbor },
    { model: 'other' }, { threshold: 0 }, { taskId: 'source' }]) await assert.rejects(check(values))
  assert.equal(calls.filter(c => c.model === 'review-model').length, 0)
  assert.deepEqual((await check()).result, { status: 'requested' })
  const signal = await started.promise
  const reviews = calls.filter(c => c.model === 'review-model')
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].tools, undefined)
  assert.equal(items(reviews[0]).length, 11)
  assert.doesNotMatch(JSON.stringify(reviews[0]), /纸张|候选稿|小禾|assignee|source/)
  const paused = await session.call('control.pause', { conversationId, requestId: randomUUID() })
  assert.equal(signal.aborted, true)
  assert.equal(paused.data.records.filter(row => row.action === '任务审查').length, 0)
  await assert.rejects(check(), /调度资格/)
  assert.equal(calls.filter(c => c.model === 'review-model').length, 1)
})
