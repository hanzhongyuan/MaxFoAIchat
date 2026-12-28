import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAgent } from '../src/app/defaults/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { namespace } from '../src/harness/roles/common.ts'
import { PromptManager, type PromptKind } from '../src/harness/roles/index.ts'
import { installation, settings } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore, type Store } from '../src/kernel/store/index.ts'
import type { Input, ModelSettings } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE

type Packet = { model: string, reasoning_effort?: string, messages: { role: string, content: string }[] }
const model: ModelSettings = {
  provider: 'local', endpoint: 'http://127.0.0.1:1/v1', model: 'base', effort: 'medium',
  roles: ['chat', 'planning'], overrides: {
    chat: { model: 'writer', effort: 'high' }, planning: { model: 'planner', effort: 'low' },
  },
}

function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-upgrade-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const packets: Packet[] = []
  config.modelPort = { fetch: async (_, init) => {
    packets.push(JSON.parse(String(init?.body)))
    return Response.json({ choices: [{ message: { role: 'assistant', content: '核对完毕' }, finish_reason: 'stop' }] })
  } }
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const session = new Session(config, cloud)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const run = async (action: string, input: Input = {}) =>
    (await session.call(action, { requestId: randomUUID(), ...input })).data

  // Model an existing account after partial restoration, not a crash in the atomic installer.
  async function partial(missing: PromptKind, seed: (book: PromptManager, store: Store, accountId: string) => void) {
    const defaults = (await run('register', { username: '完整对照', password: randomUUID() })).prompts
    await run('logout')
    const user = { username: '局部恢复', password: randomUUID() }
    const openStore = (id: string) => SqliteStore.forAccount(join(config.home, 'accounts'), id)
    const client = new SyncClient({ deviceId: config.deviceId, masterKey: config.master, call: cloud.call, openStore })
    try {
      const { accountId } = await client.register(user.username, user.password)
      const store = client.store
      const book = new PromptManager(store, { accountId })
      for (const { id, text } of defaults) {
        if (id === missing) continue
        book.draft({ id, kind: id as PromptKind, purpose: 'chat', text }, 0)
        book.activate(id, 1)
      }
      store.set('app.settings', 'current', { ...settings(store, config, accountId), model })
      seed(book, store, accountId)
      const inspect = (check: (book: PromptManager) => void) => {
        const local = openStore(accountId)
        try { check(new PromptManager(local, { accountId })) } finally { local.close() }
      }
      return { user, defaults, inspect }
    } finally { await client.logout() }
  }
  return { run, partial, packets }
}

test('切换新旧账号并重复登录，内置提示词只安装一次，私聊沿用微调、昵称和岗位模型', async t => {
  const { run, packets } = fixture(t)
  const old = { username: '微调账号', password: randomUUID() }
  const fresh = { username: '新装账号', password: randomUUID() }
  const first = await run('register', old)
  assert.deepEqual(first.prompts.map(p => p.id), ['framework', 'persona', 'agent', 'scene', 'special'])
  assert.ok(first.prompts.every(p => p.version === 1))
  const original = first.prompts.find(p => p.id === 'agent')!
  const text = original.text.replace('你是', '我是')
  assert.notEqual(text, original.text)
  await run('prompt.save', { id: original.id, version: original.version, text })
  await run('settings.save', { settings: { ...first.settings, model } })
  const template = defaultAgent('assistant')!
  const saved = await run('agent.create', { templateId: template.id, role: template.role, name: '小岚' })
  const agent = saved.agents[0]
  assert.equal(agent.name, '小岚')
  assert.equal(agent.templateId, template.id)
  assert.deepEqual(saved.prompts, first.prompts.map(p => p === original ? { ...p, version: 2, text } : p))

  for (let pass = 0; pass < 2; pass++) {
    await run('logout')
    const other = await run(pass === 0 ? 'register' : 'login', fresh)
    assert.notEqual(other.session!.accountId, first.session!.accountId)
    assert.deepEqual(other.templates, first.templates)
    assert.deepEqual(other.prompts, first.prompts)
    assert.deepEqual(other.settings?.model, first.settings?.model)
    assert.deepEqual(other.agents, [])
    await run('logout')
    const restored = await run('login', old)
    assert.equal(restored.session!.accountId, first.session!.accountId)
    assert.deepEqual(restored.templates, first.templates)
    assert.deepEqual(restored.prompts, saved.prompts)
    assert.deepEqual(restored.settings?.model, model)
    assert.deepEqual(restored.agents, [agent])
  }
  assert.equal(packets.length, 0)
  const conversationId = saved.activeId!
  await run('open', { conversationId })
  const sent = await run('send', { conversationId, text: '请核对当前岗位。' })
  const source = sent.messages.find(message => message.mine)!
  const deadline = Date.now() + 10_000
  while (true) {
    const state = await run('state')
    if (state.messages.some(m => m.replyTo === source.id && m.agentId === agent.id &&
      m.text === '核对完毕' && m.status === 'sent')) break
    if (state.notice || Date.now() > deadline) assert.fail(state.notice ?? '等待私聊回执超时')
    await delay(20)
  }
  assert.deepEqual(packets.map(p => [p.model, p.reasoning_effort]), [['writer', 'high']])
  const system = packets[0].messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
  const render = (value: string) => value.replace('{{name}}', agent.name).replace('{{role}}', agent.role)
  assert.equal(system.split(render(text)).length - 1, 1)
  assert.ok(!system.includes(render(original.text)))
  assert.equal(system.split(template.instructions.replace(template.name, agent.name)).length - 1, 1)

  // The next save also detects unseen drafts left behind by either login.
  const next = await run('prompt.save', { id: original.id, version: 2, text: original.text })
  assert.equal(next.prompts.find(p => p.id === original.id)?.version, 3)
})

for (const marked of [true, false]) {
  test('既有库局部恢复 · ' + (marked ? '有' : '无') + '安装标记时仅补整条缺项，保留用户版本与待审草稿', async t => {
    const { run, partial, packets } = fixture(t)
    const custom = '沿用我的措辞。'
    const draft = '待试跑的框架指令。'
    const { user, defaults, inspect } = await partial('agent', (book, store) => {
      if (marked) store.set('app.setup', 'prompts', 1)
      book.draft({ ...book.get('persona'), text: custom }, 1)
      book.activate('persona', 2)
      book.draft({ ...book.get('framework'), text: draft }, 1)
    })
    const expected = defaults.map(p => p.id === 'persona' ? { ...p, text: custom, version: 2 } : p)
    for (let pass = 0; pass < 2; pass++) {
      const state = await run('login', user)
      assert.deepEqual(state.prompts, expected)
      assert.deepEqual(state.settings?.model, model)
      await run('logout')
    }
    inspect(book => {
      assert.equal(book.get('framework', 2).text, draft)
      assert.equal(book.get('framework').revision, 1)
      assert.throws(() => book.get('agent', 2), /Prompt version unavailable/)
    })
    assert.equal(packets.length, 0)
  })
}

for (const dangling of [false, true]) {
  test('既有库局部恢复 · ' + (dangling ? '生效索引指向缺失版本' : '仅有未启用草稿') + '时拒绝自动启用', async t => {
    const { run, partial, packets } = fixture(t)
    const text = '未完成试跑，禁止自动启用。'
    const { user, inspect } = await partial('framework', (book, store, accountId) => {
      store.set('app.setup', 'prompts', 1)
      book.draft({ id: 'framework', kind: 'framework', purpose: 'chat', text }, 0)
      if (dangling) {
        store.set(namespace(accountId, 'prompts', 'heads'), 'framework', { latest: 2, active: 2 })
      }
    })
    await assert.rejects(run('login', user))
    await run('logout')
    inspect(book => {
      assert.equal(book.get('framework', 1).text, text)
      assert.throws(() => book.get('framework'), /Prompt version unavailable/)
      assert.throws(() => book.get('framework', 2), /Prompt version unavailable/)
    })
    assert.equal(packets.length, 0)
  })
}
