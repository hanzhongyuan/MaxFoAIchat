import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { ModelManager } from '../src/harness/model/index.ts'
import { initialState, installation } from '../src/host/config.ts'
import { PromptBook } from '../src/host/prompts.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, PromptHistory } from '../src/shared/api.ts'

interface Packet {
  model: string
  messages: { role: string, content: string }[]
  tools?: unknown
}

function answer(content: string) {
  return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
}

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'mf-prompt-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  let online = true
  const network: Cloud = { ...cloud, call: async (action, input, token) => {
    if (!online) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(action, input, token)
  } }
  const packets: Packet[] = []
  const replies: ((packet: Packet) => Response | Promise<Response>)[] = []
  config.modelPort = { fetch: async (_, init) => {
    const packet: Packet = JSON.parse(String(init?.body))
    packets.push(packet)
    if (replies.length) return replies.shift()!(packet)
    const prompt = packet.messages[0].content
    if (prompt.includes('仅返回 JSON 对象')) return answer('{"claims":[]}')
    if (prompt.includes('只返回数组')) return answer('[]')
    if (prompt.includes('只返回含 links')) return answer('{"links":[],"gaps":[]}')
    return answer('尚未交付。')
  } }
  const session = new Session(config, network)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const call = (action: string, input: Input = {}) => session.call(action, input)
  const credentials = { username: '提示词编辑', password: randomUUID() }
  const user = (await call('register', credentials)).data
  const defaults = user.settings!
  await call('settings.save', { settings: { ...defaults, retryCount: 0, model: {
    ...defaults.model, provider: 'local', model: 'editor', roles: ['chat','memory','knowledge'],
  } } })
  const save = (id: string, version: number, fields: Input) =>
    call('prompt.save', { interactive: true, id, version, ...fields })
  const history = async (id: string) => {
    const result = await call('prompt.history', { interactive: true, id, requestId: randomUUID() })
    assert.deepEqual(result.data, initialState('embedded'))
    return result.result as PromptHistory
  }
  return { call, save, history, packets, replies, user, credentials, offline: () => { online = false } }
}

test('全局提示词 · 历史仅显示本人启用过的版本，恢复重做试跑且不覆盖历史', async t => {
  const { call, save, history, packets, replies, credentials } = await fixture(t)
  const id = 'framework'
  const original = (await history(id)).versions[0].text
  const text = '新版框架指令，请核对交付状态。'
  await assert.rejects(save(id, 1, { text }), /试跑/)
  replies.push(() => answer('已交付。'))
  await assert.rejects(save(id, 1, { text, trial: true }), /试跑没有通过/)
  await save(id, 1, { text, trial: true })
  assert.deepEqual((await history(id)).versions.map(v => v.version), [3, 1])
  await assert.rejects(save(id, 3, { restoreVersion: 2, trial: true }), /历史/)
  await assert.rejects(save(id, 3, { restoreVersion: 1, text, trial: true }), /历史/)
  await assert.rejects(save(id, 3, { restoreVersion: 1 }), /试跑/)
  await assert.rejects(save(id, 1, { text, trial: true }), /新版本/)
  assert.equal(packets.length, 2)
  await save(id, 3, { restoreVersion: 1, trial: true })
  assert.equal(packets.length, 3)
  assert.equal(packets[2].messages[0].content, original)
  assert.equal(packets[2].tools, undefined)
  const restored = await history(id)
  assert.deepEqual(restored, { id, activeVersion: 4, versions: [
    { version: 4, text: original, restoredFrom: 1 }, { version: 3, text }, { version: 1, text: original },
  ] })
  await assert.rejects(call('prompt.history', { id, interactive: true, accountId: 'other' }))
  await call('logout')
  await assert.rejects(history(id), /登录/)
  await call('register', { username: '另一位编辑', password: randomUUID() })
  assert.deepEqual((await history(id)).versions, [{ version: 1, text: original }])
  await call('logout')
  await call('login', credentials)
  assert.deepEqual(await history(id), restored)
})

test('全局提示词 · 本人可信设备离线读写，试跑仍依赖当前已授权模型，失败保留旧版', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const { call, save, history, packets, replies, offline } = await fixture(t)
  offline()
  t.mock.timers.tick(5_100)
  const { data } = await call('state')
  assert.equal(data.online, false)
  assert.equal(data.canAskOffline, true)
  await save('persona', 1, { text: '尽量使用短句。' })
  await save('persona', 2, { restoreVersion: 1 })
  assert.equal((await history('persona')).activeVersion, 3)
  assert.equal(packets.length, 0)
  const edit = { text: '根据模拟回执判断是否完成。', trial: true }
  replies.push(() => answer('已交付。'))
  await assert.rejects(save('framework', 1, edit), /试跑没有通过/)
  assert.equal((await history('framework')).activeVersion, 1)
  await save('framework', 1, edit)
  assert.equal((await history('framework')).activeVersion, 3)
  assert.deepEqual(packets.map(p => p.model), ['editor', 'editor'])
  t.mock.timers.setTime(Date.now() + 24 * 60 * 60_000)
  await assert.rejects(history('persona'), /可信|登录/)
  await assert.rejects(save('framework', 3, edit), /可信|登录/)
  assert.equal(packets.length, 2)
})

test('全局提示词 · 试跑等待期间已有其他修改，迟到回执不覆盖新版本', async t => {
  const { save, history, replies } = await fixture(t)
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<Response>()
  replies.push(() => { entered.resolve(); return release.promise })
  const saving = save('persona', 1, { text: '尚在试跑的风格。', trial: true })
  await Promise.race([entered.promise, saving.then(() => assert.fail('试跑未调用模型'))])
  try {
    await save('persona', 1, { text: '已经启用的风格。' })
  } finally {
    release.resolve(answer('尚未交付。'))
  }
  await assert.rejects(saving, /变化/)
  const { versions } = await history('persona')
  assert.deepEqual(versions.map(v => v.version), [3, 1])
  assert.equal(versions[0].text, '已经启用的风格。')
})

test('专项提炼 · 只传入记忆与知识的对应材料和岗位，保持原有各轮输出约定', async t => {
  const { call, save, history, packets, user } = await fixture(t)
  await assert.rejects(save('special', 1, { text: 'Authorization: Bearer test-private-value' }), /密钥/)
  await assert.rejects(save('special', 1, { text: '{{privateChat}}' }), /变量/)
  assert.equal((await history('special')).activeVersion, 1)
  await save('special', 1, { text: '专项规则 {{name}} / {{role}} 核对原文单位。' })
  await save('persona', 1, { text: '日常对话专用风格。' })
  const group = await call('create', { kind: 'group', title: '编辑组', requestId: randomUUID() })
  const conversationId = group.data.activeId!
  const text = '我希望月报用千元作单位。'
  await call('send', { conversationId, text: '无关记录不应带出。', requestId: randomUUID() })
  const message = await call('send', { conversationId, text, requestId: randomUUID() })
  const messageId = message.data.messages.find(m => m.mine && m.text === text)!.id
  await call('memory.extract', { scopeId: user.session!.accountId, conversationId, messageId })
  assert.equal(packets.length, 2)
  for (const packet of packets) {
    assert.match(packet.messages[0].content, /第 2 版[\s\S]+专项规则 记忆分析 \/ 记忆分析[\s\S]+仅返回 JSON 对象/)
    assert.equal(JSON.parse(packet.messages.at(-1)!.content).original.text, text)
    assert.doesNotMatch(JSON.stringify(packet), /日常对话专用|无关记录/)
    assert.equal(packet.tools, undefined)
  }
  packets.length = 0
  await call('knowledge.add', { title: '核对规范', text: '季度预算用万元作单位。' })
  assert.ok(packets.length >= 2)
  for (const packet of packets) {
    assert.match(packet.messages[0].content, /第 2 版[\s\S]+专项规则 知识精读 \/ 知识精读[\s\S]+输出纯 JSON/)
    assert.doesNotMatch(JSON.stringify(packet), /日常对话专用|无关记录|我希望月报/)
    assert.equal(packet.tools, undefined)
  }
  packets.length = 0
  const actor = await call('agent.create', { name: '小程', role: '编辑', requestId: randomUUID() })
  await call('send', { conversationId: actor.data.activeId, text: '请写一句问候。', requestId: randomUUID() })
  assert.ok(packets.length > 0)
  assert.match(JSON.stringify(packets), /日常对话专用/)
  assert.doesNotMatch(JSON.stringify(packets), /专项规则|无关记录/)
})

test('专项提炼 · 重登后续读旧资料保留原版，新增资料采用新版', async t => {
  const { call, save, packets, replies, credentials } = await fixture(t)
  await save('special', 1, { text: '重点核对单位。' })
  replies.push(() => answer('{"invalid":true}'))
  const { result } = await call('knowledge.add', { title: '一季度', text: '销售额单位为元。' })
  assert.equal(packets.length, 1)
  assert.match(packets[0].messages[0].content, /重点核对单位/)
  await save('special', 2, { text: '重点核对币种。' })
  await call('logout')
  await call('login', credentials)
  packets.length = 0
  await call('knowledge.resume', { id: (result as { id: string }).id })
  assert.equal(packets.length, 3)
  for (const packet of packets) {
    assert.match(packet.messages[0].content, /第 2 版[\s\S]+重点核对单位/)
    assert.doesNotMatch(packet.messages[0].content, /重点核对币种/)
  }
  packets.length = 0
  await call('knowledge.add', { title: '二季度', text: '销售额单位为美元。' })
  assert.equal(packets.length, 3)
  for (const packet of packets) {
    assert.match(packet.messages[0].content, /第 3 版[\s\S]+重点核对币种/)
    assert.doesNotMatch(packet.messages[0].content, /重点核对单位/)
  }
})

test('专项提炼 · 旧库受限版本隐藏且不能恢复，安全版仍能恢复，错误时不固定提炼版本', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const book = new PromptBook(store, 'editor', () => assert.fail('不应请求模型'), new ModelManager(store))
  const id = 'special'
  const text = 'Authorization: Bearer test-private-value'
  const prior = book.manager.draft({ id, kind: id, purpose: 'chat', text })
  book.manager.activate(id, prior.revision)
  const history = book.history({ id })
  assert.doesNotMatch(JSON.stringify([history, book.list()]), /test-private-value/)
  assert.deepEqual(history.versions[0], { version: 2, text: '', restricted: true })
  assert.throws(() => book.special('memory', 'material'), /密钥/)
  await book.save({ id, version: 2, restoreVersion: 1 })
  await assert.rejects(book.save({ id, version: 3, restoreVersion: 2 }), /历史/)
  assert.match(book.special('memory', 'material'), /第 3 版/)
  await book.save({ id, version: 3, text: '优先核实来源。' })
  assert.match(book.special('memory', 'material'), /第 3 版/)
  assert.match(book.special('knowledge', 'material'), /第 4 版/)
  const oldScene = book.manager.draft({ id: 'scene', kind: 'scene', purpose: 'chat', text })
  book.manager.activate('scene', oldScene.revision)
  const actor = { id: 'reporter', name: '小程', role: '编辑' }
  book.pinTask('report', actor)
  assert.throws(() => book.render('report', actor, true), /受限/)
  const scenes = book.forTask('report', actor).views.find(row => row.id === 'scene')!
  assert.deepEqual(scenes.versions[0], { version: 2, text: '', restricted: true })
  await book.save({ id: 'scene', version: 2, restoreVersion: 1 })
  book.forTask('report', actor, { id: 'scene', version: 3, expectedVersion: 2, confirmed: true, requestId: randomUUID() })
  assert.doesNotMatch(JSON.stringify(book.render('report', actor, true)), /test-private-value/)
})
