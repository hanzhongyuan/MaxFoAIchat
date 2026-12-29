import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { createCodexAdapter, interruptedCodexProposal } from '../src/host/local-codex.ts'
import { flowStep, TaskFlows } from '../src/host/task-flow.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { TaskFlowNode } from '../src/shared/task-flow.ts'

type Invoke = Parameters<typeof createCodexAdapter>[0]
type Context = Parameters<Invoke>[1]
const key = { conversationId: 'room', membershipId: 'member', taskId: 'task' }
const privateText = '保密原文-不能写入流程'
const diagnosis = 'PRIVATE-DIAGNOSTIC C:\\private-work\\trace.json'
const query = { model: 'codex-default', effort: 'default', query: privateText, signal: new AbortController().signal }
const input = (body: object = {}): RequestInit => ({
  method: 'POST', body: JSON.stringify({ model: query.model, messages: [{ role: 'user', content: privateText }], ...body }),
})
const event = (ctx: Context, type: string, fields: object = {}) => ctx.receive(JSON.stringify({ type, ...fields }))
const thread = (ctx: Context) => event(ctx, 'thread.started', { thread_id: 'private-thread-id' })
const begin = (ctx: Context) => event(ctx, 'turn.started')
const item = (ctx: Context, type: string, fields: object = {}) => event(ctx, 'item.completed', { item: { type, ...fields } })
const answer = (ctx: Context, text = privateText) => item(ctx, 'agent_message', { text })
const complete = (ctx: Context) => event(ctx, 'turn.completed')
const retry = (ctx: Context, count: string) => event(ctx, 'error', { message: 'Reconnecting... ' + count + ' ' + diagnosis })

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const db = new SqliteStore()
  t.after(() => db.close())
  const flows = new TaskFlows(db, 'owner', 'device', randomBytes(32))
  const run = <T>(doWork: () => Promise<T>) => flows.run(key, doWork)
  const nodes = () => flows.view(key).nodes
  const tick = (ms: number) => t.mock.timers.setTime(Date.now() + ms)
  const check = (expected: TaskFlowNode['status']) => {
    const rows = nodes()
    assert.ok(rows.length)
    assert.equal(rows.at(-1)!.status, expected)
    for (const [i, row] of rows.entries()) {
      assert.ok(row.endedAt !== undefined && row.endedAt >= row.startedAt)
      if (i) assert.equal(rows[i - 1].endedAt, row.startedAt)
    }
    assert.doesNotMatch(JSON.stringify(rows), /保密原文|PRIVATE-DIAGNOSTIC|private-thread-id|private-work|trace\.json|example\.org|maxfo-codex-/)
    return rows
  }
  return { run, nodes, check, tick, flows }
}

test('本机调用按实际会话、轮次、返回与退出计时，启动诊断、推理和临时说明不产生节点', async t => {
  const f = fixture(t)
  let live: TaskFlowNode[] = []
  const adapter = createCodexAdapter(async (args, ctx) => {
    if (args.at(-1) === 'status') { ctx.receive(diagnosis); return true }
    f.tick(30)
    thread(ctx)
    f.tick(3)
    item(ctx, 'error', { message: diagnosis })
    f.tick(7)
    begin(ctx)
    f.tick(8)
    item(ctx, 'reasoning', { text: privateText })
    item(ctx, 'agent_message', { phase: 'commentary', text: diagnosis })
    f.tick(42)
    answer(ctx)
    f.tick(5)
    complete(ctx)
    live = f.nodes()
    f.tick(6)
    return true
  })
  assert.equal(await f.run(() => adapter.available()), true)
  assert.equal((await f.run(() => adapter.complete(input({ model: '--invalid' })))).status, 400)
  assert.deepEqual(f.nodes(), [])
  const response = await f.run(() => adapter.complete(input()))
  assert.equal(response.status, 200)
  assert.equal(live.filter(row => row.status === 'running').length, 1)
  assert.equal(live.at(-1)?.kind, 'result')
  assert.equal((await response.json()).choices[0].message.content, privateText)
  const rows = f.check('succeeded')
  assert.deepEqual(rows.map(row => [row.kind, row.endedAt! - row.startedAt]), [
    ['local', 30], ['wait', 10], ['model', 55], ['result', 6],
  ])
  assert.ok(rows.every(row => row.status === 'succeeded'))
})

test('同轮重连通知合并计时，保留已核实进度和旧通知，不把重连前的答案当作最终结果', async t => {
  const f = fixture(t)
  const notifications: unknown[] = []
  let calls = 0
  const adapter = createCodexAdapter(async (_, ctx) => {
    calls++
    f.tick(5)
    thread(ctx)
    f.tick(5)
    begin(ctx)
    f.tick(30)
    answer(ctx, diagnosis)
    retry(ctx, '1/4')
    f.tick(2)
    retry(ctx, '1/4')
    f.tick(4)
    item(ctx, 'error', { message: 'Reconnecting… 2/4 ' + diagnosis })
    f.tick(3)
    item(ctx, 'error', { message: 'Falling back from WebSocket to HTTPS transport. ' + diagnosis })
    f.tick(6)
    item(ctx, 'reasoning', { text: privateText })
    f.tick(25)
    answer(ctx)
    complete(ctx)
    f.tick(7)
    return true
  })
  const response = await f.run(() => adapter.complete(input(), progress => notifications.push(progress)))
  assert.equal(calls, 1)
  assert.equal((await response.json()).choices[0].message.content, privateText)
  assert.deepEqual(notifications, [{ attempt: 1, total: 4 }, { attempt: 1, total: 4 }, { attempt: 2, total: 4 }, {}, undefined])
  const rows = f.check('succeeded')
  assert.deepEqual(rows.map(row => [row.kind, row.endedAt! - row.startedAt]), [
    ['local', 5], ['wait', 5], ['model', 30], ['retry', 15], ['model', 25], ['result', 7],
  ])
  assert.match(rows[3].note ?? '', /2\s*\/\s*4/)
})

for (const timeout of [false, true]) {
  test((timeout ? '本机调用超时' : '调用者主动取消') + '在重连时立即停止计时，迟到的回复不重开步骤', async t => {
    const f = fixture(t)
    const caller = new AbortController(), limit = new AbortController()
    t.mock.method(AbortSignal, 'timeout', () => limit.signal)
    const notifications: unknown[] = []
    let stoppedBeforeClose = false
    const adapter = createCodexAdapter(async (_, ctx) => {
      thread(ctx)
      begin(ctx)
      retry(ctx, '1/3')
      f.tick(12)
      const controller = timeout ? limit : caller
      controller.abort(new Error(diagnosis))
      stoppedBeforeClose = ctx.signal.aborted && f.nodes().every(row => row.endedAt !== undefined)
      f.tick(300)
      answer(ctx)
      complete(ctx)
      return true
    })
    const result = f.run(() => adapter.complete({ ...input(), signal: caller.signal }, p => notifications.push(p)))
    if (timeout) {
      const response = await result
      assert.equal(response.status, 502)
      assert.ok(interruptedCodexProposal(response))
    } else await assert.rejects(result, { name: 'AbortError' })
    assert.ok(stoppedBeforeClose)
    assert.deepEqual(notifications, [{ attempt: 1, total: 3 }, undefined])
    const rows = f.check(timeout ? 'interrupted' : 'cancelled')
    assert.deepEqual(rows.map(row => row.kind), ['local', 'wait', 'model', 'retry'])
    assert.equal(rows.at(-1)!.endedAt! - rows.at(-1)!.startedAt, 12)
  })
}

test('没有进程或轮次回执时不推断下一步，结构校验失败也不会记为完成', async t => {
  const f = fixture(t)
  const probes: [Invoke, string[], boolean][] = [
    [async () => 'missing', ['local'], true],
    [async (_, ctx) => { thread(ctx); return false }, ['local', 'wait'], true],
    [async (_, ctx) => { thread(ctx); begin(ctx); answer(ctx); return true }, ['local', 'wait', 'model'], true],
    [async (_, ctx) => {
      thread(ctx); begin(ctx); answer(ctx); retry(ctx, '1234/5678'); complete(ctx); return true
    }, ['local', 'wait', 'model', 'retry'], true],
    [async (_, ctx) => { thread(ctx); begin(ctx); answer(ctx); complete(ctx); return false },
      ['local', 'wait', 'model', 'result'], true],
    [async (_, ctx) => { thread(ctx); begin(ctx); answer(ctx); complete(ctx); return true },
      ['local', 'wait', 'model', 'result'], false],
  ]
  for (const [invoke, stages, interrupted] of probes) {
    const before = f.nodes().length
    const adapter = createCodexAdapter(invoke)
    const response = await f.run(() => adapter.complete(input({ tools: [{ type: 'function', function: { name: 'check' } }] })))
    assert.equal(response.status, 502)
    assert.equal(interruptedCodexProposal(response), interrupted)
    const rows = f.check('failed').slice(before)
    assert.deepEqual(rows.map(row => row.kind), stages)
    assert.equal(rows.find(row => row.kind === 'retry')?.note, undefined)
  }
})

test('原生搜索仅按已核实的回执与网址判断成败，不写入查询、来源和路径', async t => {
  const f = fixture(t)
  const source = 'https://private.example.org/path'
  const search = (text: string) => createCodexAdapter(async (_, ctx) => {
    thread(ctx)
    begin(ctx)
    retry(ctx, '1/3')
    f.tick(9)
    const data = { id: privateText, query: diagnosis }
    event(ctx, 'item.started', { item: { type: 'web_search', ...data } })
    item(ctx, 'web_search', data)
    item(ctx, 'web_search', data)
    f.tick(4)
    answer(ctx, text)
    complete(ctx)
    f.tick(2)
    return true
  }).webSearch(query)
  assert.deepEqual(await f.run(() => search(source)), { text: source, searches: 1 })
  const first = f.check('succeeded')
  assert.deepEqual(first.map(row => row.kind), ['local', 'wait', 'model', 'retry', 'model', 'result'])
  await assert.rejects(f.run(() => search(privateText)), /来源网址/)
  assert.equal(f.check('failed').at(-1)?.kind, 'result')
})

test('多次断开和恢复时合并后续区间，重复重连通知不会无限追加节点', async t => {
  const f = fixture(t)
  const adapter = createCodexAdapter(async (_, ctx) => {
    thread(ctx)
    begin(ctx)
    for (let i = 0; i < 50; i++) {
      f.tick(1)
      retry(ctx, '1/4')
      retry(ctx, '1/4')
      f.tick(1)
      item(ctx, 'reasoning', { text: diagnosis })
    }
    answer(ctx)
    complete(ctx)
    return true
  })
  assert.equal((await f.run(() => adapter.complete(input()))).status, 200)
  const rows = f.check('succeeded')
  assert.equal(rows.filter(row => row.kind === 'retry').length, 3)
  assert.match(rows.at(-2)?.note ?? '', /1\s*\/\s*4/)
  assert.ok(rows.length <= 11)
  assert.equal(rows.reduce((sum, row) => sum + row.endedAt! - row.startedAt, 0), 100)
})

test('复用事件通道时按启动任务归属计时，回调所在的其他任务不接收记录', async t => {
  const f = fixture(t)
  const ready = Promise.withResolvers<Context>()
  const done = Promise.withResolvers<boolean>()
  const adapter = createCodexAdapter(async (_, ctx) => {
    ready.resolve(ctx)
    return done.promise
  })
  const original = f.run(() => flowStep({ kind: 'model', title: '调用模型' }, () => adapter.complete(input())))
  const ctx = await ready.promise
  const other = { ...key, taskId: 'other-task' }
  f.flows.run(other, () => {
    thread(ctx)
    begin(ctx)
    retry(ctx, '1/2')
    answer(ctx)
    complete(ctx)
    done.resolve(true)
  })
  assert.equal((await original).status, 200)
  assert.deepEqual(f.flows.view(other).nodes.map(node => node.kind), [])
  const [parent, ...children] = f.nodes()
  assert.equal(parent.status, 'succeeded')
  assert.equal(parent.parentId, undefined)
  assert.ok(children.every(node => node.parentId === parent.id))
  assert.deepEqual(children.map(node => node.kind), ['local', 'wait', 'model', 'retry', 'model', 'result'])
})

test('流程记录写入失败不改变原始回复，也不重发调用', async t => {
  const f = fixture(t)
  const journal = t.mock.method(f.flows, 'begin', () => { throw new Error(diagnosis) })
  let calls = 0
  const adapter = createCodexAdapter(async (_, ctx) => {
    calls++
    thread(ctx)
    begin(ctx)
    answer(ctx)
    complete(ctx)
    return true
  })
  const result = await f.run(() => adapter.complete(input()))
  assert.equal(result.status, 200)
  assert.equal((await result.json()).choices[0].message.content, privateText)
  assert.equal(calls, 1)
  assert.ok(journal.mock.callCount() > 0)
  assert.deepEqual(f.nodes(), [])
})
