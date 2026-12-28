import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })
const publish = async (session: Session, ids: string[], revision: number) =>
  (await call(session, 'knowledge.sync.publish', { ids, revision, confirm: true })).data.knowledgeSync!

test('P36 · 共用 SQLite 的旧窗口迟收撤回回执，不得清掉新窗口断线前已确认的其余撤回', {
  timeout: 5_000,
}, async t => {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const home = mkdtempDisposableSync(join(root, 'p36-shared-store-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const committed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let pause = false, lose = false, offline = false
  const start = (window: 'old' | 'new' | 'reader' | 'reopen') => {
    const device = installation(join(home.path, window === 'reader' ? 'reader' : 'writer'), 'embedded')
    const network: Cloud = { ...cloud, call: async (action, input, token) => {
      if (window === 'new' && offline) throw new Error('CLOUD_UNAVAILABLE')
      const result = await cloud.call(action, input, token)
      if (action === 'chat.archiveHistory' && window === 'old' && pause) {
        pause = false
        committed.resolve()
        await release.promise
      }
      if (action === 'chat.archiveHistory' && window === 'new' && lose) {
        offline = true
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return result
    } }
    const session = new Session({ ...device, modelPort: {
      fetch: async () => assert.fail('不应调用模型'),
    } }, network)
    cleanup.defer(() => session.close())
    return session
  }
  const old = start('old'), second = start('new'), reader = start('reader')
  const user = { username: '双窗口撤回', password: randomUUID() }
  const registration = await call(old, 'register', user)
  const { recoveryKey } = registration.result as { recoveryKey: string }
  const login = async (session: Session) => {
    await call(session, 'login', user)
    return (await call(session, 'unlock', { recoveryKey })).data
  }
  const books = []
  for (const title of '甲乙丙丁') {
    const { id } = (await call(old, 'knowledge.add', { title, text: title + '的正文' })).result as { id: string }
    books.push({ id, title })
  }
  const ids = books.map(book => book.id)
  const first = await publish(old, ids.slice(0, 2), 0)
  const initial = await publish(old, ids, first.revision)
  assert.ok(initial.revision > first.revision)
  const same = await login(second)
  assert.equal(same.session!.deviceId, registration.data.session!.deviceId)
  assert.deepEqual(same.knowledgeSync, initial)
  assert.deepEqual((await login(reader)).knowledgeSync!.received, books)
  const read = async (id: string) => (await call(reader, 'knowledge.sync.read', { id })).result

  // 乙 has already been withdrawn in the cloud. Only its response to the old window is delayed.
  pause = true
  const pending = publish(old, [ids[0], ids[2], ids[3]], initial.revision)
  try {
    await Promise.race([committed.promise, pending.then(() => assert.fail('未暂停在乙的回执'))])
    const seen = (await call(second, 'knowledge.search', { query: '正文' })).data.knowledgeSync!
    assert.deepEqual(seen.sharedIds, [ids[0], ids[2], ids[3]])
    assert.ok(seen.revision > initial.revision)
    lose = true
    await assert.rejects(publish(second, [ids[0]], seen.revision), /核对回执/)
    await assert.rejects(read(ids[1]), /已撤回/)
    await assert.rejects(read(ids[2]), /已撤回/)
    assert.deepEqual(await read(ids[3]), { title: '丁', text: '丁的正文' })
  } finally {
    release.resolve()
    // A reported revision conflict is also valid. The later durable decision must survive either outcome.
    await pending.catch(error => assert.match(String(error), /已变化/))
  }
  await second.close()
  await old.close()
  const resumed = start('reopen')
  const restored = await login(resumed)
  const checked = (await call(resumed, 'knowledge.search', { query: '正文' })).data.knowledgeSync!
  assert.deepEqual(checked, restored.knowledgeSync)
  assert.equal(checked.pending, false)
  const received = (await call(reader, 'state')).data.knowledgeSync!.received
  assert.deepEqual({ sharedIds: checked.sharedIds, received }, { sharedIds: [ids[0]], received: [books[0]] })
  assert.deepEqual(await read(ids[0]), { title: '甲', text: '甲的正文' })
  for (const id of ids.slice(1)) await assert.rejects(read(id), /已撤回/)
})
