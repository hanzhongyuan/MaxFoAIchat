import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { AgentTemplates } from '../src/host/agent-templates.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { defaultAgents, templateRevision, type DefaultAgent } from '../src/shared/agent-templates.ts'

const bucket = 'app.agent-template-catalog'
function catalog(templates: readonly DefaultAgent[]) {
  return { revision: templateRevision(templates), templates }
}
const builtin = catalog(defaultAgents)
const first = catalog([{ ...defaultAgents[0], name: '云端甲' }, defaultAgents[1]])
const second = catalog([{ ...defaultAgents[0], name: '云端乙' }])

function database(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  return store
}

test('目录按账号持久化，离线重建时读取完整快照，云端可明确回退到内置版本', async t => {
  const store = database(t)
  const sent: string[] = []
  const open = (account: string, response = builtin) => new AgentTemplates(store, account, async revision => {
    sent.push(revision)
    return response
  })
  const a = open('a', first)
  assert.equal(a.currentRevision(), builtin.revision)
  assert.equal(await a.refresh(builtin.revision), false)
  assert.equal(await a.refresh(first.revision), true)
  assert.equal(await a.refresh(first.revision), false)
  assert.deepEqual(store.get(bucket, 'a'), first)
  const b = open('b', second)
  assert.deepEqual(b.list(), defaultAgents)
  assert.equal(await b.refresh(second.revision), true)
  const restored = open('a')
  assert.deepEqual(restored.list(), first.templates)
  assert.deepEqual(restored.get(first.templates[0].id), first.templates[0])
  assert.equal(restored.get(defaultAgents[2].id), undefined)
  assert.ok(Object.isFrozen(restored.list()) && restored.list().every(Object.isFrozen))
  assert.deepEqual(sent, [builtin.revision, builtin.revision])
  assert.equal(await restored.refresh(builtin.revision), true)
  assert.deepEqual(sent, [builtin.revision, builtin.revision, first.revision])
  assert.deepEqual(open('a').list(), defaultAgents)
  assert.deepEqual(open('b').list(), second.templates)
})

test('本地快照内容与摘要不符时回退至内置目录，之后可重新下载', async t => {
  const store = database(t)
  store.set(bucket, 'a', { ...first, templates: second.templates })
  const host = new AgentTemplates(store, 'a', async () => first)
  assert.equal(host.currentRevision(), builtin.revision)
  assert.deepEqual(host.list(), defaultAgents)
  assert.equal(await host.refresh(first.revision), true)
  assert.deepEqual(store.get(bucket, 'a'), first)
})

test('同一摘要只下载一次，新版本先落库后旧响应不能覆盖它', async t => {
  const store = database(t)
  const slow = Promise.withResolvers<unknown>()
  let calls = 0
  const host = new AgentTemplates(store, 'a', async () => ++calls === 1 ? slow.promise : second)
  const pending = host.refresh(first.revision)
  assert.equal(host.refresh(first.revision), pending)
  await Promise.resolve()
  assert.equal(host.refresh(first.revision), pending)
  assert.equal(calls, 1)
  assert.equal(await host.refresh(second.revision), true)
  slow.resolve(first)
  assert.equal(await pending, false)
  assert.equal(calls, 2)
  assert.equal(host.currentRevision(), second.revision)
  assert.deepEqual(store.get(bucket, 'a'), second)
})

test('摘要缺失、非法或恢复到当前版本时，作废正在下载的旧目录', async t => {
  const store = database(t)
  for (const revision of [undefined, '', 'x'.repeat(64), 'a'.repeat(63), builtin.revision]) {
    const slow = Promise.withResolvers<unknown>()
    let calls = 0
    const host = new AgentTemplates(store, 'a', async () => {
      calls++
      return slow.promise
    })
    const pending = host.refresh(first.revision)
    await Promise.resolve()
    const invalidated = host.refresh(revision)
    slow.resolve(first)
    assert.equal(await invalidated, false)
    assert.equal(await pending, false)
    assert.equal(calls, 1)
    assert.equal(host.currentRevision(), builtin.revision)
    assert.equal(store.get(bucket, 'a'), undefined)
  }
})

test('同一摘要失效后再请求，早先的响应不能提前写入或取消新请求', async t => {
  const store = database(t)
  const old = Promise.withResolvers<unknown>(), next = Promise.withResolvers<unknown>()
  let calls = 0
  const host = new AgentTemplates(store, 'a', async () => ++calls === 1 ? old.promise : next.promise)
  const stale = host.refresh(first.revision)
  await Promise.resolve()
  assert.equal(await host.refresh(builtin.revision), false)
  const active = host.refresh(first.revision)
  old.resolve(first)
  assert.equal(await stale, false)
  assert.equal(store.get(bucket, 'a'), undefined)
  assert.equal(host.refresh(first.revision), active)
  next.resolve(first)
  assert.equal(await active, true)
  assert.equal(calls, 2)
  assert.deepEqual(store.get(bucket, 'a'), first)
})

test('摘要正确也必须校验每一项，缺项、畸形内容和版本不符都保留上次完整目录', async t => {
  const store = database(t)
  store.set(bucket, 'a', first)
  const item = second.templates[0]
  const extra = { ...item, model: 'unexpected' }
  const invalid = [
    catalog([]), catalog([item, item]), catalog([extra]),
    catalog(Array.from({ length: 129 }, (_, i) => ({ ...item, id: 'agent-' + i }))),
    ...[
      { id: 'Upper' }, { id: 'a'.repeat(49) }, { name: ' \t' }, { name: '名'.repeat(65) },
      { role: '职'.repeat(129) }, { description: '文'.repeat(513) }, { instructions: '字'.repeat(8001) },
      { name: '坏\u0000值' }, { role: '坏\ud800值' },
    ].map(change => catalog([{ ...item, ...change }])),
  ]
  const cases: [string, unknown][] = invalid.map(response => [response.revision, response])
  for (const response of [null, {}, builtin, { revision: second.revision }, { ...second, templates: [null] },
    { ...second, templates: [{ ...item, name: '内容与摘要不符' }] }]) {
    cases.push([second.revision, response])
  }
  for (const [revision, response] of cases) {
    // 每个样本独立加载，避免同一摘要的失败退避掩盖校验缺陷。
    const host = new AgentTemplates(store, 'a', async () => response)
    assert.equal(await host.refresh(revision), false, revision)
    assert.equal(host.currentRevision(), first.revision)
    assert.deepEqual(host.list(), first.templates)
    assert.deepEqual(store.get(bucket, 'a'), first)
  }
})

test('网络失败或响应不完整后按摘要退避 30 秒，到期才重新下载', async t => {
  const store = database(t)
  let now = Date.now(), calls = 0
  t.mock.method(Date, 'now', () => now)
  const host = new AgentTemplates(store, 'a', async () => {
    if (++calls === 1) throw new Error('offline')
    return calls === 2 ? { revision: first.revision } : first
  })
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(await host.refresh(first.revision), false)
    now += 29_999
    assert.equal(await host.refresh(first.revision), false)
    assert.equal(calls, attempt)
    assert.equal(host.currentRevision(), builtin.revision)
    now++
  }
  assert.equal(await host.refresh(first.revision), true)
  assert.equal(calls, 3)
  assert.deepEqual(store.get(bucket, 'a'), first)
})

test('甲退避期间允许下载乙，最新通知回到甲时乙的迟到响应也必须作废', async t => {
  const store = database(t)
  const slow = Promise.withResolvers<unknown>()
  let calls = 0
  const host = new AgentTemplates(store, 'a', async () => ++calls === 1 ? null : slow.promise)
  assert.equal(await host.refresh(first.revision), false)
  const pending = host.refresh(second.revision)
  await Promise.resolve()
  assert.equal(calls, 2)
  const backoff = host.refresh(first.revision)
  slow.resolve(second)
  assert.equal(await backoff, false)
  assert.equal(calls, 2)
  assert.equal(await pending, false)
  assert.equal(host.currentRevision(), builtin.revision)
  assert.equal(store.get(bucket, 'a'), undefined)
})

test('SQLite 保存失败时不向调用方发布未持久化的目录', async t => {
  const store = database(t)
  store.set(bucket, 'a', first)
  const host = new AgentTemplates(store, 'a', async () => second)
  store.close()
  assert.equal(await host.refresh(second.revision), false)
  assert.equal(host.currentRevision(), first.revision)
  assert.deepEqual(host.list(), first.templates)
})
