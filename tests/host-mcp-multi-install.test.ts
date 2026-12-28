import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { ApprovalWait } from '../src/harness/runtime/approval-wait.ts'
import { LoopGuard, singleWindow } from '../src/harness/runtime/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { GenerationJobs, generationId } from '../src/host/jobs.ts'
import { providers } from '../src/host/mcp-market/providers.ts'
import { McpRequests } from '../src/host/mcp-market/requests.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { WorkEngine } from '../src/kernel/work/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import { mcpWaitMs, type McpMarketView, type McpRequest } from '../src/shared/mcp-market.ts'

type Scenario = 'serial' | 'parallel' | 'unrecommended' | 'timeout' | 'automatic' | 'manager'
type Packet = {
  messages: { role: string, content: string, tool_call_id?: string }[]
  tools?: { function: { name: string } }[]
}
const clock = 'world-clock', units = 'unit-converter'
const question = '核对两项数据。2026 年 1 月 1 日 18:00 UTC 是上海几点？3 英寸是多少厘米？'
const expected = '上海时间 2026-01-02T02:00:00，长度 7.62 厘米。'
const timeArgs = { timezone: 'Asia/Shanghai', at: '2026-01-01T18:00:00Z' }
const unitArgs = { value: 3, from: 'in', to: 'cm' }
const names = (p: Packet) => p.tools?.map(t => t.function.name) ?? []
const proposal = (id: string, name: string, args: object) =>
  ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const calls = (...tool_calls: ReturnType<typeof proposal>[]) =>
  Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls } }] })
const reply = (content: string) =>
  Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] })
function receipt(packet: Packet, id: string) {
  const message = packet.messages.find(m => m.role === 'tool' && m.tool_call_id === id)
  return message && JSON.parse(message.content)
}

// The model sees only the current packet. Both tool references and the final
// answer must come from earlier receipts retained by the running task.
function worker(packet: Packet, scenario: Scenario) {
  const findClock = proposal('find-clock', 'find_tool', { query: '时区' })
  const findUnits = proposal('find-units', 'find_tool', { query: '单位换算' })
  const parallel = scenario === 'parallel'
  if (!receipt(packet, 'find-clock')) {
    return parallel ? calls(findClock, findUnits, proposal('same-clock', 'find_tool', { query: '时区换算' }))
      : calls(findClock)
  }
  const summary = (id: string, name: string) => {
    const output = receipt(packet, id)?.output
    return Array.isArray(output) && output.find(item => item.name === name)
  }
  const time = summary('find-clock', 'world_time')
  const length = summary('find-units', 'convert_unit')
  const loadClock = proposal('load-clock', 'find_tool', { ref: time?.ref })
  const loadUnits = proposal('load-units', 'find_tool', { ref: length?.ref })
  const readClock = proposal('time', 'world_time', timeArgs)
  const readUnits = proposal('length', 'convert_unit', unitArgs)
  if (time && !receipt(packet, 'load-clock')) return parallel ? calls(loadClock, loadUnits) : calls(loadClock)
  if (time && !receipt(packet, 'time')) return parallel ? calls(readClock, readUnits) : calls(readClock)
  if (!receipt(packet, 'find-units')) return calls(findUnits)
  if (length && !receipt(packet, 'load-units')) return calls(loadUnits)
  if (length && !receipt(packet, 'length')) return calls(readUnits)
  const localTime = receipt(packet, 'time')?.output?.structuredContent?.localTime
  const cm = receipt(packet, 'length')?.output?.structuredContent?.result
  const text = (localTime ? '上海时间 ' + localTime : '时区未核实') + '，长度 ' + cm + ' 厘米。'
  return reply(scenario === 'manager' ? text : '[[RESULT]]\n' + text)
}

async function fixture(t: TestContext, scenario: Scenario, waitMs = mcpWaitMs) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'mcp-pair-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止外网访问') })
  const requests = t.mock.method(McpRequests.prototype, 'request')
  const executions = t.mock.method(ToolManager.prototype, 'execute')
  const turns: Packet[] = [], comparisons: string[] = []
  config.modelPort = { fetch: async (url, init) => {
    assert.equal(String(url), 'https://chat.invalid/v1/chat/completions')
    const packet: Packet = JSON.parse(String(init?.body))
    const instruction = packet.messages[0].content
    if (instruction.includes('本轮只比较工具')) {
      const { offers }: { offers: { id: string }[] } = JSON.parse(packet.messages.at(-1)!.content)
      const selected = offers.find(item => item.id === clock || item.id === units)?.id
      assert.ok(selected)
      comparisons.push(selected)
      const recommended = scenario === 'unrecommended' && selected === clock ? null : selected
      return reply(JSON.stringify({ recommended, reason: recommended ? '可用本机工具完成换算。' : '缺少可核对的能力说明。' }))
    }
    if (instruction.includes('本轮只核验工具适用性')) {
      const { tools }: { tools: { id: number, name: string }[] } = JSON.parse(packet.messages.at(-1)!.content)
      const allowed = tools.filter(item => ['world_time', 'convert_unit'].includes(item.name)).map(item => item.id)
      return reply(JSON.stringify({ allowed, reason: '核对输入字段和输出格式。' }))
    }
    turns.push(packet)
    return worker(packet, scenario)
  } }
  const session = new Session(config, createCloud(db))
  t.after(async () => {
    try { await session.close() } finally { db.close(); dir.remove() }
    assert.equal(outbound.mock.callCount(), 0)
  })
  const call = (action: string, input: Input = {}) => session.call(action, input)
  await call('register', { username: '双工具联测', password: randomUUID() })
  await call('model.configure', { model: { provider: 'api', endpoint: 'https://chat.invalid/v1',
    model: 'daily', effort: 'low', roles: ['chat'] }, apiKey: randomUUID() })
  await call('mcp.market.settings', { automatic: scenario !== 'timeout', onlineSearch: false, weatherAccess: false })
  if (waitMs !== mcpWaitMs) await call('settings.customize', { expected: {}, customization: { mcpWaitMinutes: waitMs / 60_000 } })
  const actor = await call('agent.create', { name: '小程', role: '通用助手', requestId: randomUUID() })
  const { data } = await call('create', { kind: 'project', title: '两项核对', agentIds: [actor.data.agents[0].id],
    requestId: randomUUID() })
  const room = data.conversations.find(r => r.id === data.activeId)!
  const conversationId = room.id
  const manager = scenario === 'manager'
  const agentId = manager ? room.managerId! : actor.data.agents[0].id
  if (manager) await call('agent.capabilities.save', { agentId, revision: '', capabilities: { useTools: true } })
  await call('mcp.market.scope', { conversationId, allow: scenario === 'unrecommended' })
  const input = { conversationId, ...(!manager && { agentId }), requestId: randomUUID(), text: question,
    background: true, viewKey: room.viewKey, revision: room.revision }
  const send = () => call('send', input)
  const list = async () => (await call('mcp.market.list')).result as McpMarketView
  const approve = async (id: string) => (await call('mcp.market.respond', { id, accept: true })).result as McpRequest
  const until = async (ready: (state: AppState) => boolean) => {
    const deadline = performance.now() + 12_000
    let state: AppState
    do {
      state = (await call('state')).data
      if (ready(state)) return state
      if (['paused', 'cancelled', 'failed', 'awaitingReply'].includes(state.projects[0]?.tasks[0]?.status)) break
      await delay(20)
    } while (performance.now() < deadline)
    assert.fail(JSON.stringify({ tasks: state.projects[0]?.tasks, requests: state.mcpRequests?.map(r => [r.query, r.status]),
      steps: turns.map(p => [names(p), p.messages.at(-1)?.tool_call_id]), notice: state.notice }))
  }
  const pending = (count: number) => until(s => s.mcpRequests?.filter(row => row.status === 'pending').length === count)
  // Let the host refresh its project lease while the installation prompt is
  // open. A single ten-minute jump simulates a suspended device instead.
  const waitForDeadline = async () => {
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      t.mock.timers.tick(Math.min(30_000, deadline - Date.now()))
      await call('state')
    }
  }
  const finish = async (text: string) => {
    const state = await until(s => (manager || s.projects[0]?.tasks[0]?.status === 'submitted') &&
      s.messages.some(m => m.text === text && m.agentId === agentId))
    const [task] = state.projects[0].tasks
    assert.equal(state.projects[0].tasks.length, manager ? 0 : 1)
    if (manager) assert.equal(state.messages.find(m => m.manager && m.text === text)?.replyTo,
      state.messages.find(m => m.text === question)?.id)
    else assert.equal(task.text, text)
    assert.equal(state.messages.filter(m => m.text === question).length, 1)
    assert.equal(state.messages.filter(m => m.text === text && m.agentId === agentId).length, 1)
    assert.ok(!state.todos.some(todo => todo.id.startsWith('mcp:')))
    const view = await list()
    assert.equal(view.requests.length, 2)
    assert.notEqual(view.requests[0].id, view.requests[1].id)
    assert.ok(view.requests.every(r => r.actorId === agentId && r.taskId === task?.id && r.conversationId === conversationId))
    const runs = requests.mock.calls.map(c => c.arguments[0].runId)
    assert.ok(runs.length >= 2 && runs[0] && runs.every(run => run === runs[0]))
    const operations = executions.mock.calls.map(c => c.arguments[0]).filter(ctx => ctx.actorId === agentId)
    assert.ok(operations.length >= 4 && operations[0].runId && operations.every(ctx => ctx.runId === operations[0].runId))
    assert.deepEqual(comparisons.slice().sort(), [units, clock])
    return view
  }
  await send()
  return { send, approve, pending, list, finish, turns, waitForDeadline }
}

test('同一项目任务连续申请、加载和调用两种工具，重放原消息不丢失第一份结果', async t => {
  const f = await fixture(t, 'serial')
  const first = (await f.pending(1)).mcpRequests![0]
  assert.equal(first.recommended, clock)
  await f.send()
  assert.equal((await f.approve(first.id)).selected, clock)
  const next = (await f.pending(1)).mcpRequests!
  const second = next.find(row => row.status === 'pending')!
  assert.equal(second.recommended, units)
  assert.equal(next.find(row => row.id === first.id)?.status, 'installed')
  const before = receipt(f.turns.at(-1)!, 'time')
  assert.equal(before.output.structuredContent.localTime, '2026-01-02T02:00:00')
  assert.equal(before.output.structuredContent.evidence.provider, clock)
  await f.send()
  await assert.rejects(f.approve(first.id))
  assert.equal((await f.approve(second.id)).selected, units)
  const view = await f.finish(expected)
  assert.deepEqual(view.installed.map(i => i.offer.id).sort(), [units, clock])
  assert.ok(view.requests.every(r => r.status === 'installed' && r.decision === 'manual'))
  const last = f.turns.at(-1)!
  assert.deepEqual(receipt(last, 'time'), before)
  assert.equal(receipt(last, 'length').output.structuredContent.evidence.provider, units)
  assert.equal(receipt(last, 'length').output.structuredContent.result, 7.62)
  assert.deepEqual(last.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id),
    ['find-clock', 'load-clock', 'time', 'find-units', 'load-units', 'length'])
})

test('同轮并发查找时合并同类申请，两款服务可逆序批准，工具回执仍对应各自请求', async t => {
  const f = await fixture(t, 'parallel')
  const state = await f.pending(2)
  const waiting = state.mcpRequests!
  assert.equal(waiting.length, 2)
  const time = waiting.find(r => r.recommended === clock)!
  const length = waiting.find(r => r.recommended === units)!
  assert.deepEqual(state.todos.filter(todo => todo.id.startsWith('mcp:')).map(todo => todo.id).sort(),
    ['mcp:' + time.id, 'mcp:' + length.id].sort())
  assert.equal(f.turns.length, 1)
  assert.equal((await f.approve(length.id)).selected, units)
  const halfway = await f.list()
  assert.deepEqual(halfway.installed.map(i => i.offer.id), [units])
  assert.equal(halfway.requests.find(r => r.id === time.id)?.status, 'pending')
  assert.equal(f.turns.length, 1)
  assert.equal((await f.approve(time.id)).selected, clock)
  const done = await f.finish(expected)
  assert.ok(done.requests.every(r => r.status === 'installed' && r.selected === r.recommended))
  assert.deepEqual(done.installed.map(i => i.offer.id).sort(), [units, clock])
  const last = f.turns.at(-1)!
  assert.deepEqual(receipt(last, 'find-clock'), receipt(last, 'same-clock'))
  assert.equal(receipt(last, 'time').output.structuredContent.evidence.provider, clock)
  assert.equal(receipt(last, 'length').output.structuredContent.evidence.provider, units)
  assert.deepEqual(last.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id),
    ['find-clock', 'find-units', 'same-clock', 'load-clock', 'load-units', 'time', 'length'])
})

test('项目允许直接安装，首项没有推荐时保留未安装回执，后续工具仍能安装并交回数据', async t => {
  const f = await fixture(t, 'unrecommended')
  const done = await f.finish('时区未核实，长度 7.62 厘米。')
  assert.deepEqual(done.installed.map(i => i.offer.id), [units])
  const first = done.requests.find(r => r.offers.some(offer => offer.id === clock))!
  assert.equal(first.status, 'unavailable')
  assert.equal(first.recommended, undefined)
  assert.equal(first.selected, undefined)
  assert.equal(first.deadline, undefined)
  const second = done.requests.find(r => r.selected === units)!
  assert.equal(second.status, 'installed')
  assert.equal(second.decision, 'scope')
  const last = f.turns.at(-1)!
  assert.ok(receipt(last, 'find-clock').output.notice)
  assert.equal(receipt(last, 'time'), undefined)
  assert.equal(receipt(last, 'length').output.structuredContent.result, 7.62)
  assert.ok(f.turns.every(p => !names(p).includes('world_time')))
})

test('首个申请等到超时后不安装，第二个申请仍可单独确认，迟到的同意无效', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() })
  const f = await fixture(t, 'timeout')
  const first = (await f.pending(1)).mcpRequests![0]
  assert.equal(first.autoInstall, false)
  assert.equal(first.deadline, Date.now() + mcpWaitMs)
  await f.waitForDeadline()
  const next = (await f.pending(1)).mcpRequests!
  const second = next.find(r => r.recommended === units)!
  assert.equal(next.find(r => r.id === first.id)?.status, 'cancelled')
  assert.equal(second.deadline, Date.now() + mcpWaitMs)
  await assert.rejects(f.approve(first.id))
  await f.approve(second.id)
  const done = await f.finish('时区未核实，长度 7.62 厘米。')
  assert.deepEqual(done.installed.map(i => i.offer.id), [units])
})

for (const [role, waitMs] of [['automatic', mcpWaitMs], ['automatic', 15 * 60_000], ['manager', 15 * 60_000]] as const) {
  const who = role === 'manager' ? '群管理员' : '任务执行者'
  test(who + '连续申请两款工具，各自倒计时 ' + waitMs / 60_000 + ' 分钟后自动安装并继续原回答', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() })
    const f = await fixture(t, role, waitMs)
    for (const offer of [clock, units]) {
      const pending = (await f.pending(1)).mcpRequests!.find(r => r.status === 'pending')!
      assert.equal(pending.recommended, offer)
      assert.equal(pending.autoInstall, true)
      assert.equal(pending.deadline, Date.now() + waitMs)
      await f.waitForDeadline()
    }
    const done = await f.finish(expected)
    assert.deepEqual(done.installed.map(i => i.offer.id).sort(), [units, clock])
    assert.ok(done.requests.every(r => r.status === 'installed' && r.decision === 'timeout'))
  })
}

function budgetFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  const db = new SqliteStore()
  t.after(() => db.close())
  const wait = new ApprovalWait()
  const guard = new LoopGuard(db, Date.now, wait)
  const ref = { workId: 'request', batchId: 'default', runId: 'turn' }
  const expired = t.mock.fn()
  const open = (activeMs: number, deadline?: number) => {
    guard.register(ref.workId, singleWindow({ activeMs }, deadline))
    guard.open(ref)
    t.after(guard.watch(ref, expired))
  }
  return { db, wait, guard, ref, expired, open }
}

test('两次审批的重叠部分只计一次，提前批准后立即恢复原执行预算', t => {
  const { wait, guard, ref, expired, open } = budgetFixture(t)
  open(100)
  t.mock.timers.tick(10)
  const first = wait.begin(1_080)
  t.mock.timers.tick(20)
  const second = wait.begin(1_160)
  t.mock.timers.tick(20)
  first()
  t.mock.timers.tick(40)
  second()
  first()
  assert.equal(guard.deadline(ref), 1_180)
  t.mock.timers.tick(89)
  assert.equal(guard.remaining(ref), true)
  assert.equal(expired.mock.callCount(), 0)
  t.mock.timers.tick(1)
  assert.equal(expired.mock.callCount(), 1)
  assert.equal(guard.reserve(ref, 'tool', 'late').reason, 'active')
  guard.close(ref)
  assert.equal(guard.inspect(ref.workId).work.used.activeMs, 100)
})

test('仅安装申请展示到批准之间暂停执行计时，查找和安装验证都计入执行时间', async t => {
  const { db, wait, guard, ref, open } = budgetFixture(t)
  open(100)
  const offer = providers.find(item => item.id === clock)!
  const compare = Promise.withResolvers<void>(), install = Promise.withResolvers<void>()
  const requests = new McpRequests(db, 'device', async (_id, actorId) => {
    const installedAt = Date.now()
    await install.promise
    return { offer, actorId, installedAt, verifiedAt: Date.now(), enabled: true }
  })
  try {
    const job = requests.request({ runId: ref.runId, actorId: 'actor', actorName: '小程', conversationId: 'room', query: '时区' },
      async () => {
        await compare.promise
        return { query: '时区', recommended: clock, reason: '可以换算时区。', offers: [offer] }
      }, () => true, new AbortController().signal, wait)
    t.mock.timers.tick(10)
    assert.equal(requests.list()[0].status, 'searching')
    assert.equal(guard.deadline(ref), 1_100)
    compare.resolve()
    await setImmediate()
    const [pending] = requests.list()
    assert.equal(pending.status, 'pending')
    t.mock.timers.tick(30)
    const response = requests.respond(pending.id, true)
    assert.equal(requests.list()[0].status, 'installing')
    t.mock.timers.tick(40)
    install.resolve()
    assert.equal((await response).status, 'installed')
    assert.equal((await job).selected, clock)
    assert.equal(guard.deadline(ref), 1_130)
    guard.close(ref)
    assert.equal(guard.inspect(ref.workId).work.used.activeMs, 50)
  } finally { requests.close() }
})

test('一次审批最多计到原截止时间，累计额度耗尽或新申请迟到均不能续期', t => {
  const { wait, guard, ref, expired, open } = budgetFixture(t)
  open(100)
  const end = wait.begin(Date.now() + 10)
  t.mock.timers.tick(50)
  end()
  assert.equal(guard.deadline(ref), 1_110)
  wait.begin(Date.now() + 2 * ApprovalWait.limitMs)
  t.mock.timers.tick(ApprovalWait.limitMs + 50)
  assert.equal(expired.mock.callCount(), 1)
  assert.equal(guard.remaining(ref), false)
  assert.equal(guard.deadline(ref), 1_100 + 60 * 60_000)
  wait.begin(Date.now() + 100)
  t.mock.timers.tick(100)
  assert.equal(guard.remaining(ref), false)
  assert.equal(expired.mock.callCount(), 1)
})

test('明确指定的任务截止时间优先于审批等待，已消耗的执行和工具次数正确结算', t => {
  const { wait, guard, ref, expired, open } = budgetFixture(t)
  open(100, 1_060)
  assert.ok(guard.reserve(ref, 'tool', 'lookup').send)
  t.mock.timers.tick(20)
  wait.begin(1_300)
  assert.equal(guard.deadline(ref, true), 1_060)
  t.mock.timers.tick(40)
  assert.equal(expired.mock.callCount(), 1)
  assert.equal(guard.reserve(ref, 'model', 'late').reason, 'deadline')
  guard.close(ref)
  assert.deepEqual(guard.inspect(ref.workId).work.used, { activeMs: 20, tools: 1, models: 0 })
})

const request = { actorId: 'agent', requestId: 'source', scopeId: 'project', taskId: 'task', prompt: '两项换算' }
const saveReply = (db: SqliteStore) => db.set('app.replies', generationId(request),
  { digest: digest(JSON.stringify([request.prompt, request.taskId])), text: expected })

test('可申请安装但没有实际等待时仍在 30 分钟停止，重放和迟到结果不能重开任务', async t => {
  const { db, wait } = budgetFixture(t)
  const jobs = new GenerationJobs(db)
  const invoke = t.mock.fn((_signal: AbortSignal) => new Promise<string>(() => {}))
  const result = jobs.execute(request, invoke, wait)
  t.mock.timers.tick(30 * 60_000 - 1)
  const signal = invoke.mock.calls[0].arguments[0]
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(1)
  await assert.rejects(result, /到期/)
  assert.equal(signal.aborted, true)
  saveReply(db)
  await assert.rejects(new GenerationJobs(db).execute(request, invoke, new ApprovalWait()), /到期/)
  const { workRef } = db.get<{ workRef: string }>('app.generationJobs', generationId(request))!
  const engine = new WorkEngine(db)
  assert.equal(engine.evidence(workRef, engine.get(workRef).waitRev, 'answer')?.late, true)
  assert.equal(invoke.mock.callCount(), 1)
})

test('宿主显式限时不因等待延长，正常等待后的答复在移交中断后仍可核对且不重做', async t => {
  const { db, wait } = budgetFixture(t)
  const limited = new GenerationJobs(db, { durationMs: 100 })
  const slow = limited.execute({ ...request, requestId: 'limited' }, async () => {
    wait.begin(Date.now() + 500)
    return new Promise<string>(() => {})
  }, wait)
  t.mock.timers.tick(100)
  await assert.rejects(slow, /到期/)
  const other = new ApprovalWait()
  const invoke = t.mock.fn(async () => {
    const confirm = other.begin(Date.now() + mcpWaitMs)
    t.mock.timers.tick(9 * 60_000)
    confirm()
    t.mock.timers.tick(29 * 60_000)
    saveReply(db)
    throw new Error('交接中断')
  })
  await assert.rejects(new GenerationJobs(db).execute(request, invoke, other), /交接中断/)
  assert.equal(await new GenerationJobs(db).execute(request, invoke), expected)
  assert.equal(invoke.mock.callCount(), 1)
})
