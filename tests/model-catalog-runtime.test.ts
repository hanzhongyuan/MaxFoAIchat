import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, ModelSettings, SkillDetail } from '../src/shared/api.ts'
import type { ModelAssignments, ModelProfile } from '../src/shared/model-catalog.ts'

const primary: ModelSettings = {
  provider: 'api', endpoint: 'https://models.invalid/v1', model: 'writer', effort: 'medium', roles: ['chat'],
}
const fact = '本月核对了七份报告。'
const preference = '我喜欢简洁的月报'
const draft = {
  name: '编号去重', description: '找出表格中的重复编号', instructions: '只列出重复项。',
  sample: 'R31,M20,R31', expected: '重复项 R31',
}
const user = () => ({ username: 'test-' + randomUUID(), password: randomUUID() })
const profile = (name: string): Omit<ModelProfile, 'id'> => ({
  provider: primary.provider, endpoint: primary.endpoint, model: primary.model, effort: 'low', name,
})

function catalog(data: AppState) {
  assert.ok(data.modelCatalog)
  return data.modelCatalog
}

function fixture(t: TestContext, rejectedKey?: number) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'model-routing-'))
  const device = join(realpathSync.native(dir.path), 'desktop')
  const vault = randomBytes(32).toString('base64')
  const db = new SqliteStore()
  const service = createCloud(db)
  const keys = Array.from({ length: 5 }, () => randomUUID())
  const leaked = (value: unknown) => keys.some(key => JSON.stringify(value)?.includes(key))
  const requests: { endpoint: string, key: number | null, model: string, effort?: string }[] = []
  let sentToCloud = false
  const cloud: Cloud = {
    ...service,
    async call(action, input, token) {
      if (leaked(input)) sentToCloud = true
      return service.call(action, input, token)
    },
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const transport: typeof fetch = async (url, init) => {
    const auth = new Headers(init?.headers).get('authorization')
    // Assertions use anonymous key indices, including -1 for an unknown header.
    const key = auth === null ? null : keys.findIndex(value => auth === 'Bearer ' + value)
    const { model, messages, reasoning_effort: effort } = JSON.parse(String(init?.body))
    assert.equal(leaked([String(url), init?.body]), false)
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    requests.push({ endpoint: String(url), key, model, effort })
    if (key === rejectedKey) return Response.json({ error: { code: 'model_unavailable' } }, { status: 403 })
    const input = messages.at(-1).content
    const content = model === 'reader' ? JSON.stringify(JSON.parse(input).chapter
      ? [{ quote: fact, start: 0 }] : { links: [], gaps: [] })
      : model === 'memory' ? JSON.stringify({ claims: [{ quote: preference, topic: '月报', kind: 'preference' }] })
      : input === draft.sample ? draft.expected : '已核对 ' + requests.length
    return Response.json({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  }
  function open() {
    return new Session({ ...installation(device, 'remote', vault), requireModelSetup: true,
      modelPort: { fetch: transport } }, cloud)
  }
  let session = open()
  t.after(async () => {
    try {
      await session.close()
      db.close()
      assert.equal(network.mock.callCount(), 0)
      assert.equal(sentToCloud, false)
      for (const file of readdirSync(dir.path, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue
        const bytes = readFileSync(join(file.parentPath, file.name))
        assert.equal(keys.some(key => bytes.includes(key)), false, '本机文件中不应含明文密钥')
      }
    } finally { dir.remove() }
  })
  async function call(action: string, input: Input = {}) {
    const response = await session.call(action, input)
    assert.equal(leaked(response), false, '模型密钥不应出现在窗口回包中')
    return response
  }
  async function configure(key: number) {
    const { data } = await call('model.configure', { model: primary, apiKey: keys[key] })
    const { profiles, assignments } = catalog(data)
    assert.equal(profiles.length, 1)
    assert.equal(assignments.chat?.profileId, profiles[0].id)
    return profiles[0].id
  }
  async function add(entry: Omit<ModelProfile, 'id'>, key?: number) {
    const { revision } = catalog((await call('state')).data)
    const { data } = await call('model.save', { revision, profile: entry, ...(key !== undefined && { apiKey: keys[key] }) })
    const saved = catalog(data).profiles.find(item => item.name === entry.name)
    assert.ok(saved)
    return saved.id
  }
  async function assign(assignments: ModelAssignments) {
    const { revision } = catalog((await call('state')).data)
    await call('model.assign', { revision, assignments })
  }
  async function chat() {
    const { data } = await call('agent.create', { name: '小程' + requests.length, role: '校对', requestId: randomUUID() })
    const conversationId = data.activeId
    const agentId = data.conversations.find(room => room.id === conversationId)?.agentIds[0]
    assert.ok(agentId)
    const reply = '已核对 ' + (requests.length + 1)
    let { data: state } = await call('send', { conversationId, text: preference, requestId: randomUUID() })
    const deadline = Date.now() + 10_000
    do {
      if (state.messages.some(m => m.agentId === agentId && m.text === reply)) {
        const message = state.messages.find(m => m.mine && m.text === preference)
        assert.ok(message)
        return { conversationId, messageId: message.id, scopeId: state.session!.accountId, agentId }
      }
      if (state.notice) throw new Error(state.notice)
      await delay(25)
      state = (await call('state')).data
    } while (Date.now() < deadline)
    assert.fail('未收到已授权对话模型的答复')
  }
  async function restart() {
    await session.close()
    session = open()
  }
  return { requests, call, chat, configure, add, assign, restart }
}

test('多模型实调 · 同地址同名模型按岗位隔离密钥，另一个 API 负责精读，本机免密模型负责记忆', async t => {
  const { call, configure, requests, add, assign, chat } = fixture(t)
  await call('register', user())
  const main = await configure(0)
  const planner = await add(profile('规划专用'), 1)
  const reader = { ...profile('资料核对'), endpoint: 'https://knowledge.invalid/deploy/v1', model: 'reader' }
  const knowledge = await add(reader, 2)
  const local = { ...profile('本机提炼'), provider: 'local' as const, endpoint: 'http://127.0.0.1:11434/v1', model: 'memory' }
  const memory = await add(local)
  await add(profile('未分配的备用模型'), 3)
  await assign({
    chat: { profileId: main }, planning: { profileId: planner, effort: 'high' },
    knowledge: { profileId: knowledge, effort: 'default' }, memory: { profileId: memory },
  })
  assert.equal(requests.length, 0)
  const { agentId, scopeId, conversationId, messageId } = await chat()
  const saved = await call('skill.save', { agentId, scopeId, ...draft, requestId: randomUUID() })
  const { id, revision } = saved.result as SkillDetail
  const activated = await call('skill.trial', { id, revision, requestId: randomUUID() })
  assert.equal(activated.data.skills[0].activeRevision, revision)
  const extracted = await call('memory.extract', { scopeId, conversationId, messageId })
  assert.ok(extracted.data.memories.some(m => !m.confirmed && m.text === preference))
  await call('knowledge.add', { title: '月度进度', text: fact, requestId: randomUUID() })
  const results = await call('knowledge.search', { query: '七份报告' })
  assert.ok(Array.isArray(results.result) && results.result.some(item => item.text === fact))

  const writer = { endpoint: primary.endpoint + '/chat/completions', model: primary.model }
  const extract = { endpoint: local.endpoint + '/chat/completions', model: local.model, effort: 'low', key: null }
  const read = { endpoint: reader.endpoint + '/chat/completions', model: reader.model, effort: undefined, key: 2 }
  assert.deepEqual(requests, [
    { ...writer, key: 0, effort: 'medium' }, { ...writer, key: 1, effort: 'high' },
    extract, extract, read, read, read,
  ])
})

test('重启和切换账号后按本人已选配置调用，同址同名模型不串用其他配置的密钥', async t => {
  const { call, configure, requests, add, assign, chat, restart } = fixture(t)
  const owner = user()
  await call('register', owner)
  const first = await configure(0)
  const second = await add(profile('对话备用'), 1)
  await assign({ chat: { profileId: second, effort: 'high' } })
  await restart()
  const restored = await call('login', owner)
  assert.equal(catalog(restored.data).assignments.chat?.profileId, second)
  const { conversationId, scopeId, messageId } = await chat()
  await assert.rejects(call('memory.extract', { scopeId, conversationId, messageId }), /岗位|记忆模型/)
  assert.equal(requests.length, 1, '未启用记忆岗位时不应借用对话模型')
  assert.equal((await call('logout')).data.modelCatalog, undefined)

  const fresh = await call('register', user())
  assert.equal(fresh.data.modelSetupRequired, true)
  assert.equal(fresh.data.modelCatalog, undefined)
  await configure(4)
  await chat()
  await call('logout')
  const returned = catalog((await call('login', owner)).data)
  assert.equal(returned.profiles.length, 2)
  assert.equal(returned.assignments.chat?.profileId, second)
  await chat()
  await assign({ chat: { profileId: first } })
  await chat()
  assert.deepEqual(requests.map(r => [r.key, r.effort]), [[1, 'high'], [4, 'medium'], [1, 'high'], [0, 'medium']])
})

test('对话服务拒绝请求时不自动改用其他岗位的同址连接，用户明确改选后新对话可用', async t => {
  const { call, configure, requests, add, assign, chat } = fixture(t, 0)
  await call('register', user())
  const main = await configure(0)
  const planner = await add(profile('规划专用'), 1)
  await add(profile('闲置备用'), 2)
  await assign({ chat: { profileId: main }, planning: { profileId: planner } })
  await assert.rejects(chat(), /模型/)
  assert.deepEqual(requests.map(r => r.key), [0])
  assert.equal(catalog((await call('state')).data).assignments.chat?.profileId, main)
  await assign({ chat: { profileId: planner }, planning: { profileId: planner } })
  await chat()
  assert.deepEqual(requests.map(r => r.key), [0, 1])
})
