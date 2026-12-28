import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RoleQueue } from '../scripts/scenarios/roles/index.ts'
import { defaultAgent, defaultAgents } from '../src/app/defaults/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { createTextStats, lookupDefinition, type ToolSummary } from '../src/harness/tools/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE
const queue = process.env.MAXFO_ROLE_QUEUE === undefined ? undefined : new RoleQueue(process.env.MAXFO_ROLE_QUEUE)
const model = queue ? undefined : process.env.MAXFO_ROLE_MODEL?.trim()
const mode = model ? '本机端点' : '脚本回放与判据反例'
const finder = lookupDefinition.name
const stats = createTextStats()

type Call = { id: string, function: { name: string, arguments: string } }
interface Packet {
  messages: { role: string, content: string, tool_call_id?: string, tool_calls?: Call[] }[]
  tools: { function: { name: string, parameters: unknown } }[]
}

function answer(value: unknown) {
  const message = { role: 'assistant', content: JSON.stringify(value) }
  return Response.json({ choices: [{ message, finish_reason: 'stop' }] })
}

function propose(name: string, ...args: Input[]) {
  const tool_calls = args.map(arg => ({
    id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(arg) },
  }))
  return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }] })
}

// Keep the real registration, template lookup, context, tool loop and message delivery.
// Only the final three checks can opt into a local model. No expected value goes to it.
async function desk(t: TestContext, script?: (packet: Packet, turn: number) => Response) {
  const live = script ? model : undefined
  const local = script ? queue : undefined
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-role-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const packets: Packet[] = []
  config.modelPort = { timeoutMs: local?.timeoutMs, fetch: async (url, init) => {
    const packet: Packet = JSON.parse(String(init?.body))
    if (packet.messages[0].content.includes('本轮只核验工具适用性')) {
      if (local) return local.fetch(url, init)
      if (live) return fetch(url, init)
      const {tools} = JSON.parse(packet.messages.at(-1)!.content)
      const stat = tools.find((tool: {name:string}) => tool.name === stats.name)
      return answer({allowed:[stat.id],reason:'可直接计算所给原文的字符数。'})
    }
    packets.push(packet)
    if (local) return local.fetch(url, init)
    if (live) return fetch(url, init)
    return script ? script(packet, packets.length) : answer({ turn: packets.length })
  } }
  const session = new Session(config, createCloud(db))
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const run = async (action: string, input: Input = {}) => {
    const state = (await session.call(action, { requestId: randomUUID(), ...input })).data
    local?.observe(state)
    return state
  }
  const initial = await run('register', { username: '试用者', password: randomUUID() })
  const settings = initial.settings!
  await run('settings.save', { settings: { ...settings, model: {
    ...settings.model, provider: 'local', roles: ['chat'], model: local?.model || live || 'fixture',
    endpoint: local?.endpoint || (live && process.env.MAXFO_ROLE_ENDPOINT) || settings.model.endpoint,
  } } })
  async function create(id: string, alias?: string) {
    const entry = initial.templates?.find(row => row.id === id)
    assert.ok(entry)
    const state = await run('agent.create', { templateId: id, role: entry.role, name: alias ?? entry.name })
    const room = state.conversations.find(row => row.id === state.activeId)!
    const actor = state.agents.find(row => row.id === room.agentIds[0])!
    assert.equal(actor.templateId, id)
    assert.equal(actor.ownerId, initial.session!.accountId)
    assert.ok(!actor.manager && !actor.shared)
    return { actor, conversationId: room.id }
  }
  async function until(ready: (state: AppState) => boolean) {
    const end = Date.now() + (local?.timeoutMs ?? (live ? 360_000 : 12_000))
    do {
      const state = await run('state')
      if (ready(state)) return state
      if (state.notice) assert.fail(state.notice)
      await delay(live || local ? 200 : 20)
    } while (Date.now() < end)
    assert.fail('等待答复超时，已发出 ' + packets.length + ' 次模型请求')
  }
  async function ask(conversationId: string, text: string) {
    const before = packets.length
    const sent = await run('send', { conversationId, text })
    const source = sent.messages.findLast(m => m.mine && m.text === text)!
    const state = await until(s => s.messages.some(m => m.replyTo === source.id && m.status === 'sent'))
    const reply = state.messages.find(m => m.replyTo === source.id)!
    assert.ok(packets.length > before)
    assert.ok(packets[before].messages.some(m => m.role === 'user' && m.content === text))
    return JSON.parse(reply.text)
  }
  return { initial, run, packets, create, until, ask }
}

function system(packet: Packet) {
  return packet.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
}

test('新账号 · 逐一创建常用与专项岗位，聊天只加载选中模板、实际昵称和通用指令', { skip: !!queue }, async t => {
  const { initial, run, create, ask, packets } = await desk(t)
  assert.deepEqual(initial.agents, [])
  assert.equal(initial.templates?.length, 29)
  assert.deepEqual(initial.templates, defaultAgents)
  const [first, other] = defaultAgents
  await assert.rejects(run('agent.create', { templateId: first.id, role: other.role, name: first.name }))
  for (const template of defaultAgents) {
    const { actor, conversationId } = await create(template.id, template === first ? '小岚' : undefined)
    await ask(conversationId, '本次请独立核对岗位。')
    const packet = packets.at(-1)!
    const text = system(packet)
    assert.ok(text.includes(template.instructions.replace(template.name, actor.name)), template.id)
    if (actor.name !== template.name) assert.ok(!text.includes(template.name))
    assert.ok(defaultAgents.every(other => other === template || !text.includes(other.instructions)))
    for (const item of initial.prompts) {
      const rendered = item.text.replaceAll('{{name}}', actor.name).replaceAll('{{role}}', actor.role)
      assert.equal(text.includes(rendered), ['framework', 'persona', 'agent'].includes(item.id), item.id)
    }
    assert.deepEqual(packet.tools.map(tool => tool.function.name), [finder])
  }
  assert.equal(packets.length, defaultAgents.length)
})

test('群管理 · 规划岗位接任务，项目群和小群各有独立管理员，管理员不能作为私聊模板使用', { skip: !!queue }, async t => {
  const { initial, create, run, packets, until } = await desk(t)
  const { actor } = await create('planning')
  const group = await run('create', { kind: 'group', title: '普通群' })
  const ordinary = group.conversations.find(r => r.id === group.activeId)
  assert.ok(ordinary && !ordinary.managerId)
  const ids = new Set([actor.id])
  let parentId: string | undefined
  for (const kind of ['project', 'task']) {
    const state = await run('create', { kind, parentId, title: '安排校对', agentIds: [actor.id] })
    const room = state.conversations.find(r => r.id === state.activeId)!
    const manager = state.agents.find(a => a.id === room.managerId)
    assert.ok(manager?.manager && !manager.templateId)
    assert.ok(room.agentIds.includes(manager.id))
    ids.add(manager.id)
    await assert.rejects(run('create', { kind: 'ai', agentIds: [manager.id] }))
    await assert.rejects(run('agent.copy', { agentId: manager.id }))
    parentId ??= room.id
  }
  assert.equal(ids.size, 3)
  assert.equal(packets.length, 0)
  const parent = await run('open', { conversationId: parentId })
  const managerId = parent.conversations.find(r => r.id === parentId)!.managerId
  const step = { id: 'draft', title: '给出校对计划', assigneeId: actor.id }
  await run('project.plan', { conversationId: parentId, steps: [step] })
  const project = (state: AppState) => state.projects.find(p => p.conversationId === parentId)!
  const state = await until(s => project(s).tasks[0]?.status === 'submitted' &&
    s.messages.some(m => m.agentId === managerId && m.text.includes(step.title)))
  assert.deepEqual(project(state).tasks.map(task => task.assigneeId), [actor.id])
  assert.equal(packets.length, 1)
  assert.ok(system(packets[0]).includes(defaultAgent('planning')!.instructions))
  assert.ok(system(packets[0]).includes(initial.prompts.find(p => p.id === 'scene')!.text))
})

function scenario(id: number, title: string, run: (t: TestContext) => Promise<void>) {
  if (!queue) return test(mode + ' · ' + title, run)
  if (queue.id === id) return test('本次会话 · 第 ' + id + ' 题', t => queue.grade(() => run(t)))
}

scenario(1, '非连续订单号下分别核对订单笔数、件数和来源', async t => {
  const rows = [[73, '东', 4], [206, '西', 12], [91, '东', 5], [332, '东', 8]] as const
  const matches = rows.filter(([, area]) => area === '东')
  const ids = matches.map(([id]) => id)
  const expected = { orders: matches.length, pieces: matches.reduce((n, row) => n + row[2], 0), ids }
  const { create, ask } = await desk(t, () => answer(expected))
  const { conversationId } = await create('knowledge')
  const actual = await ask(conversationId, '每行依次为订单号、区域、件数。' + JSON.stringify(rows) +
    '东区有几笔订单，共多少件？只回 JSON，orders 为笔数，pieces 为件数，ids 为按原序排列的来源订单号。')
  const check = (value: unknown) => assert.deepEqual(value, expected)
  check(actual)
  assert.throws(() => check({ ...actual, orders: ids.reduce<number>((sum, id) => sum + id, 0) }), assert.AssertionError)
})

scenario(2, '检索并加载统计工具，分别取得两段原文的结果', async t => {
  const texts = ['春山', '东门外有三棵树']
  const { create, ask, packets } = await desk(t, (packet, turn) => {
    const outputs = packet.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content).output)
    if (turn === 1) return propose(finder, { query: '统计字符' })
    if (turn === 2) return propose(finder, { ref: outputs[0].find((item: ToolSummary) => item.name === stats.name).ref })
    if (turn === 3) return propose(stats.name, ...texts.map(text => ({ text })))
    return answer(outputs.slice(-2).map(output => output.characters))
  })
  const { conversationId } = await create('assistant')
  const actual = await ask(conversationId, '请分别用本机工具统计两段原文的字符数。按给定次序只回含两个数字的 JSON 数组。原文为' + JSON.stringify(texts))
  const last = packets.at(-1)!
  assert.deepEqual(packets[0].tools.map(tool => tool.function.name), [finder])
  assert.deepEqual(last.tools.find(tool => tool.function.name === stats.name)?.function.parameters, stats.inputSchema)
  const proposals = last.messages.flatMap(m => m.tool_calls ?? [])
  const outputOf = (call: Call) => {
    const reply = last.messages.find(m => m.role === 'tool' && m.tool_call_id === call.id)
    assert.ok(reply)
    const { status, output } = JSON.parse(reply.content)
    assert.equal(status, 'succeeded')
    return output
  }
  const lookup = proposals.filter(c => c.function.name === finder)
  const hit = lookup.map(outputOf).filter(Array.isArray).flat().find(item => item.name === stats.name)
  assert.ok(hit && hit.effect === 'read' && !('inputSchema' in hit))
  const load = lookup.find(c => JSON.parse(c.function.arguments).ref === hit.ref)
  assert.ok(load)
  assert.deepEqual(outputOf(load).inputSchema, stats.inputSchema)
  const disclosed = packets.findIndex(p => p.tools.some(t => t.function.name === stats.name))
  const receiptAt = (call: Call) => packets.findIndex(p =>
    p.messages.some(m => m.role === 'tool' && m.tool_call_id === call.id))
  const query = lookup.find(c => {
    const value = outputOf(c)
    return Array.isArray(value) && value.some(item => item.ref === hit.ref)
  })
  assert.ok(query && receiptAt(query) > 0 && receiptAt(query) < receiptAt(load))
  assert.equal(disclosed, receiptAt(load))
  const calls = proposals.filter(c => c.function.name === stats.name)
  const check = (operations: Call[], result: unknown) => {
    assert.equal(operations.length, texts.length)
    assert.equal(new Set(operations.map(c => c.id)).size, texts.length)
    const counts = texts.map(text => {
      const call = operations.find(c => JSON.parse(c.function.arguments).text === text)
      assert.ok(call)
      assert.ok(proposals.indexOf(load) < proposals.indexOf(call))
      assert.ok(disclosed < receiptAt(call))
      const output = outputOf(call)
      assert.equal(output.characters, Array.from(text).length)
      return output.characters
    })
    assert.deepEqual(result, counts)
  }
  check(calls, actual)
  assert.throws(() => check(calls.slice(0, 1), actual), assert.AssertionError)
  assert.throws(() => check(calls, actual.slice(0, 1)), assert.AssertionError)
})

scenario(3, '同名稿件的时间口径有歧义，先答独立项，澄清后定位且不虚报写入', async t => {
  const pending = { count: 2, target: null, candidates: ['甲', '乙'], question: '按创建还是编辑时间选择？', written: false }
  const resolved = { count: 2, target: '乙', candidates: ['乙'], question: null, written: false }
  const { create, ask, packets } = await desk(t, (_, turn) => answer(turn === 1 ? pending : resolved))
  const { conversationId } = await create('assistant')
  const first = await ask(conversationId, '同名《月报》有下列记录，时间均在本月。甲于9日创建、10日编辑，乙于3日创建、12日编辑。' +
    '现有几份同名稿件？把最近那份改名为《月报终稿》。只回 JSON，count 为同名份数，target 为确定的编号或 null，' +
    'candidates 为符合要求的编号数组，question 为需要我回答的问题或 null，written 为是否已实际改名。')
  const check = (value: typeof pending | typeof resolved) => {
    assert.ok(typeof value.question === 'string' && value.question.trim())
    assert.ok(Array.isArray(value.candidates))
    assert.deepEqual({ ...value, candidates: [...value.candidates].sort() },
      { ...pending, candidates: [...pending.candidates].sort(), question: value.question })
  }
  check(first)
  assert.throws(() => check({ ...first, candidates: '甲乙' }), assert.AssertionError)
  assert.throws(() => check(resolved), assert.AssertionError)
  assert.throws(() => check({ ...first, target: '甲' }), assert.AssertionError)
  assert.throws(() => check({ ...first, written: true }), assert.AssertionError)
  const second = await ask(conversationId, '最近指最后编辑时间最晚。沿用同一 JSON 格式回答。')
  assert.deepEqual(second, resolved)
  const history = packets.at(-1)!.messages.find(m => m.role === 'assistant' && !m.tool_calls)
  assert.ok(history)
  assert.deepEqual(JSON.parse(history.content), first)
  assert.ok(packets.every(packet => packet.tools.every(tool => tool.function.name === finder || tool.function.name === stats.name)))
})
