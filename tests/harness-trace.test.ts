import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { ModelManager, ProviderActionGateway } from '../src/harness/model/index.ts'
import { AgentLoop, LoopGuard, ProgressManager, singleWindow } from '../src/harness/runtime/index.ts'
import { GoalManager, TaskScheduler } from '../src/harness/tasks/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'

function localStore(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  return db
}

test('HX02 · 两份已完成的核算证据相反，复核额度耗尽也不能通过整体验收', t => {
  const db = localStore(t)
  const scheduler = new TaskScheduler(db, { scopeId: 'report', authorize: () => true, canRelease: () => true })
  const goals = new GoalManager(db, scheduler)
  const guard = new LoopGuard(db, () => 1)
  const window = { workId: 'annual', batchId: 'default', runId: 'review' }
  guard.register(window.workId, singleWindow({ models: 2 }))
  guard.open(window)
  const criterion = '两份核算的收入金额一致'
  goals.create({ id: 'annual', owner: 'owner', type: 'ACHIEVEMENT', requirement: '年报核算',
    criteria: [criterion], autonomy: 3 })
  const values = [{ id: 'zh', amount: 128 }, { id: 'en', amount: 182 }]
  goals.catchUp('annual', 'owner', { plan: () => values.map(({ id }) =>
    ({ id, assignee: id, requirement: '核算年收入（万元）' })) })
  const checks = values.map(({ id, amount }) => {
    const ref = 'income:' + id + ':' + amount
    const ticket = scheduler.claim(id, id, 'run-' + id)
    assert.equal(scheduler.submit(ticket, { ref, version: 'v1' }).status, 'DONE')
    assert.equal(guard.reserve(window, 'model', id).send, true)
    // The application supplies its decision and evidence. The scheduler cannot parse the amounts.
    return { id, criterion, evidence: [ref], met: amount === values[0].amount }
  })
  assert.equal(guard.reserve(window, 'model', 'extra').reason, 'model-limit')
  const pending = goals.evaluate('annual', 'owner', 'once', 1, checks)
  assert.equal(pending.status, 'checking')
  assert.deepEqual(pending.gaps, [criterion])
  assert.deepEqual(goals.evaluate('annual', 'owner', 'once', 1, []).checks, checks)
  assert.equal(goals.get('annual', 'owner').status, 'ACTIVE')
})

test('HX06 / Q-07 · 104 次模型和 126 次工具的分批上限经过磁盘重开仍有效', t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-limits-'))
  const file = join(root, 'guard.db')
  let db = new SqliteStore(file)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const clock = () => 1
  for (const kind of ['model', 'tool'] as const) {
    const limits = (n: number, minutes: number) => ({
      models: kind === 'model' ? n : 0, tools: kind === 'tool' ? n : 0, activeMs: minutes * 60_000,
    })
    const batches = Array.from({ length: kind === 'model' ? 4 : 5 }, (_, i) =>
      ({ id: String(i), limits: limits(24, 20) }))
    batches.push({ id: 'summary', limits: limits(kind === 'model' ? 8 : 6, 10) })
    const plan = { window: singleWindow().window, batches }
    const workId = 'annual-' + kind
    const field = kind === 'model' ? 'models' : 'tools'
    let guard = new LoopGuard(db, clock)
    guard.register(workId, plan)
    for (const { id, limits } of batches) {
      const ref = { workId, batchId: id, runId: id }
      assert.ok(guard.open(ref) > 0)
      for (let i = 0; i < limits[field]; i++) {
        const attempt = kind === 'tool' ? 'tool' : i < 10 ? 'model' : i < 15 ? 'embedding' : i < 20 ? 'compression' : 'model'
        assert.equal(guard.reserve(ref, attempt, id + '/' + i).send, true)
      }
      guard.close(ref)
      db.close()
      db = new SqliteStore(file)
      guard = new LoopGuard(db, clock)
      guard.register(workId, plan)
      const next = { ...ref, runId: 'reopened-' + id }
      assert.ok(guard.open(next) > 0)
      assert.equal(guard.reserve(next, kind, id + '/0').send, false)
      assert.equal(guard.reserve(next, kind, id + '/extra').reason, kind + '-limit')
      guard.close(next)
    }
    const work = guard.inspect(workId).work
    assert.equal(work.used[field], kind === 'model' ? 104 : 126)
    if (kind === 'tool') assert.equal(work.limits.activeMs, 110 * 60_000)
  }
})

// Start a request synchronously, then fail the surrounding transaction. The
// adapter must observe no call, even when its own asynchronous work rejects.
async function rollBackStart(db: SqliteStore, start: () => Promise<unknown>) {
  let pending!: Promise<unknown>
  assert.throws(() => db.transaction(() => {
    pending = start()
    throw new Error('rollback probe')
  }), /rollback probe/)
  await Promise.allSettled([pending])
}

for (const operation of ['complete', 'embed'] as const) {
  test('Q-10 · ' + operation + ' 不得在外层事务回滚前读取凭据或发出计费请求', async t => {
    const db = localStore(t)
    const credentials = t.mock.fn(() => 'mock-token')
    const send = t.mock.fn(async () => Response.json(operation === 'embed'
      ? { data: [{ index: 0, embedding: [1, 0] }] }
      : { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }))
    const model = new ModelManager(db, { authorize: () => true, authorizeEmbedding: () => true,
      credential: credentials, fetch: send })
    const request = { requestId: 'request', workId: 'report', actorId: 'writer',
      config: { provider: 'openai-compatible' as const, model: 'fixture', credentialRef: 'mock',
        baseURL: 'http://127.0.0.1:1/v1' } }
    const run = () => operation === 'embed'
      ? model.embed({ ...request, input: ['年报'] })
      : model.complete({ ...request, messages: [{ role: 'user', content: '年报' }] })
    await rollBackStart(db, run)
    assert.deepEqual(model.attempts(request.requestId), [])
    assert.equal(send.mock.callCount(), 0)
    assert.equal(credentials.mock.callCount(), 0)
    const response = await run()
    assert.equal(response.kind, operation === 'embed' ? 'vectors' : 'answer')
    assert.deepEqual(await run(), response)
    assert.equal(send.mock.callCount(), 1)
  })
}

test('HX13 · 父请求内的动作登记回滚时模拟出口未触发，同号重试只执行一次', async t => {
  const db = localStore(t)
  const sends: string[] = []
  const gateway = new ProviderActionGateway(db, {
    authorize: () => true,
    execute: async (_, call) => {
      sends.push(String(call.args.to))
      return { id: call.id, ref: call.ref, status: 'succeeded', attempts: 1, receipt: 'receipt' }
    },
  })
  gateway.open('parent', { mode: 'dynamic', intercept: true, maxCalls: 1 })
  const run = () => gateway.propose('parent', { id: 'draft', ref: 'test.mail', args: { to: '甲' } })
  await rollBackStart(db, run)
  assert.deepEqual(gateway.inspect('parent').actions, [])
  assert.deepEqual(sends, [])
  assert.equal((await run()).receipt, 'receipt')
  assert.equal((await run()).receipt, 'receipt')
  assert.deepEqual(sends, ['甲'])
})

test('HX07 · 进度可与检查点同时登记，回滚中的投递不能先行送达', async t => {
  const db = localStore(t)
  const reports = new ProgressManager(db, { audiences: () => ['reader'], visibility: () => 'status' })
  const [id] = db.transaction(() => reports.record({
    workId: 'annual', factId: 'chapter', revision: 1, kind: 'milestone', status: 'ready',
  }))
  const send = t.mock.fn(async () => 'receipt')
  const run = () => reports.deliver(id, send)
  await rollBackStart(db, run)
  assert.equal(reports.list('reader')[0].attempts, 0)
  assert.equal(send.mock.callCount(), 0)
  assert.equal(await run(), 'sent')
  assert.equal(await run(), 'sent')
  assert.equal(send.mock.callCount(), 1)
})

test('HX05 / HX07 · 两次重开后只核实原发送，重复回执按接收方投递，撤权后不重试', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-receipt-'))
  const file = join(root, 'receipt.db')
  let db = new SqliteStore(file)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const mailbox: string[] = []
  let revoked = false
  const connect = () => {
    const progress = new ProgressManager(db, {
      audiences: () => ['owner', 'observer'],
      visibility: (_, audience) => audience === 'observer' && revoked ? 'none' : 'detail',
    })
    const tools = new ToolManager(db, { authorize: () => true, preapproved: () => true })
    const ref = tools.register({
      service: 'test', bindingRef: 'sender', name: 'mail', description: '模拟邮箱',
      effect: 'external', recoverable: true, version: '1.0.0',
      inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
      execute: args => { mailbox.push(String(args.to)); return { outcome: 'unknown' } },
    })
    const loop = new AgentLoop(db, {
      progress, tools, authorize: () => true, model: ({ messages }) => messages.length === 1
        ? { kind: 'tools', calls: [{ id: 'mail', ref, args: { to: '丙' } }] }
        : { kind: 'answer', text: '已核实' },
    })
    return { loop, progress }
  }
  const request = { id: 'annual', actorId: 'writer', taskId: 'chapter', prompt: '仅交给丙' }
  let session = connect()
  const first = await session.loop.run(request)
  const attempt = first.operations[0].result!
  assert.equal(attempt.status, 'unknown')
  for (let i = 0; i < 2; i++) {
    db.close()
    db = new SqliteStore(file)
    session = connect()
    assert.equal((await session.loop.resume(request.id)).status, 'waiting')
    assert.deepEqual(mailbox, ['丙'])
  }
  const { loop, progress } = session
  const proof = { operationId: attempt.id, effectId: attempt.effectId!, ref: attempt.ref,
    digest: attempt.digest!, receipt: 'mail-1', outcome: 'committed' as const }
  loop.reconcile(request.id, proof)
  loop.reconcile(request.id, proof)
  const completed = await loop.resume(request.id)
  assert.equal(completed.status, 'candidate')
  assert.deepEqual(mailbox, ['丙'])
  const report = (audience: string) => {
    const rows = progress.list(audience).filter(row => row.resultRef === 'mail-1')
    assert.equal(rows.length, 1)
    return rows[0].id
  }
  const owner = report('owner')
  const observer = report('observer')
  const send = t.mock.fn(async () => 'received')
  assert.equal(await progress.deliver(owner, send), 'sent')
  assert.equal(await progress.deliver(observer, async () => undefined), 'checking')
  assert.equal(progress.reconcile(observer, { notSent: 'confirmed', attempt: 1 }), 'ready')
  revoked = true
  assert.equal(await progress.deliver(observer, send), 'withheld')
  assert.equal(await progress.deliver(owner, send), 'sent')
  assert.equal(send.mock.callCount(), 1)
  assert.deepEqual(loop.get(request.id), completed)
})
