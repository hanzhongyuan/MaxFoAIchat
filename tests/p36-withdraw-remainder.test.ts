import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { installation } from '../src/host/config.ts'
import { KnowledgeSync } from '../src/host/knowledge-sync/index.ts'
import { protocol, type Change } from '../src/host/knowledge-sync/catalog.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })

async function reconnect(t: TestContext, cut: 'before-first' | 'before-second-delivery') {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const home = mkdtempDisposableSync(join(root, 'p36-withdraw-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  let offline = false, interrupt = false, attempts = 0
  const network: Cloud = { ...cloud, call: async (action, input, token) => {
    if (interrupt && action === 'chat.archiveHistory' && ++attempts === 2 && cut === 'before-second-delivery') {
      offline = true
    }
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(action, input, token)
  } }
  const start = () => {
    const session = new Session({ ...installation(join(home.path, 'writer'), 'embedded'),
      modelPort: { fetch: async () => assert.fail('清单撤回不应调用模型') },
    }, network)
    cleanup.defer(() => session.close())
    return session
  }
  const writer = start()
  const user = { username: '清单撤回核对', password: randomUUID() }
  const first = await call(writer, 'register', user)
  const { recoveryKey } = first.result as { recoveryKey: string }
  const scopeId = first.data.session!.accountId
  const client = new SyncClient({
    deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
  })
  cleanup.defer(() => client.expire())
  await client.login(user.username, user.password)
  await client.unlockHistory(recoveryKey)
  const reader = new KnowledgeSync(client, new KnowledgeManager(client.store))
  cleanup.defer(() => reader.close())
  const read = (id: string) => reader.command('knowledge.sync.read', { id })
  const add = async (title: string) =>
    ((await call(writer, 'knowledge.add', { title, text: title + '的正文' })).result as { id: string }).id
  const publish = async (ids: string[], revision: number) =>
    (await call(writer, 'knowledge.sync.publish', { ids, revision, confirm: true })).data.knowledgeSync!
  const books = []
  for (const title of '甲乙丙丁') books.push({ id: await add(title), title })
  const initial = await publish(books.map(row => row.id), 0)
  const baseline = await client.syncPrivate()
  await reader.refresh(baseline)
  assert.deepEqual(reader.view().received, books)
  const keep = books[0], extra = await add('戊')
  const expected = books.slice(1).map(({ id }) => ({
    type: protocol, scopeId, action: 'revoke', id, grant: initial.revision,
  }))
  const changes = async () => (await client.syncPrivate()).slice(baseline.length).map(row => row.data)

  // Cut before savePrivate opens the private room, leaving no staged envelope for the first revocation.
  if (cut === 'before-first') {
    const save = SyncClient.prototype.savePrivate
    t.mock.method(SyncClient.prototype, 'savePrivate', async function (
      this: SyncClient, id: string, text: string, data?: unknown,
    ) {
      const event = data as (Change & { type: string }) | undefined
      if (interrupt && event?.type === protocol && event.action === 'revoke') offline = true
      return save.call(this, id, text, data)
    })
  }
  interrupt = true
  await assert.rejects(publish([keep.id, extra], initial.revision), /协作服务|核对回执/)
  assert.equal(offline, true)
  assert.equal(attempts, cut === 'before-first' ? 0 : 2)
  assert.deepEqual(await changes(), expected.slice(0, cut === 'before-first' ? 0 : 1))
  await writer.close()
  interrupt = offline = false
  const resumed = start()
  await call(resumed, 'login', user)
  const restored = (await call(resumed, 'unlock', { recoveryKey })).data
  assert.equal(restored.online, true)
  assert.deepEqual(await changes(), expected)
  assert.deepEqual(restored.knowledgeSync!.sharedIds, [keep.id])
  assert.equal(restored.knowledgeSync!.pending, false)
  assert.ok(restored.knowledge.some(row => row.id === extra))
  await reader.refresh()
  assert.deepEqual(reader.view().received, [keep])
  assert.deepEqual(await read(keep.id), { title: '甲', text: '甲的正文' })
  for (const { id } of books.slice(1)) await assert.rejects(read(id), /已撤回/)
  await assert.rejects(read(extra), /尚未送达/)
  for (let pass = 0; pass < 2; pass++) {
    const state = (await call(resumed, 'knowledge.search', { query: '正文' })).data
    assert.equal(state.online, true)
    assert.deepEqual(state.knowledgeSync, restored.knowledgeSync)
    assert.deepEqual(await changes(), expected)
  }
}

test('P36 · 保留甲并选中戊，第二笔撤回送达前断网，重登只补撤丙丁且刷新不重复', t =>
  reconnect(t, 'before-second-delivery'))

test('P36 · 保留甲并选中戊，首笔撤回发送前断网，重登只补撤乙丙丁且刷新不重复', t =>
  reconnect(t, 'before-first'))
