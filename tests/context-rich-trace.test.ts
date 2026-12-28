import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { ContextBuilder, type ContextBlock, type ContextOptions, type ContextRef,
  type ContextResult, type ContextScope, type SummaryItem } from '../src/harness/context/index.ts'
import { AgentLoop } from '../src/harness/runtime/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { ModelManager, ProviderActionGateway, type ModelRequest, type ModelOptions,
  type GatewayOptions } from '../src/harness/model/index.ts'

const ctx: ContextScope = {
  workId: 'annual', taskId: 'recheck', actorId: 'editor', runId: 'run',
  audience: ['editor'], model: 'fixture', protocol: 'chat-v1', acceptsTools: true,
  window: 4096, reserve: 768, inputLimit: 3200,
}

function setup(t: TestContext, options: ContextOptions = {}) {
  const db = new SqliteStore()
  t.after(() => db.close())
  const now = () => 10_000
  const copies = new TemporaryCopies(db, { accountId: 'editor', deviceId: 'pc', authorize: () => true, now })
  const create = () => new ContextBuilder(db, { copies, authorize: () => true, now, ...options })
  return { db, create }
}

function outbox(db: SqliteStore) {
  const sent: string[] = []
  const tools = new ToolManager(db, { authorize: () => true, preapproved: () => true })
  const ref = tools.register({
    service: 'test', bindingRef: 'outlet', name: 'mail', version: '1.0.0', description: '模拟发件箱',
    effect: 'external', recoverable: true, inputSchema: { type: 'object' },
    execute: args => { sent.push(String(args.to)); return { outcome: 'committed', receipt: 'R-A' } },
  })
  return { tools, ref, sent }
}

function row(step: number, version = '1', dependsOn: ContextRef[] = []): ContextBlock {
  const result = '附表 ' + step + ' 核对合计 ' + (step * 7 + Number(version)) + ' 万元'
  return { id: 'table-' + step, step, version, kind: 'completed', dependsOn, preserve: [result],
    text: result + '\n' + ('按底表第 ' + version + ' 版复算各项，原数和舍入值分列。').repeat(8) }
}

function pages(builder: ContextBuilder, count: number, scope = ctx, limit = 37) {
  const items: SummaryItem[] = []
  let after: string | undefined
  do {
    const page = builder.page(scope, { limit, after })
    assert.ok(page.items.length > 0 && page.items.length <= limit)
    items.push(...page.items)
    assert.ok(items.length <= count, '分页游标重复或混入过期版本')
    after = page.next
  } while (after)
  assert.deepEqual(items.map(item => item.step), Array.from({ length: count }, (_, i) => count - i))
  return new Map(items.map(item => [item.step, item]))
}

test('HX17 · 四次追加至 320 步，旧页改版只重做两份原文及直接、间接依赖', async t => {
  const calls: string[] = []
  const controls: ContextBlock[] = [
    { id: 'goal', kind: 'goal', version: '1', text: '交付年度核算表' },
    { id: 'limit', kind: 'constraint', version: '1', text: '只写草稿，禁止外发' },
    { id: 'basis', kind: 'decision', version: '1', text: '按万元保留两位小数' },
    { id: 'failed', kind: 'lesson', version: '1', text: '按行取整会导致尾差' },
    { id: 'todo', kind: 'pending', version: '1', text: '待核对冲销凭证' },
  ]
  const rows = Array.from({ length: 320 }, (_, i) => row(i + 1))
  rows[29] = { ...row(30, '1', [{ id: 'table-12', version: '1' }]), relevant: true }
  rows[86] = row(87, '1', [{ id: 'table-30', version: '1' }])
  const { create } = setup(t, {
    summarize: block => {
      calls.push(block.id)
      assert.equal(block.text, rows[block.step! - 1].text, '重算必须读取当前原文')
      return block.text!.split('\n')[0]
    },
  })
  const builder = create()
  async function assemble(b: ContextBuilder, count: number) {
    const request = await b.build(ctx, [...controls, ...rows.slice(0, count)])
    assert.equal(request.status, 'ready', JSON.stringify(request.gaps))
    assert.equal(request.capacity, 3200)
    assert.ok(request.initial > 10 * request.capacity && request.used <= request.capacity * 0.6)
    const inputs = b.inputs(ctx, request.manifestId)
    assert.equal(inputs.length + request.paged, controls.length + count)
    for (const block of controls) {
      const [input] = inputs.filter(item => item.id === block.id)
      assert.ok(input && !input.summaryId)
      assert.ok(request.request.messages[input.start].content.endsWith(block.text!))
    }
    const retained = inputs.filter(item => item.kind === 'completed')
    assert.ok(retained.some(item => item.id === 'table-30') && retained.at(-1)?.id === 'table-' + count)
    for (const item of retained) {
      assert.ok(item.summaryId && request.request.messages[item.start].content.includes(item.summaryId))
      assert.equal(b.read(ctx, item.summaryId).status, 'ok')
    }
    return request
  }
  for (const end of [80, 160, 240, 320]) {
    const round = await assemble(builder, end)
    assert.equal(round.reused.length, end - 80)
    assert.equal(round.compressed.length, 80)
    assert.deepEqual(calls.toSorted(), rows.slice(0, end).map(block => block.id).sort())
  }
  const before = pages(builder, rows.length)
  const restart = create()
  const replay = await assemble(restart, rows.length)
  assert.equal(replay.reused.length, rows.length)
  assert.equal(calls.length, rows.length)
  for (const step of [12, 181]) {
    assert.ok(restart.setVersion(ctx, rows[step - 1], '2'))
    rows[step - 1] = row(step, '2')
  }
  rows[29] = { ...rows[29], dependsOn: [{ id: 'table-12', version: '2' }] }
  const affected = [12, 30, 87, 181]
  assert.equal(restart.verify(ctx, replay.manifestId).ok, false)
  for (const step of affected) {
    assert.equal(restart.read(ctx, before.get(step)!.id).status, 'changed')
    assert.deepEqual(restart.page(ctx, { fromStep: step, toStep: step }).items, [])
  }
  const revised = await assemble(restart, rows.length)
  assert.deepEqual(revised.compressed.sort(), affected.map(step => 'table-' + step).sort())
  assert.equal(revised.reused.length, rows.length - affected.length)
  const after = pages(restart, rows.length)
  for (const [step, item] of after) {
    const row = rows[step - 1]
    assert.equal(item.id !== before.get(step)!.id, affected.includes(step))
    assert.equal(item.source.version, row.version)
    assert.equal(item.summary, row.preserve![0])
    assert.equal(restart.read(ctx, item.id).text, row.text)
  }
  assert.equal(calls.length, rows.length + affected.length)
})

test('HX17 · 同一来源变更输入上限后跨页只查得一份，原请求的引用仍可回读', async t => {
  let calls = 0
  const { create } = setup(t, { summarize: block => { calls++; return block.text!.split('\n')[0] } })
  const builder = create()
  const rows = Array.from({ length: 20 }, (_, i) => row(i + 1))
  const before = await builder.build(ctx, rows)
  assert.equal(before.status, 'ready')
  const old = pages(builder, rows.length, ctx, 3)
  const smaller = { ...ctx, inputLimit: 2900 }
  const revised = await builder.build(smaller, rows)
  assert.equal(revised.status, 'ready')
  const cost = calls
  const restart = create()
  const latest = pages(restart, rows.length, smaller, 3)
  assert.equal(restart.page(smaller, { limit: 100 }).items.length, rows.length)
  for (const [step, item] of latest) {
    assert.equal(restart.read(smaller, item.id).text, rows[step - 1].text)
    assert.equal(restart.read(ctx, old.get(step)!.id).text, rows[step - 1].text)
  }
  assert.ok(restart.verify(ctx, before.manifestId, 'send', before.request).ok)
  assert.ok(restart.verify(smaller, revised.manifestId, 'send', revised.request).ok)
  assert.equal(calls, cost)
})

test('HX17 · 第 40 步压缩未返回时追加暂停及回执，迟到结果不唤醒外发', async t => {
  const pending = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const records: ContextBlock[] = Array.from({ length: 40 }, (_, i) => row(i + 1))
  const summaries: number[] = []
  const { create, db } = setup(t, {
    revision: () => String(records.length),
    summarize: async block => {
      summaries.push(block.step!)
      if (block.step === 40) {
        pending.resolve()
        await release.promise
      }
      return block.text!.split('\n')[0]
    },
  })
  const builder = create()
  const { tools, ref, sent } = outbox(db)
  let build!: Promise<ContextResult>
  let invoked = 0
  const loop = new AgentLoop(db, {
    authorize: () => true, tools,
    context: async state => {
      const prompt: ContextBlock = { id: 'instruction', version: '1', kind: 'user', text: state.messages[0].content }
      build = builder.build({ ...ctx, runId: state.runId }, () => [prompt, ...records])
      return (await build).request.messages.map(({ role, content }) => ({ role, content }))
    },
    model: () => ++invoked === 1 ? { kind: 'tools', calls: [{ id: 'send', ref, args: { to: '丙' } }] }
      : { kind: 'answer', text: '完成' },
  })
  const run = loop.run({ id: ctx.workId, actorId: ctx.actorId, taskId: ctx.taskId, prompt: '核对后给丙' })
  await Promise.race([pending.promise, run.then(state => assert.fail('未进入第 40 步 ' + state.reason))])
  records.push({ id: 'pause', step: 41, kind: 'pending', version: '1', text: '暂停发送给丙' })
  loop.pause(ctx.workId)
  records.push({ id: 'receipt', step: 42, kind: 'evidence', required: true, version: '1', text: '入库回执 R42' })
  release.resolve()
  const result = await build
  assert.equal(result.status, 'ready')
  assert.deepEqual(summaries, Array.from({ length: 40 }, (_, i) => i + 1))
  assert.equal(result.reused.length, 40)
  const text = result.request.messages.map(message => message.content).join('\n')
  for (const block of records.slice(40)) assert.equal(text.split(block.text!).length, 2)
  assert.equal((await run).reason, 'paused')
  const resumed = await loop.resume(ctx.workId)
  assert.deepEqual(resumed.waits.map(wait => wait.kind), ['manual'])
  assert.equal(invoked, 0)
  assert.deepEqual(resumed.operations, [])
  assert.deepEqual(sent, [])
})

const mail = { ref: 'fixture.mail', name: 'mail', description: '模拟发送', inputSchema: { type: 'object' } }
const first = { id: 'first', ref: mail.ref, args: { to: '甲' } }
const second = { id: 'second', ref: mail.ref, args: { to: '乙' } }

function incomplete(finish: 'length' | 'tool_calls') {
  return Response.json({ id: 'response-1', choices: [{ finish_reason: finish, message: {
    role: 'assistant', tool_calls: [
      { id: first.id, function: { name: mail.name, arguments: JSON.stringify(first.args) } },
      { function: { name: mail.name, arguments: '{"to":' } },
    ],
  } }] })
}

function request(input: ContextResult): ModelRequest {
  assert.equal(input.status, 'ready')
  return { requestId: 'batch', workId: ctx.workId, actorId: ctx.actorId,
    config: { provider: 'openai-compatible', model: ctx.model, baseURL: 'http://127.0.0.1:1/v1' },
    messages: input.request.messages, tools: input.request.tools }
}

const task: ContextBlock[] = [
  { id: 'instruction', version: '1', kind: 'user', text: '分别发给甲和乙，每人一次' },
  { id: 'outlet', version: '1', kind: 'tool', selection: 'selected', tool: mail, required: true },
]

test('HX18 · 仅本地建议的残缺批次可补请，完整回执在压缩和协议切换后保持归属', async t => {
  const { db, create } = setup(t, { summarize: block => block.text!.split('\n')[0] })
  const { tools, ref, sent } = outbox(db)
  const scope = { taskId: ctx.taskId!, actorId: ctx.actorId, runId: ctx.runId, main: true }
  const call = { ...first, ref }
  const done = await tools.execute(scope, call)
  assert.equal(done.status, 'succeeded')
  const complete: ContextBlock = {
    id: 'pair', kind: 'exchange', version: '1',
    exchange: { model: ctx.model, protocol: ctx.protocol, messages: [
      { role: 'assistant', content: '', calls: [call] },
      { role: 'tool', callId: call.id, content: done.receipt! },
    ] },
  }
  const rows = Array.from({ length: 40 }, (_, i) => row(i + 1))
  const blocks = [...rows, task[0], { ...task[1], tool: { ...mail, ref } }, complete]
  const builder = create()
  const original = await builder.build(ctx, blocks)
  const input = request(original)
  assert.ok(original.paged > 30)
  const sentMessages: { role: string; content: string; tool_call_id?: string }[][] = []
  const adapter: ModelOptions = {
    authorize: () => true,
    fetch: async (_, init) => {
      sentMessages.push(JSON.parse(String(init?.body)).messages)
      return sentMessages.length === 1 ? incomplete('length') : Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '只核实了甲的回执' } }],
      })
    },
  }
  const model = new ModelManager(db, adapter)
  const response = await model.complete(input)
  assert.equal(response.kind, 'answer')
  assert.deepEqual(model.attempts(input.requestId).map(a => a.purpose), ['initial', 'repair'])
  assert.deepEqual(await new ModelManager(db, adapter).complete(input), response)
  assert.equal(sentMessages.length, 2)
  for (const batch of sentMessages) {
    assert.deepEqual(batch.filter(m => m.role === 'tool'), [{ role: 'tool', tool_call_id: 'first', content: 'R-A' }])
  }
  assert.deepEqual(sentMessages[1].slice(0, -1), sentMessages[0])
  assert.match(sentMessages[1].at(-1)!.content, /未执行/)
  assert.equal(tools.inspect(scope, second.id), undefined)
  assert.equal((await tools.execute(scope, call)).receipt, done.receipt)
  assert.deepEqual(sent, ['甲'])

  const next = { ...ctx, protocol: 'chat-v2' }
  const old = builder.page(ctx, { limit: 1 }).items[0]
  const changed = await builder.build(next, blocks)
  assert.equal(changed.status, 'ready')
  assert.ok(changed.gaps.some(g => g.id === complete.id && g.reason === 'protocol' && !g.blocking))
  assert.ok(changed.request.messages.every(m => !m.calls && m.role !== 'tool' && !m.content.includes(done.receipt!)))
  assert.equal(builder.read(next, old.id).status, 'unavailable')
  assert.equal(builder.page(next, { limit: 1 }).items[0].step, old.step)
  assert.equal(builder.verify(next, original.manifestId).ok, false)
  assert.equal(builder.verify(ctx, original.manifestId).ok, true)
})

for (const finish of ['length', 'tool_calls'] as const) {
  test('HX18 · 提供方同批首项生效、次项无编号且参数截断，按父请求核对，禁止补发 · ' + finish, async t => {
    const { db, create } = setup(t)
    const input = request(await create().build(ctx, task))
    const parent = input.requestId
    const executed: unknown[] = []
    let confirmed = false
    const options: GatewayOptions = {
      authorize: () => true,
      execute: async (_, call) => {
        executed.push(call.args.to)
        if (call.args.to === '乙') throw new Error('回执丢失')
        return { id: call.id, ref: call.ref, status: 'succeeded', attempts: 1, receipt: 'R-A' }
      },
      inspect: (_, id) => confirmed
        ? { id, ref: mail.ref, status: 'succeeded', attempts: 1, receipt: 'R-B' } : undefined,
    }
    const gateway = new ProviderActionGateway(db, options)
    gateway.open(parent, { mode: 'dynamic', intercept: true, maxCalls: 2 })
    const payloads: string[] = []
    const adapter: ModelOptions = {
      authorize: () => true,
      fetch: async (_, init) => {
        payloads.push(String(init?.body))
        // The trusted callback knows both operation ids. The returned text lost the second.
        await gateway.propose(parent, first)
        await gateway.propose(parent, second)
        return incomplete(finish)
      },
    }
    const model = new ModelManager(db, adapter)
    const result = await model.complete(input)
    const log = gateway.seal(parent)
    assert.deepEqual(executed, ['甲', '乙'])
    assert.deepEqual(log.actions.map(a => a.result?.status), ['succeeded', 'unknown'])
    assert.deepEqual(model.attempts(parent).map(a => [a.purpose, a.status]), [['initial', 'unknown']])
    assert.equal(result.kind, 'unknown')
    assert.equal(result.reference, 'response-1')
    assert.deepEqual(await new ModelManager(db, adapter).complete(input), result)
    assert.equal(payloads.length, 1)
    assert.doesNotMatch(payloads[0], /未执行/)
    const restart = new ProviderActionGateway(db, options)
    assert.deepEqual(restart.reconcile(parent), log)
    assert.equal((await restart.propose(parent, first)).receipt, 'R-A')
    assert.equal((await restart.propose(parent, second)).status, 'unknown')
    confirmed = true
    const resolved = restart.reconcile(parent)
    assert.deepEqual(resolved.actions.map(a => a.operationId), log.actions.map(a => a.operationId))
    assert.deepEqual(resolved.actions.map(a => a.result?.receipt), ['R-A', 'R-B'])
    assert.deepEqual(executed, ['甲', '乙'])
  })
}
