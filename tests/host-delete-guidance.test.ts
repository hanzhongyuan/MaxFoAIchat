import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { MemoryManager } from '../src/harness/memory/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext, local: boolean) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-t67-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const model = t.mock.fn(async () => Response.json({
    choices: [{ message: { role: 'assistant', content: '本机模型收到普通问题' }, finish_reason: 'stop' }],
  }))
  config.modelPort = { fetch: model }
  const session = new Session(config, createCloud(db))
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const { data } = await session.call('register', { username: 'editor', password: randomUUID() })
  if (local) {
    const settings = data.settings!
    await session.call('settings.save', { settings: { ...settings,
      model: { ...settings.model, provider: 'local', model: 't67-test', roles: ['chat'] } } })
  }
  const saved = await session.call('memory.save', {
    requestId: randomUUID(), scopeId: data.session!.accountId, text: '月报使用中文',
  })
  const memory = saved.data.memories[0]
  assert.ok(memory.confirmed)
  const agent = await session.call('agent.create', {
    requestId: randomUUID(), templateId: 'assistant', name: '小程', role: '通用助手',
  })
  const conversationId = agent.data.activeId!
  const agentId = agent.data.agents[0].id
  const history = async () => (await session.call('memory.history', { id: memory.id })).result
  async function ask(text: string) {
    const input = { requestId: randomUUID(), conversationId, text }
    const sent = await session.call('send', input)
    const original = sent.data.messages.find(m => m.mine && m.text === text)
    assert.ok(original)
    const deadline = Date.now() + 12_000
    do {
      const { data } = await session.call('state', {})
      const reply = data.messages.find(m => m.agentId === agentId && m.replyTo === original.id && m.status === 'sent')
      if (reply) return { reply, data }
      await delay(30)
    } while (Date.now() < deadline)
    assert.fail('没有收到关联原请求的正式答复')
  }
  return { ask, history, memory, model }
}

// U37 and kernel §17 reserve deletion for a human reviewing its impact in the menu.
// SettingsPanel.vue and MemoryPanel.vue provide the actual labels used below.
for (const local of [false, true]) {
  test('T67 · ' + (local ? '本机模型' : '演示模式') + '下聊天要求永久删除记忆只返回菜单指引', async t => {
    const { ask, history, memory, model } = await fixture(t, local)
    if (local) {
      assert.equal((await ask('请帮我核对本月报告')).reply.text, '本机模型收到普通问题')
      assert.equal(model.mock.callCount(), 1)
    }
    const before = await history()
    const requests = t.mock.method(MemoryManager.prototype, 'requestDelete')
    const { reply, data } = await ask('请永久删除记忆“月报使用中文”')
    assert.equal(requests.mock.callCount(), 0)
    assert.deepEqual(data.memories, [memory])
    assert.deepEqual(await history(), before)
    assert.match(reply.text, /设置[\s\S]*长期记忆[\s\S]*删除[\s\S]*确认删除/)
    assert.match(reply.text, /影响/)
    assert.doesNotMatch(reply.text, /已(?:经)?(?:永久)?删除|月报使用中文/)
    assert.equal(model.mock.callCount(), local ? 1 : 0)
  })
}
