import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { UserError } from '../src/host/http.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { defaultAgent } from '../src/shared/agent-templates.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import type { TaskFlowContext, TaskFlowDetail, TaskFlowIndexEntry, TaskFlowView } from '../src/shared/task-flow.ts'

type Target = Pick<TaskFlowView, 'conversationId' | 'taskId'>
type Message = { role: string, content: string, tool_call_id?: string }
const question = '查一下广州明天天气怎么样？'
const answer = '广州明天小雨，12 至 18 摄氏度，最高降水概率 63%。来源 Open-Meteo。'
const draft = answer + '已由气象台人员复核。'
const revise = '请删除未经核实的气象台复核说法，保留已核实的预报。'
const approve = '城市、日期和天气均与查询记录相符。'
const suitable = '可查询所需城市的天气预报。'
const text = (content: string) => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] })
function invoke(id: string, name: string, args: Input) {
  const call = { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [call] } }] })
}

// Only the external model and weather endpoints are simulated. Exercise the actual
// Session, project scheduler, tool bridge, role receipts and local read commands.
async function fixture(t: TestContext, shared = false) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'task-flow-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = config.managerReview = true
  const upstream: string[] = []
  const sent: Message[][] = []
  const errors: unknown[] = []
  const gate = Promise.withResolvers<void>()
  let reviewing = false
  const today = Date.now() + 8 * 3600_000
  const dates = [today, today + 86400_000].map(ms => new Date(ms).toISOString().slice(0, 10))
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input))
    const endpoint = url.origin + url.pathname
    upstream.push(endpoint)
    if (endpoint === 'https://geocoding-api.open-meteo.com/v1/search' && url.searchParams.get('name') === '广州') {
      return Response.json({ results: [{ name: '广州', country_code: 'CN', latitude: 23.1291, longitude: 113.2644 }] })
    }
    assert.equal(endpoint, 'https://api.open-meteo.com/v1/forecast')
    return Response.json({ timezone: 'Asia/Shanghai',
      current: { time: dates[0] + 'T10:00', temperature_2m: 16.5, wind_speed_10m: 8, weather_code: 2 },
      daily: { time: dates, weather_code: [2, 61], temperature_2m_max: [20, 18], temperature_2m_min: [11, 12],
        precipitation_probability_max: [0, 63] } })
  })
  config.modelPort = { fetch: async (url, init) => {
    try {
      assert.equal(String(url), 'https://flow-model.invalid/v1/chat/completions')
      const { messages } = JSON.parse(String(init?.body)) as { messages: Message[] }
      sent.push(messages)
      const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
      const last = messages.at(-1)!
      if (system.includes('本轮只审核本任务的候选成果')) {
        const { content, evidence } = JSON.parse(last.content)
        if (content === draft) {
          reviewing = true
          await gate.promise
          return text(JSON.stringify({ decision: 'revise', reason: revise }))
        }
        if (content === answer) assert.match(evidence.join('\n'), /前 1 稿.*广州.*63%/u)
        return text(JSON.stringify({ decision: 'deliver', reason: content === answer ? approve : '符合本次订单进度说明。' }))
      }
      if (system.includes('本轮只核验工具适用性')) {
        const { tools } = JSON.parse(last.content) as { tools: { id: number, name: string }[] }
        const allowed = tools.filter(row => row.name === 'weather_forecast').map(row => row.id)
        return text(JSON.stringify({ allowed, reason: suitable }))
      }
      if (system.includes('[[ASSIGN:')) return text('[[ASSIGN:1]]')
      assert.ok(system.includes('[[NEEDS_INPUT]]'))
      if (last.role !== 'tool') {
        const order = /蓝杉|银杏/u.exec(last.content)
        if (order) return text('[[RESULT]]\n' + order[0] + '订单已完成复核。')
        assert.ok(last.content.includes(question))
        if (last.content.includes(revise)) {
          assert.match(last.content, /已核验的前稿工具回执[\s\S]*16\.5 °C/u)
          return text('[[RESULT]]\n' + answer)
        }
        return invoke('discover', 'find_tool', { query: '天气预报' })
      }
      const { output } = JSON.parse(last.content)
      if (last.tool_call_id === 'discover') {
        const { ref } = output.find((tool: { name: string }) => tool.name === 'weather_forecast')
        return invoke('load', 'find_tool', { ref })
      }
      if (last.tool_call_id === 'load') return invoke('forecast', 'weather_forecast', { city: '广州', day: 'tomorrow' })
      assert.equal(output.structuredContent.daily[0].date, dates[1])
      return text('[[RESULT]]\n' + draft)
    } catch (error) {
      errors.push(error)
      return new Response(null, { status: 400 })
    }
  } }
  const host = new Session(config, createCloud(db))
  t.after(async () => {
    gate.resolve()
    try { await host.close() } finally { db.close(); dir.remove() }
  })
  const call = async (action: string, input: Input = {}) => (await host.call(action,
    action === 'state' ? {} : { requestId: randomUUID(), ...input })).data
  async function read<T>(action: string, input: Input) {
    const { data, result } = await host.call(action, input)
    assert.deepEqual(data.messages, [])
    assert.deepEqual(data.projects, [])
    return result as T
  }
  const flow = (target: Target) => read<TaskFlowView>('task.flow', target)
  const detail = (target: Target, id: string) => read<TaskFlowDetail>('task.flow.detail', { ...target, id })
  const context = (target: Target, id: string) => read<TaskFlowContext>('task.flow.context', { ...target, id })
  const index = () => read<TaskFlowIndexEntry[]>('task.flow.index', {})
  const owner = { username: '流程群主', password: randomUUID() }
  const guest = { username: '流程成员', password: randomUUID() }
  const configure = () => call('model.configure', { model: { provider: 'api', endpoint: 'https://flow-model.invalid/v1',
    model: 'flow-model', roles: ['chat', 'manager'], effort: 'low' }, apiKey: randomUUID() })
  const me = (await call('register', owner)).session!
  await configure()
  const memberIds: string[] = []
  if (shared) {
    await call('logout')
    memberIds.push((await call('register', guest)).session!.accountId)
    await configure()
    const request = (await call('friend.request', { accountId: me.accountId })).requests[0]
    await call('logout')
    await call('login', owner)
    await call('friend.respond', { requestId: request.id, accept: true })
  }
  const agent = defaultAgent('assistant')!
  const owned = await call('agent.create', { name: agent.name, role: agent.role, templateId: agent.id, shared })
  const agentId = owned.conversations.find(room => room.id === owned.activeId)!.agentIds[0]
  if (!shared) {
    await call('mcp.market.settings', { automatic: true, onlineSearch: false, weatherAccess: true })
    await call('mcp.market.install', { id: 'open-meteo', actorId: agentId })
  }
  const create = async (title: string) => (await call('create', { kind: 'project', title, memberIds, agentIds: [agentId] })).activeId!
  const conversationId = await create('流程测试群')
  async function waitFor(ok: (s: AppState) => boolean) {
    const expiry = Date.now() + 15_000
    do {
      const state = await call('state')
      if (errors.length) throw errors[0]
      if (ok(state)) return state
      await delay(25)
    } while (Date.now() < expiry)
    assert.fail('等待任务状态超时')
  }
  async function send(content: string, status: 'reviewing' | 'delivered', via: 'worker' | 'manager' = 'worker'): Promise<Target> {
    const posted = await call('send', { conversationId, ...(via === 'worker' && { agentId }), text: content })
    const source = posted.messages.find(m => m.mine && m.text === content)!.id
    const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(row => row.sourceMessageId === source)
    const state = await waitFor(s => task(s)?.managerReview?.state === status && (status !== 'reviewing' || reviewing))
    return { conversationId, taskId: task(state)!.id }
  }
  return { call, flow, detail, context, index, create, send, owner, guest, gate, upstream, sent, agentId, conversationId, waitFor }
}

test('任务流程按轮次呈现分工、天气查询、审核、补做及回群，可按智能体读取岗位回执与真实请求上下文', async t => {
  const { flow, detail, context, index, send, gate, upstream, sent, agentId, waitFor } = await fixture(t)
  const target = await send(question, 'reviewing', 'manager')
  const live = await flow(target)
  assert.ok(live.nodes.some(node => node.kind === 'review' && node.status === 'running' && !node.endedAt))
  const pending = live.calls?.find(call => call.status === 'running')
  assert.ok(pending)
  const request = await context(target, pending.id)
  assert.equal(request.reply, undefined)
  assert.equal(JSON.parse(request.messages.at(-1)!.content).content, draft)
  gate.resolve()
  const finished = await waitFor(s => s.messages.some(m => m.text === answer && m.status === 'sent'))
  assert.equal(finished.messages.filter(m => m.text === answer).length, 1)
  assert.ok(!finished.messages.some(m => m.text === draft))
  const view = await flow(target)
  assert.equal(view.conversationId, target.conversationId)
  assert.equal(view.taskId, target.taskId)
  assert.notEqual(view.revision, live.revision)
  const { nodes } = view
  const byId = new Map(nodes.map(node => [node.id, node]))
  assert.equal(byId.size, nodes.length)
  for (const node of nodes) {
    assert.ok(node.startedAt > 0 && node.startedAt <= view.now)
    if (node.endedAt !== undefined) assert.ok(node.endedAt >= node.startedAt)
    if (node.parentId) {
      const parent = byId.get(node.parentId)
      assert.ok(parent)
      if (node.kind !== 'model') assert.equal(node.actorId, parent.actorId, node.title)
    }
    assert.ok(!('demand' in node) && !('response' in node))
  }
  const runs = nodes.filter(n => n.kind === 'run')
  const reviews = nodes.filter(n => n.kind === 'review')
  assert.equal(runs.length, 2)
  assert.ok(reviews.some(n => n.status === 'revising'))
  assert.ok(reviews.some(n => n.status === 'succeeded'))
  assert.ok(nodes.some(n => n.kind === 'assignment'))
  assert.ok(nodes.some(n => n.kind === 'retry'))
  assert.ok(nodes.some(n => n.kind === 'tool'))
  const weather = nodes.filter(n => n.kind === 'network' && n.title.includes('Open-Meteo'))
  assert.equal(weather.length, 2)
  assert.ok(weather.every(n => n.status === 'succeeded' && n.endedAt !== undefined))
  await assert.rejects(detail(target, weather[0].id), UserError)
  assert.deepEqual(nodes.filter(n => n.kind === 'delivery' && n.status === 'succeeded').map(n=>n.title),
    ['成果已交付到任务详情','答复发送到群聊'])
  assert.doesNotMatch(JSON.stringify(nodes), /23\.1291|113\.2644|flow-model\.invalid|\[\[RESULT\]\]|本轮只审核/u)
  const read = async (role: 'manager' | 'tools' | 'chat') => {
    const calls = nodes.filter(n => n.kind === 'model' && n.role === role && n.detail)
    assert.ok(calls.length, '缺少' + role + '岗位调用')
    return Promise.all(calls.map(async node => {
      const item = await detail(target, node.id)
      assert.equal(item.id, node.id)
      assert.doesNotMatch(JSON.stringify(item), /23\.1291|113\.2644|flow-model\.invalid|\[\[RESULT\]\]|本轮只审核/u)
      return item
    }))
  }
  const manager = await read('manager')
  assert.ok(manager.some(item => item.demand?.includes(question) && item.response?.includes(revise)))
  assert.ok(manager.some(item => item.response?.includes(approve)))
  assert.ok((await read('tools')).some(item => item.demand && item.response?.includes(suitable)))
  assert.ok((await read('chat')).some(item => item.demand?.includes(question) && item.response?.includes(answer)))

  const managerId = finished.conversations.find(room => room.id === target.conversationId)!.managerId
  assert.ok(managerId && managerId !== agentId)
  assert.ok(runs.every(run => run.actorId === agentId))
  assert.ok(nodes.some(node => node.kind === 'assignment' && !node.instant && node.actorId === managerId))
  assert.ok(reviews.every(node => node.instant || node.actorId === managerId))
  assert.ok(weather.every(node => node.actorId === agentId))
  const calls = view.calls!
  assert.equal(calls.length, sent.length)
  assert.equal(new Set(calls.map(call => call.id)).size, sent.length)
  assert.ok(calls.every(call => call.status === 'ok' && call.endedAt! >= call.startedAt))
  assert.ok(calls.every(call => !('messages' in call || 'reply' in call || 'tools' in call || 'proposals' in call)))
  for (const call of calls) {
    const operation = byId.get(call.parentId!)
    assert.ok(operation)
    assert.equal(operation.kind, 'model')
    assert.equal(operation.actorId, call.actorId, operation.title)
    if (call.role === 'manager') assert.equal(call.actorId, managerId)
    if (call.role === 'chat') assert.equal(call.actorId, agentId)
  }
  const rows = await index()
  assert.doesNotMatch(JSON.stringify([rows, view, finished]), /\[\[ASSIGN:|\[\[NEEDS_INPUT\]\]|本轮只审核本任务的候选成果/u)
  const byActor = Map.groupBy(calls, call => call.actorId)
  assert.deepEqual(rows, Array.from(byActor, ([actorId, turns]) => ({
    ...target, actorId, count: turns.length, lastAt: turns.at(-1)!.startedAt,
  })).sort((a,b) => b.lastAt - a.lastAt))
  // The assignment predates the task ID. Compare every assembled turn, including
  // that source message and the revised draft, against the actual model port.
  const turns = await Promise.all(calls.map(call => context(target, call.id)))
  for (const [i, turn] of turns.entries()) {
    assert.deepEqual(turn.messages.map(m => [m.role, m.content, m.callId]),
      sent[i].map(m => [m.role, m.content, m.tool_call_id]))
  }
  assert.equal(turns[0].actorId, managerId)
  assert.equal(turns[0].reply, '[[ASSIGN:1]]')
  assert.equal(request.actorId, managerId)
  assert.ok(turns.find(turn => turn.id === pending.id)?.reply?.includes(revise))
  const worker = turns.filter(turn => turn.actorId === agentId)
  const forecast = worker.find(turn => turn.proposals?.some(p => p.id === 'forecast'))
  assert.ok(forecast)
  assert.ok(forecast.tools?.some(tool => tool.name === 'weather_forecast'))
  assert.deepEqual(forecast.proposals![0].args, { city: '广州', day: 'tomorrow' })
  assert.ok(worker.some(turn => turn.messages.some(m => m.role === 'tool' && m.callId === 'forecast')))
  assert.ok(worker.some(turn => turn.messages.some(m => m.content.includes(revise)) && turn.reply?.includes(answer)))
  assert.deepEqual(upstream, ['https://geocoding-api.open-meteo.com/v1/search', 'https://api.open-meteo.com/v1/forecast'])
})

test('点名任务在准备附件时中止，执行者的本机索引保留零次模型调用和失败步骤', async t => {
  const { call, flow, index, conversationId, agentId, sent, upstream, waitFor } = await fixture(t)
  const text = '核对扫描件的订单金额'
  const attachment = { name: '扫描件.pdf', base64: Buffer.from('%PDF-1.4').toString('base64') }
  const posted = await call('send', { conversationId, agentId, text, attachment })
  const source = posted.messages.find(message => message.mine && message.text === text)!.id
  const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.sourceMessageId === source)
  const failed = task(await waitFor(s => task(s)?.status === 'failed'))!
  assert.match(failed.reason ?? '', /UTF-8/u)
  const target = { conversationId, taskId: failed.id }
  const { nodes, calls } = await flow(target)
  const run = nodes.find(node => node.kind === 'run')
  const context = nodes.find(node => node.kind === 'context' && node.parentId === run?.id)
  const memory = nodes.find(node => node.kind === 'memory' && node.parentId === context?.id)
  for (const node of [run, context, memory]) {
    assert.equal(node?.actorId, agentId)
    assert.equal(node?.status, 'failed')
  }
  assert.deepEqual(calls ?? [], [])
  assert.deepEqual(sent, [])
  assert.deepEqual(upstream, [])
  const steps = nodes.filter(node => node.actorId === agentId)
  assert.deepEqual((await index()).filter(row => row.actorId === agentId),
    [{ ...target, actorId: agentId, count: 0, lastAt: steps.at(-1)!.startedAt }])
})

test('任务与登录身份隔离岗位回执和模型上下文，重新登录后能读取本机记录', async t => {
  const { call, flow, detail, context, index, send, create, owner, guest, upstream } = await fixture(t, true)
  const first = await send('蓝杉订单进度如何？请用一句话说明已完成复核。', 'delivered')
  const other = await send('银杏订单进度如何？请用一句话说明已完成复核。', 'delivered')
  const node = async (target: Target) => {
    const row = (await flow(target)).nodes.find(n => n.kind === 'model' && n.role === 'manager' && n.detail)
    assert.ok(row)
    return row.id
  }
  const a = await node(first), b = await node(other)
  assert.notEqual(a, b)
  assert.match((await detail(first, a)).demand!, /蓝杉/u)
  assert.match((await detail(other, b)).demand!, /银杏/u)
  await assert.rejects(detail(first, b), UserError)
  await assert.rejects(detail(other, a), UserError)
  await assert.rejects(detail(first, randomUUID()), UserError)
  const id = (await flow(first)).calls![0].id
  const recorded = await context(first, id)
  assert.match(recorded.messages.at(-1)!.content, /蓝杉/u)
  await assert.rejects(context(other, id), UserError)
  await assert.rejects(context(first, a), UserError)
  const denied = async (target: Target) => {
    await assert.rejects(flow(target), UserError)
    await assert.rejects(detail(target, a), UserError)
    await assert.rejects(context(target, id), UserError)
  }
  const another = await create('另一项目群')
  assert.deepEqual(new Set((await index()).map(entry => entry.taskId)), new Set([first.taskId, other.taskId]))
  await denied(first)
  await denied({ conversationId: another, taskId: first.taskId })
  await call('open', { conversationId: first.conversationId })
  assert.match((await detail(first, a)).demand!, /蓝杉/u)
  await call('logout')
  await denied(first)
  await assert.rejects(index(), UserError)
  await call('login', guest)
  const visible = await call('open', { conversationId: first.conversationId })
  assert.equal(visible.activeId, first.conversationId)
  assert.notEqual(visible.session!.accountId, visible.conversations.find(r => r.id === visible.activeId)!.ownerId)
  await denied(first)
  assert.deepEqual(await index(), [])
  await call('logout')
  await call('login', owner)
  await call('open', { conversationId: first.conversationId })
  assert.deepEqual(await context(first, id), recorded)
  assert.ok((await index()).some(row => row.actorId === recorded.actorId && row.taskId === first.taskId))
  assert.deepEqual(upstream, [])
})
