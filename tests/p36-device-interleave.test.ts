import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, MemoryView } from '../src/shared/api.ts'

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })
const add = async (session: Session, title: string, text: string) =>
  ((await call(session, 'knowledge.add', { title, text })).result as { id: string }).id
const publish = async (session: Session, ids: string[], revision: number) =>
  (await call(session, 'knowledge.sync.publish', { ids, revision, confirm: true })).data.knowledgeSync!
const read = async (session: Session, id: string) =>
  (await call(session, 'knowledge.sync.read', { id })).result

async function pair(t: TestContext) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const home = mkdtempDisposableSync(join(root, 'p36-devices-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const offline = new Set<string>()
  const loseReceipt = new Set<string>()
  const start = (name: string) => {
    const network: Cloud = { ...cloud, call: async (action, input, token) => {
      if (offline.has(name)) throw new Error('CLOUD_UNAVAILABLE')
      const result = await cloud.call(action, input, token)
      if (action === 'chat.archiveHistory' && loseReceipt.delete(name)) {
        offline.add(name)
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return result
    } }
    const session = new Session({ ...installation(join(home.path, name), 'embedded'),
      modelPort: { fetch: async () => assert.fail('清单同步不应调用模型') },
    }, network)
    cleanup.defer(() => session.close())
    return session
  }
  const writer = start('writer'), reader = start('reader')
  const user = { username: '跨端资料核对', password: randomUUID() }
  const first = await call(writer, 'register', user)
  const { recoveryKey } = first.result as { recoveryKey: string }
  const login = async (session: Session) => {
    await call(session, 'login', user)
    return (await call(session, 'unlock', { recoveryKey })).data
  }
  await login(reader)
  return { writer, reader, scopeId: first.data.session!.accountId, offline, loseReceipt, start, login }
}

test('P36 · 读端离线期间同名资料换版、个人记忆改删，重登只见新版且本机资料独立', async t => {
  const { writer, reader, scopeId, offline, start, login } = await pair(t)
  const title = '装配手册'
  const local = await add(reader, title, '本机校对备注')
  const old = await add(writer, title, '原稿里的旧条款')
  const keep = await add(writer, '目录', '各版本共用的目录')
  await publish(writer, [old, keep], 0)
  const edit = (await call(writer, 'memory.save', { scopeId, text: '一版说明' })).result as MemoryView
  const drop = (await call(reader, 'memory.save', { scopeId, text: '临时提醒' })).result as MemoryView
  assert.deepEqual(await read(reader, old), { title, text: '原稿里的旧条款' })
  offline.add('reader')
  await assert.rejects(read(reader, old), /联网|离线|协作服务/)
  const disconnected = (await call(reader, 'state')).data
  assert.equal(disconnected.online, false)
  assert.deepEqual(disconnected.knowledgeSync!.received, [])
  await reader.close()
  const removed = (await call(writer, 'knowledge.remove', { id: old })).data.knowledgeSync!
  const revised = (await call(writer, 'memory.save', {
    scopeId, id: edit.id, version: edit.version, text: '二版说明',
  })).result as MemoryView
  const next = await add(writer, title, '修订后的新条款')
  const published = await publish(writer, [keep, next], removed.revision)
  await call(writer, 'memory.delete', { scopeId, id: drop.id, version: drop.version })
  offline.delete('reader')
  const resumed = start('reader')
  const restored = await login(resumed)
  assert.deepEqual(restored.knowledgeSync, {
    role: 'reader', revision: published.revision, pending: false, sharedIds: [],
    received: [{ id: keep, title: '目录' }, { id: next, title }],
  })
  assert.deepEqual(restored.memories, [revised])
  assert.deepEqual((await call(resumed, 'memory.history', { scopeId, id: edit.id })).result, [edit, revised])
  await assert.rejects(call(resumed, 'memory.history', { scopeId, id: drop.id }), /记忆版本或权限已变化/)
  assert.deepEqual(restored.knowledge.map(row => row.id), [local])
  await assert.rejects(read(resumed, old), /已撤回/)
  assert.deepEqual(await read(resumed, next), { title, text: '修订后的新条款' })
  assert.deepEqual(await read(resumed, keep), { title: '目录', text: '各版本共用的目录' })
})

test('P36 · 确认全部撤回后首项回执丢失，发布设备重登应继续处理其余已确认的撤回', async t => {
  const { writer, reader, offline, loseReceipt, start, login } = await pair(t)
  const ids: string[] = []
  for (const label of '甲乙丙') ids.push(await add(writer, label, label + '的资料'))
  const shared = await publish(writer, ids, 0)
  assert.deepEqual((await call(reader, 'state')).data.knowledgeSync!.received.map(row => row.id), ids)
  loseReceipt.add('writer')
  await assert.rejects(publish(writer, [], shared.revision), /核对回执/)
  await assert.rejects(read(reader, ids[0]), /已撤回/)
  await writer.close()
  offline.delete('writer')
  const restored = await login(start('writer'))
  const current = (await call(reader, 'state')).data.knowledgeSync!
  const readable = []
  for (const id of ids) {
    try { readable.push(await read(reader, id)) }
    catch (error) { assert.match(String(error), /已撤回/) }
  }
  const { sharedIds, pending } = restored.knowledgeSync!
  assert.deepEqual({ sharedIds, pending, received: current.received, readable },
    { sharedIds: [], pending: false, received: [], readable: [] })
})
