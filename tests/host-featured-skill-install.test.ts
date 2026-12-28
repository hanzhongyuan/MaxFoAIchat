import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, SkillDetail } from '../src/shared/api.ts'
import { featuredSkills } from '../src/shared/featured-skills.ts'
import type { McpOffer, McpRequest } from '../src/shared/mcp-market.ts'
import type { SystemRoleHistory } from '../src/shared/system-roles.ts'

const meeting = {
  item: featuredSkills.find(s => s.id === 'meeting-actions')!, term: '会议纪要',
  text: '请安装会议纪要技能并提取待办。青桐项目会上，小南承诺周四前提交样机清单。',
  result: '提交样机清单｜小南｜周四前',
}
const weekly = {
  item: featuredSkills.find(s => s.id === 'weekly-report')!, term: '周报',
  text: '请安装周报技能，整理青桐项目进度。已完成 归档样机清单。',
  result: '已完成｜归档样机清单\n进行中｜未提供\n受阻｜未提供\n下周计划｜未提供',
}
const unavailable = '未收到通过试跑的技能步骤。'
interface Packet {
  model: string
  messages: { role: string; content: string; tool_call_id?: string }[]
  tools?: { function: { name: string } }[]
}
const reply = (content: string) => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] })
function find(term: string) {
  const call = { id: 'discover', type: 'function', function: { name: 'find_tool',
    arguments: JSON.stringify({ query: '安装技能 ' + term }) } }
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [call] } }] })
}

async function setup(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'skill-install-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('测试不应访问外网') })
  const comparisons: Packet[] = [], trials: Packet[] = [], turns: Packet[] = []
  const notices: string[] = []
  const trialSignals: AbortSignal[] = []
  const gate = Promise.withResolvers<void>()
  const control = { pass: true }
  const endpoint = 'http://127.0.0.1:11434/v1'
  // Only the model transport is substituted. Each role receives a distinct model.
  config.modelPort = { fetch: async (url, init) => {
    assert.equal(String(url), endpoint + '/chat/completions')
    const packet: Packet = JSON.parse(String(init?.body))
    const last = packet.messages.at(-1)!
    if (packet.model === 'selector') {
      comparisons.push(packet)
      const { offers } = JSON.parse(last.content) as { offers: McpOffer[] }
      const choice = offers.find(o => o.kind === 'skill' && o.installable)
      return reply(JSON.stringify({ recommended: choice?.id, reason: '精选文本步骤对应需求，试跑仅处理虚构样例。' }))
    }
    if (packet.model === 'verifier') {
      trials.push(packet)
      trialSignals.push(init!.signal!)
      const sample = featuredSkills.find(s => s.sample === last.content)
      await gate.promise
      return reply(control.pass && sample ? sample.expected : '样例输出不匹配')
    }
    assert.equal(packet.model, 'writer')
    turns.push(packet)
    if (last.role !== 'tool') return find(last.content.includes(weekly.term) ? weekly.term : meeting.term)
    const notice: string = JSON.parse(last.content).output?.notice ?? ''
    notices.push(notice)
    const loaded = [meeting, weekly].find(flow => notice.includes(flow.item.instructions))
    const result = loaded?.result ?? unavailable
    return reply(packet.messages[0].content.includes('[[NEEDS_INPUT]]') ? '[[RESULT]]\n' + result : result)
  } }
  const session = new Session(config, createCloud(db))
  t.after(async () => {
    gate.resolve()
    try { await session.close() } finally { db.close(); dir.remove() }
    assert.equal(outbound.mock.callCount(), 0)
  })
  const call = (action: string, input: Input = {}) =>
    session.call(action, action.startsWith('model.') ? input : { requestId: randomUUID(), ...input })
  const until = async (ready: (state: AppState) => unknown) => {
    const deadline = performance.now() + 15_000
    let state: AppState
    do {
      state = (await call('state')).data
      if (ready(state)) return state
      await delay(25)
    } while (performance.now() < deadline)
    assert.fail(JSON.stringify({ notice: state.notice, skills: state.skills, notices, comparisons: comparisons.length,
      trials: trials.length, turns: turns.length, requests: state.mcpRequests, messages: state.messages.map(m => m.text) }))
  }
  const pending = async (conversationId: string) => {
    const select = (s: AppState) => s.mcpRequests?.find(r => r.conversationId === conversationId && r.status === 'pending')
    return select(await until(select))!
  }
  await call('register', { username: '精选安装联调', password: randomUUID() })
  await call('model.configure', { model: { endpoint, provider: 'local', model: 'writer', effort: 'default',
    roles: ['chat', 'tools', 'experience'], overrides: {
      tools: { model: 'selector', effort: 'low' }, experience: { model: 'verifier', effort: 'high' },
    } } })
  await call('mcp.market.settings', { automatic: true, onlineSearch: false, weatherAccess: false })
  const { data } = await call('agent.create', { name: '小满', role: '资料整理', profile: { instructions: '核对青桐内部资料。' } })
  const chat = data.conversations.find(r => r.id === data.activeId)!
  const agentId = chat.agentIds[0]
  const project = async (title: string) => (await call('create', { kind: 'project', title, agentIds: [agentId] })).data.activeId!
  return { call, until, pending, agentId, project, conversationId: chat.id, self: data.session!.accountId,
    gate, comparisons, trials, trialSignals, turns, notices, control }
}

test('精选技能按会话授权，真实试跑通过才回传步骤，下一项直接安装，项目间不复用授权', { timeout: 60_000 }, async t => {
  const { call, until, pending, agentId, project, conversationId, self, gate, comparisons, trials, turns, notices } = await setup(t)
  const enabled = (state: AppState, id: string) => state.conversations.find(c => c.id === id)?.directInstall
  const response = (text: string) => until(state => state.messages.some(m => m.agentId === agentId && m.text === text))
  await call('send', { conversationId, text: meeting.text })
  const first = await pending(conversationId)
  assert.equal(first.actorId, agentId)
  assert.equal(first.recommended, 'skill-' + meeting.item.id)
  assert.equal(first.offers.find(o => o.id === first.recommended)?.kind, 'skill')
  assert.equal(first.taskId, undefined)
  assert.equal(comparisons.length, 1)
  assert.equal(trials.length, 0)
  assert.deepEqual((await call('state')).data.skills, [])
  assert.deepEqual(turns[0].tools?.map(tool => tool.function.name), ['find_tool'])
  const accepted = await call('mcp.market.respond', { id: first.id, accept: true, always: true })
  assert.equal((accepted.result as McpRequest).status, 'installing')
  assert.equal(enabled(accepted.data, conversationId), true)
  const running = await until(s => trials.length === 1 && s.skills.some(row => row.status === '试跑中'))
  assert.equal(running.skills[0].activeRevision, undefined)
  assert.equal(running.mcpRequests?.find(r => r.id === first.id)?.status, 'installing')
  assert.equal(turns.length, 1)
  gate.resolve()
  const done = await response(meeting.result)
  const installed = done.mcpRequests!.find(r => r.id === first.id)!
  assert.deepEqual([installed.status, installed.decision, installed.selected], ['installed', 'manual', first.recommended])
  assert.equal(done.messages.find(m => m.text === meeting.result)?.replyTo, done.messages.find(m => m.text === meeting.text)?.id)
  const saved = (await call('skill.get', { id: done.skills[0].id })).result as SkillDetail
  assert.deepEqual([saved.scopeId, saved.agentId, saved.status, saved.activeRevision, saved.checks[0].passed],
    [self, agentId, '已启用', 1, true])
  assert.equal(saved.origin?.version, first.offers.find(o => o.id === first.recommended)?.version)
  assert.ok(notices[0].includes(saved.instructions))
  assert.equal(turns[1].messages.at(-1)!.tool_call_id, 'discover')
  await call('send', { conversationId, text: weekly.text })
  const next = await response(weekly.result)
  const auto = next.mcpRequests!.find(r => r.selected === 'skill-' + weekly.item.id)!
  assert.deepEqual([auto.conversationId, auto.status, auto.decision], [conversationId, 'installed', 'scope'])
  assert.equal(next.todos.some(todo => todo.conversationId === conversationId), false)
  assert.equal(next.skills.filter(s => s.scopeId === self && s.activeRevision === 1).length, 2)
  assert.ok(notices[1].includes(weekly.item.instructions))
  assert.deepEqual(trials.map(p => p.messages.at(-1)!.content), [meeting.item.sample, weekly.item.sample])
  // Reusing a checked skill emits neither a new request nor a new model trial.
  await call('send', { conversationId, text: '请再次使用会议纪要技能。' })
  await until(s => s.messages.filter(m => m.text === meeting.result && m.agentId === agentId).length === 2)
  assert.equal(trials.length, 2)
  assert.equal(comparisons.length, 2)
  const primary = await project('青桐一组')
  await call('send', { conversationId: primary, agentId, text: meeting.text })
  const one = await pending(primary)
  assert.ok(one.taskId)
  assert.equal(one.actorId, agentId)
  assert.equal(trials.length, 2)
  await call('mcp.market.respond', { id: one.id, accept: true, always: true })
  const submitted = await until(s => s.projects.find(p => p.conversationId === primary)?.tasks.some(task =>
    task.id === one.taskId && task.status === 'submitted' && task.text === meeting.result))
  assert.equal(enabled(submitted, primary), true)
  assert.ok(submitted.skills.some(s => s.scopeId === primary && s.agentId === agentId && s.status === '已启用'))
  const separate = await project('青桐二组')
  await call('send', { conversationId: separate, agentId, text: meeting.text })
  const two = await pending(separate)
  assert.equal(two.actorId, agentId)
  assert.equal(two.recommended, one.recommended)
  const denied = await call('mcp.market.respond', { id: two.id, accept: false })
  assert.equal(enabled(denied.data, separate), false)
  assert.equal((denied.result as McpRequest).status, 'rejected')
  const final = await until(s => s.projects.find(p => p.conversationId === separate)?.tasks.some(task =>
    task.id === two.taskId && task.status === 'submitted' && task.text === unavailable))
  assert.equal(final.skills.some(s => s.scopeId === separate), false)
  assert.equal(trials.length, 3)
  assert.equal(comparisons.length, 4)
  assert.ok(notices.at(-2)!.includes(meeting.item.instructions))
  assert.ok(!notices.at(-1)!.includes(meeting.item.instructions))
  assert.doesNotMatch(JSON.stringify([...trials, ...comparisons]), /青桐|小南|样机清单/)
  for (const packet of [...trials, ...comparisons]) assert.equal(packet.tools?.length ?? 0, 0)
  for (const { item } of [meeting, weekly]) {
    assert.ok(trials.every(p => !p.messages.some(m => m.content.includes(item.expected))))
    assert.ok(notices.every(text => !text.includes(item.sample) && !text.includes(item.expected)))
  }
  const history = (await call('system.history', { role: 'experience' })).result as SystemRoleHistory
  assert.equal(history.entries.filter(r => r.kind === 'model' && r.status === 'succeeded' && r.model === 'verifier').length, 3)
})

test('精选技能试跑未通过时原会话收到失败通知，保留草稿并且不给执行者步骤', { timeout: 30_000 }, async t => {
  const { call, until, pending, agentId, conversationId, gate, trials, notices, control } = await setup(t)
  control.pass = false
  gate.resolve()
  await call('send', { conversationId, text: meeting.text })
  const request = await pending(conversationId)
  await call('mcp.market.respond', { id: request.id, accept: true })
  const failed = await until(s => s.messages.some(m => m.text === unavailable && m.agentId === agentId))
  assert.equal(failed.mcpRequests!.find(r => r.id === request.id)?.status, 'failed')
  assert.equal(failed.skills.length, 1)
  assert.equal(failed.skills[0].status, '试跑未通过')
  assert.equal(failed.skills[0].activeRevision, undefined)
  assert.equal(trials.length, 1)
  assert.match(notices[0], /试跑.*失败/)
  assert.ok(!notices[0].includes(meeting.item.instructions))
})

test('项目试跑中暂停任务会取消安装，迟到的正确答案不能启用技能', { timeout: 40_000 }, async t => {
  const { call, until, pending, agentId, project, gate, trialSignals, notices } = await setup(t)
  const conversationId = await project('青桐暂停验证')
  await call('send', { conversationId, agentId, text: meeting.text })
  const request = await pending(conversationId)
  assert.ok(request.taskId)
  await call('mcp.market.respond', { id: request.id, accept: true })
  await until(s => trialSignals.length === 1 && s.skills.some(row => row.status === '试跑中'))
  await call('project.pause', { conversationId, taskId: request.taskId })
  await until(s => s.mcpRequests?.some(r => r.id === request.id && r.status === 'cancelled'))
  assert.equal(trialSignals[0].aborted, true)
  gate.resolve()
  const state = await until(s => s.skills[0]?.status !== '试跑中')
  assert.equal(state.skills[0].activeRevision, undefined)
  assert.equal(state.mcpRequests!.find(r => r.id === request.id)?.status, 'cancelled')
  assert.equal(state.projects.find(p => p.conversationId === conversationId)?.tasks[0].status, 'paused')
  assert.deepEqual(notices, [])
})
