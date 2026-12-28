import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { SystemRoleDetail, SystemRoleHistory } from '../src/shared/system-roles.ts'

type Status = { enabled: boolean; available: boolean; pending: number }
const status = async (session: Session) => (await session.call('system.feedback.status', {})).result as Status
const history = async (session: Session, role = 'chat') => (await session.call('system.history', { role })).result as SystemRoleHistory
const detail = async (session: Session, id: string, role = 'chat') =>
  (await session.call('system.detail', { role, id })).result as SystemRoleDetail

async function until(condition: () => Promise<boolean>, message: string) {
  const deadline = performance.now() + 15_000
  do {
    if (await condition()) return
    await delay(20)
  } while (performance.now() < deadline)
  assert.fail(message)
}

test('改进反馈只提交本机同意后产生的脱敏记录，查看历史和换设备不读回，停用后仍保留本机详情',
  { timeout: 60_000 }, async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'role-feedback-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const samples = () => db.list<Input>('cloud.feedback.samples.v1')
  const feedback: { device: string; action: string; input: Input; receipt?: unknown }[] = []
  const sessions: Session[] = []
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('测试不应连接外网') })
  t.after(async () => {
    try { for (const session of sessions) await session.close() }
    finally { db.close(); dir.remove() }
    assert.equal(outbound.mock.callCount(), 0)
  })
  const before = { question: '改进参与前，请核实仓库进度。', answer: '仓库清点尚未结束。' }
  const active = { question: '请列出样机联调前的检查项。\n联系 qa-fixture@example.invalid',
    answer: '先检查电源和网络，再启动联调。\n复核电话 00000000123' }
  const after = { question: '停止参与后，请核实包装进度。', answer: '包装清单已经核对。' }
  const turns = [before, active, after]
  const endpoint = 'http://127.0.0.1:11434/v1'
  const model = { provider: 'local', endpoint, model: 'fixture-private-model', effort: 'medium', roles: ['chat'] }
  let modelCalls = 0
  function start(device: string) {
    const config = installation(join(realpathSync.native(dir.path), device), 'remote', randomBytes(32).toString('base64'))
    config.requireModelSetup = true
    config.modelPort = { fetch: async (url, init) => {
      assert.equal(String(url), endpoint + '/chat/completions')
      const packet = JSON.parse(String(init?.body))
      const turn = turns[modelCalls++]
      assert.equal(packet.model, model.model)
      assert.ok(packet.messages.at(-1).content.includes(turn.question))
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: turn.answer } }] })
    } }
    // Observe the real write and acknowledgement without retaining authentication data.
    const network: Cloud = { ...cloud, call: async (action, input, token) => {
      if (!action.startsWith('feedback.')) return cloud.call(action, input, token)
      const row = { device, action, input: structuredClone(input), receipt: undefined as unknown }
      feedback.push(row)
      row.receipt = await cloud.call(action, input, token)
      return row.receipt
    } }
    const session = new Session(config, network)
    sessions.push(session)
    return session
  }
  const credentials = { username: '本机反馈联调', password: randomUUID() }
  const owner = start('original')
  const registration = await owner.call('register', credentials)
  const { recoveryKey } = registration.result as { recoveryKey: string }
  const { accountId, deviceId } = registration.data.session!
  await owner.call('model.configure', { model })
  const { data } = await owner.call('agent.create', { requestId: randomUUID(), name: '小林', role: '资料整理',
    profile: { instructions: '联调专用内部工作说明。' } })
  const conversationId = data.activeId!
  const agentId = data.conversations.find(c => c.id === conversationId)!.agentIds[0]
  const send = async (turn: typeof active) => {
    await owner.call('send', { requestId: randomUUID(), conversationId, text: turn.question })
    await until(async () => (await owner.call('state', {})).data.messages.some(m =>
      m.agentId === agentId && m.text === turn.answer), '未收到本轮实际答复')
    const { entries } = await history(owner)
    assert.ok(entries.every(entry => !('demand' in entry) && !('response' in entry)))
    const result = await detail(owner, entries[0].id)
    assert.deepEqual([result.entry.status, result.demand, result.response], ['succeeded', turn.question, turn.answer])
    return result
  }
  const disabled = { enabled: false, available: true, pending: 0 }
  assert.deepEqual(await status(owner), disabled)
  const previous = await send(before)
  assert.equal(feedback.length, 0)
  assert.deepEqual(samples(), [])
  const enabled = { ...disabled, enabled: true }
  assert.deepEqual((await owner.call('system.feedback.set', { enabled: true })).result, enabled)
  // Consent excludes calls started within the same millisecond.
  const enabledAt = Date.now()
  while (Date.now() <= enabledAt) await delay(1)
  assert.equal(feedback.length, 0)
  const current = await send(active)
  await until(async () => samples().length === 1 && (await status(owner)).pending === 0, '未收到服务端写入回执')
  const event = feedback[0]
  const { entry } = current
  const expected = { role: 'chat', kind: 'model', operation: entry.operation, version: entry.version, status: 'succeeded',
    durationMs: entry.endedAt! - entry.startedAt,
    demand: '请列出样机联调前的检查项。\n[已隐去]', response: '先检查电源和网络，再启动联调。\n[已隐去]' }
  assert.equal(event.device, 'original')
  assert.equal(event.action, 'feedback.submit')
  assert.notEqual(event.input.id, entry.id)
  assert.deepEqual(event.input, { id: event.input.id, ...expected })
  assert.deepEqual(event.receipt, { ok: true })
  const [sample] = samples()
  assert.match(String(sample.receivedOn), /^\d{4}-\d{2}-\d{2}$/)
  assert.deepEqual(sample, { ...expected, receivedOn: sample.receivedOn })
  const wire = JSON.stringify([event.input, sample])
  for (const privateText of [accountId, deviceId, agentId, conversationId, credentials.username, previous.entry.id,
    previous.demand!, previous.response!, entry.id, model.model, endpoint, '联调专用内部工作说明', 'qa-fixture', '00000000123']) {
    assert.ok(!wire.includes(privateText))
  }
  assert.deepEqual(await detail(owner, entry.id), current)
  assert.deepEqual(await detail(owner, previous.entry.id), previous)
  assert.equal((await history(owner)).entries.length, 2)
  // A local tool installation also reports its visible fields, without a model request.
  await owner.call('mcp.market.install', { id: 'world-clock', actorId: agentId })
  await until(async () => samples().length === 2 && (await status(owner)).pending === 0, '未记录本机工具调用')
  const tool = await detail(owner, (await history(owner, 'tools')).entries[0].id, 'tools')
  const installed = samples().find(row => row.role === 'tools')!
  assert.equal(installed.kind, 'local')
  assert.match(tool.demand!, /世界时钟/)
  assert.match(tool.response!, /已验证/)
  assert.deepEqual([installed.demand, installed.response], [tool.demand, tool.response])
  const committed = samples()
  const second = start('replacement')
  assert.equal((await second.call('login', credentials)).data.session!.locked, true)
  await assert.rejects(history(second))
  await assert.rejects(detail(second, entry.id))
  await second.call('unlock', { recoveryKey })
  const configured = await second.call('model.configure', { model })
  assert.equal(configured.data.session!.accountId, accountId)
  assert.notEqual(configured.data.session!.deviceId, deviceId)
  assert.deepEqual(await status(second), disabled)
  assert.deepEqual((await history(second)).entries, [])
  assert.deepEqual((await history(second, 'tools')).entries, [])
  await assert.rejects(detail(second, entry.id))
  await assert.rejects(detail(second, String(event.input.id)))
  assert.deepEqual(await status(owner), enabled)
  assert.deepEqual((await owner.call('system.feedback.set', { enabled: false })).result, disabled)
  await send(after)
  assert.deepEqual(await status(owner), disabled)
  assert.equal((await history(owner)).entries.length, 3)
  assert.equal(modelCalls, 3)
  assert.deepEqual(feedback.map(item => [item.device, item.action]), [
    ['original', 'feedback.submit'], ['original', 'feedback.submit'],
  ])
  assert.deepEqual(samples(), committed)
})
