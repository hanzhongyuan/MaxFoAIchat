import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { defaultAgents as installed } from '../src/app/defaults/index.ts'
import { handleChat, type ChatState } from '../src/cloud/chat/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { defaultAgents, templateRevision } from '../src/shared/agent-templates.ts'

test('模板修订号按展示顺序和五项公开内容计算，忽略属性顺序', () => {
  const revision = templateRevision(defaultAgents)
  assert.match(revision, /^[0-9a-f]{64}$/)
  assert.equal(templateRevision(installed), revision)
  assert.equal(templateRevision(defaultAgents.map(({ id, instructions, role, description, name }) =>
    ({ name, description, instructions, id, role }))), revision)
  assert.notEqual(templateRevision([...defaultAgents].reverse()), revision)
  const [first, ...rest] = defaultAgents
  for (const field of ['id', 'name', 'role', 'description', 'instructions'] as const) {
    assert.notEqual(templateRevision([{ ...first, [field]: first[field] + '修订' }, ...rest]), revision)
  }
})

test('云端只读模板目录与会话状态共享修订号，未更新时不重复下发完整指令', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const cloud = createCloud(store)
  const { token } = await cloud.call('auth.register', {
    username: '模板目录测试', password: randomUUID(), deviceId: randomUUID(),
  }) as { token: string }
  const detail = (input: Record<string, unknown> = {}) => cloud.call('chat.templates', input, token)
  await assert.rejects(cloud.call('chat.templates', {}), /CLOUD_UNAUTHORIZED/)
  const session = await cloud.authenticate(token)
  assert.throws(() => handleChat(store, 'chat.templates', {}, { ...session, trusted: false }),
    /CHAT_DEVICE_FORBIDDEN/)
  const notifications: string[][] = []
  t.after(cloud.subscribe(ids => notifications.push(ids)))
  const state = await cloud.call('chat.state', {}, token) as ChatState
  const revision = templateRevision(defaultAgents)
  assert.equal(state.templateRevision, revision)
  assert.ok(!Object.hasOwn(state, 'templates'))
  const expected = { revision, templates: defaultAgents }
  assert.deepEqual(await detail(), expected)
  assert.deepEqual(await detail({ revision: 'prior' }), expected)
  assert.deepEqual(await detail({ revision }), { revision })
  await assert.rejects(detail({ revision: 123 }), /CHAT_INVALID_INPUT/)
  await assert.rejects(detail({ templates: [] }), /CHAT_INVALID_INPUT/)
  assert.deepEqual(await detail(), expected)
  assert.deepEqual(notifications, [])
  assert.deepEqual(store.list('chat.agents'), [])
})
