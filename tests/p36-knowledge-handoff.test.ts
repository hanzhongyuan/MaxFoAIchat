import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { KnowledgeManager, type Permission } from '../src/harness/knowledge/index.ts'
import { installation } from '../src/host/config.ts'
import { KnowledgeSync } from '../src/host/knowledge-sync/index.ts'
import { protocol, type Change } from '../src/host/knowledge-sync/catalog.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })
const add = async (session: Session, title: string, text: string) =>
  ((await call(session, 'knowledge.add', { title, text })).result as { id: string }).id
const publish = async (session: Session, ids: string[], revision: number) =>
  (await call(session, 'knowledge.sync.publish', { ids, revision, confirm: true })).data.knowledgeSync!
const read = async (session: Session, id: string) =>
  (await call(session, 'knowledge.sync.read', { id })).result
const refresh = async (session: Session) =>
  (await call(session, 'knowledge.search', { query: '核对' })).data.knowledgeSync!

function fixture(t: TestContext) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const home = mkdtempDisposableSync(join(root, 'p36-private-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const traffic: { action: string, input: Input }[] = []
  const offline = new Set<string>()
  const loseReceipt = new Set<string>()
  let modelCalls = 0
  const device = (name: string) => installation(join(home.path, name), 'embedded')
  const start = (name: string) => {
    const network: Cloud = { ...cloud, call: async (action, input, token) => {
      if (offline.has(name)) throw new Error('CLOUD_UNAVAILABLE')
      if (action === 'chat.archiveHistory' || action.startsWith('files.')) traffic.push({ action, input })
      const result = await cloud.call(action, input, token)
      if (action === 'chat.archiveHistory' && loseReceipt.delete(name)) {
        offline.add(name)
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return result
    } }
    const session = new Session({ ...device(name), modelPort: { fetch: async () => {
      modelCalls++
      throw new Error('不得调用远程模型')
    } } }, network)
    cleanup.defer(() => session.close())
    return session
  }
  const user = { username: '知识交接', password: randomUUID() }
  const login = async (session: Session, recoveryKey: string) => {
    await call(session, 'login', user)
    return (await call(session, 'unlock', { recoveryKey })).data
  }
  const pair = async () => {
    const writer = start('author'), reader = start('copy')
    const first = await call(writer, 'register', user)
    const { recoveryKey } = first.result as { recoveryKey: string }
    await login(reader, recoveryKey)
    return { writer, reader, scopeId: first.data.session!.accountId, recoveryKey }
  }
  const raw = (name: string) => {
    const { deviceId, master } = device(name)
    const client = new SyncClient({
      deviceId, masterKey: master, call: cloud.call, openStore: () => new SqliteStore(),
    })
    cleanup.defer(() => client.expire())
    return client
  }
  return { start, login, pair, user, traffic, offline, loseReceipt, raw, modelCalls: () => modelCalls }
}

test('P36 · 两台工作台只同步所选标题与正文，保留各自本机资料、私有记忆和账号隔离', async t => {
  const f = fixture(t)
  const { writer, reader, scopeId, recoveryKey } = await f.pair()
  const title = '跨端核对文档'
  const text = '# 第一章\r\n甲表核对。\r\n## 第二章\n保留空行。\n\n'
  const a = await add(writer, title, text)
  const b = await add(writer, '不分享的同机资料', '未选中的专属内容。')
  const local = await add(reader, title, '仅限接收机的记录。')
  assert.equal((await refresh(reader)).role, 'off')
  await assert.rejects(call(writer, 'knowledge.sync.publish', { ids: [a], revision: 0 }), /明确确认/)
  await assert.rejects(publish(writer, [a, local], 0), /清单已变化/)
  assert.equal(f.traffic.length, 0)
  const shared = await publish(writer, [a], 0)
  assert.equal(shared.role, 'writer')
  assert.deepEqual(shared.sharedIds, [a])
  assert.equal(shared.pending, false)
  assert.equal(f.traffic.length, 3)
  for (const { action, input } of f.traffic) {
    assert.equal(action, 'chat.archiveHistory')
    assert.equal(typeof input.ciphertext, 'string')
    assert.doesNotMatch(JSON.stringify(input), /跨端核对文档|专属内容|保留空行/)
    assert.equal(input.attachmentIds, undefined)
  }
  await call(writer, 'memory.save', { scopeId, text: '本账号记忆仍可单独同步' })
  const state = (await call(reader, 'knowledge.search', { query: '甲表核对' })).data
  assert.deepEqual(state.knowledge.map(row => row.id), [local])
  assert.deepEqual(state.memories.map(row => row.text), ['本账号记忆仍可单独同步'])
  assert.deepEqual(state.knowledgeSync!.received, [{ id: a, title }])
  assert.equal(state.knowledgeSync!.role, 'reader')
  assert.deepEqual(await read(reader, a), { title, text })
  await assert.rejects(read(reader, b), /尚未送达/)
  await assert.rejects(publish(reader, [local], shared.revision), /首次启用同步的设备/)
  await assert.rejects(publish(writer, [a, b], 0), /已变化/)
  await call(reader, 'logout')
  assert.equal((await call(reader, 'register', { username: '另一个账号', password: randomUUID() })).data.knowledgeSync!.role, 'off')
  await assert.rejects(read(reader, a), /尚未送达/)
  await call(reader, 'logout')
  assert.deepEqual((await f.login(reader, recoveryKey)).knowledgeSync!.received, [{ id: a, title }])
  await call(writer, 'knowledge.remove', { id: a })
  await assert.rejects(read(reader, a), /已撤回/)
  assert.deepEqual((await refresh(reader)).received, [])
  assert.equal(f.modelCalls(), 0)
})

test('P36 · 正文三页，首片后重登，第二份先撤回，新批发布后旧页仍停用', { timeout: 45_000 }, async t => {
  const f = fixture(t)
  const pair = await f.pair()
  const { writer, recoveryKey } = pair
  let reader = pair.reader
  const ids: string[] = []
  for (const label of '甲乙丙') ids.push(await add(writer, label, '核对' + label + '。'))
  const initial = await publish(writer, ids, 0)
  const original = ids.map((id, i) => ({ id, title: '甲乙丙'[i] }))
  assert.deepEqual((await refresh(reader)).received, original)
  const second = f.start('author')
  await f.login(second, recoveryKey)
  const long = '段落用于核对。'.repeat(6800)
  const fourth = await add(writer, '丁', long)
  const fifth = await add(writer, '戊', '新批内容。')
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const save = SyncClient.prototype.savePrivate
  const pages: number[] = []
  t.mock.method(SyncClient.prototype, 'savePrivate', async function (
    this: SyncClient, id: string, text: string, data?: unknown,
  ) {
    const event = data as (Change & { type: string }) | undefined
    if (event?.type === protocol && event.action === 'part' && event.id === fourth) {
      pages.push(event.index)
      if (event.index === 1) { arrived.resolve(); await release.promise }
    }
    return save.call(this, id, text, data)
  })
  const job = publish(writer, [...ids, fourth], initial.revision)
  try {
    await Promise.race([arrived.promise, job.then(() => assert.fail('未暂停于正文第二片'))])
    const partial = await refresh(reader)
    assert.equal(partial.pending, true)
    assert.deepEqual(partial.received, original)
    f.offline.add('copy')
    await assert.rejects(read(reader, ids[0]), /联网|协作服务/)
    f.offline.clear()
    await reader.close()
    reader = f.start('copy')
    assert.deepEqual((await f.login(reader, recoveryKey)).knowledgeSync!.received, original)
    const removed = (await call(second, 'knowledge.remove', { id: ids[1] })).data.knowledgeSync!
    await assert.rejects(read(reader, ids[1]), /已撤回/)
    assert.deepEqual((await refresh(reader)).received, [original[0], original[2]])
    const next = await publish(second, [ids[0], ids[2], fifth], removed.revision)
    assert.equal(next.pending, false)
    assert.deepEqual(await read(reader, fifth), { title: '戊', text: '新批内容。' })
  } finally {
    release.resolve()
    await assert.rejects(job, /已变化/)
  }
  assert.deepEqual(pages, [0, 1])
  await assert.rejects(read(reader, fourth), /尚未送达/)
  await assert.rejects(read(reader, ids[1]), /已撤回/)
  assert.deepEqual(await read(reader, ids[2]), { title: '丙', text: '核对丙。' })
  const current = await refresh(second)
  await publish(second, [ids[0], ids[2], fifth, fourth], current.revision)
  assert.deepEqual(pages.slice(-3), [0, 1, 2])
  assert.deepEqual(await read(reader, fourth), { title: '丁', text: long })
})

test('P36 · 写端局部恢复不能推断删除，明确撤权在重建同步组件后仍补发', async t => {
  const f = fixture(t)
  const client = f.raw('writer')
  const { accountId: scopeId } = await client.register(f.user.username, f.user.password)
  let denied: Permission | undefined
  const source = new KnowledgeManager(client.store, {
    authorize: (action, ref) => ref.scopeId === scopeId && action !== denied,
  })
  const first = { scopeId, sourceId: randomUUID(), sourceRev: '1' }
  const next = { ...first, sourceId: randomUUID() }
  await source.submitSource({ ...first, title: '甲', text: '保留甲。', operationId: randomUUID() })
  await source.submitSource({ ...next, title: '乙', text: '保留乙。', operationId: randomUUID() })
  const writer = new KnowledgeSync(client, source)
  const ids = [first.sourceId, next.sourceId]
  const input = { ids, revision: 0, confirm: true }
  for (denied of ['handoff', 'retain', 'evidence', 'read'] as const) {
    assert.throws(() => source.exportText(first))
    await assert.rejects(writer.command('knowledge.sync.publish', input))
    assert.deepEqual(await client.syncPrivate(), [])
  }
  denied = undefined
  await writer.command('knowledge.sync.publish', input)
  const seen = writer.view()
  const before = await client.syncPrivate()
  const text = before.flatMap(message => {
    const event = message.data as Change
    return event.action === 'part' ? [JSON.parse(Buffer.from(event.bytes, 'base64').toString())] : []
  })
  assert.deepEqual(text, [{ title: '甲', text: '保留甲。' }, { title: '乙', text: '保留乙。' }])
  writer.close()
  assert.equal(source.syncPage({
    scopeId, batchId: 'partial-restore', revision: 1, total: 1, index: 1, entries: [first],
  }), 'complete')
  assert.equal(source.isRemoved(next), false)
  assert.throws(() => source.exportText(next))
  const resumed = new KnowledgeSync(client, source)
  await resumed.refresh()
  assert.deepEqual(resumed.view(), { ...seen, pending: true })
  await assert.rejects(resumed.command('knowledge.sync.publish', {
    ids: [first.sourceId], revision: seen.revision, confirm: true,
  }), /暂时缺失/)
  assert.deepEqual(await client.syncPrivate(), before)
  source.invalidate({ ...next, operationId: randomUUID(), reason: 'revoked' })
  assert.equal(source.isRemoved(next), true)
  resumed.close()
  const afterCrash = new KnowledgeSync(client, source)
  await afterCrash.refresh()
  await afterCrash.refresh()
  assert.deepEqual(afterCrash.view().sharedIds, [first.sourceId])
  assert.equal(afterCrash.view().pending, false)
  const messages = await client.syncPrivate()
  assert.equal(messages.length, before.length + 1)
  assert.equal((messages.at(-1)!.data as Change).action, 'revoke')
})

test('P36 · 两端同时首次确认只采纳先到设备，其他设备自报身份与旧授权重放都不能改写', async t => {
  const f = fixture(t)
  const late = f.raw('late'), first = f.raw('first')
  const account = await late.register(f.user.username, f.user.password)
  await first.login(f.user.username, f.user.password)
  await first.unlockHistory(account.recoveryKey!)
  const scopeId = account.accountId
  const sender = async (client: SyncClient, title: string) => {
    const knowledge = new KnowledgeManager(client.store, { authorize: (_, ref) => ref.scopeId === scopeId })
    const sourceId = randomUUID()
    await knowledge.submitSource({ scopeId, sourceId, sourceRev: '1', title, text: title + '正文。', operationId: sourceId })
    const sync = new KnowledgeSync(client, knowledge)
    return {
      sync, sourceId, publish: (ids = [sourceId]) => sync.command('knowledge.sync.publish', {
        ids, confirm: true, revision: sync.view().revision,
      }),
    }
  }
  const a = await sender(late, '后到')
  const b = await sender(first, '先到')
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const save = late.savePrivate
  t.mock.method(late, 'savePrivate', async function (this: SyncClient, id: string, label: string, data?: unknown) {
    if ((data as Change)?.action === 'claim') { entered.resolve(); await release.promise }
    return save.call(this, id, label, data)
  })
  const attempt = a.publish()
  try {
    await Promise.race([entered.promise, attempt.then(() => assert.fail('缺少首次确认'))])
    await b.publish()
  } finally {
    release.resolve()
    await assert.rejects(attempt, /首次启用同步的设备/)
  }
  const rows = await late.syncPrivate()
  assert.deepEqual(rows.filter(row => row.senderDeviceId === late.session.deviceId)
    .map(row => (row.data as Change).action), ['claim'])
  const grant = b.sync.view().revision
  const fake = {
    type: protocol, action: 'revoke', scopeId, id: b.sourceId, grant, base: grant,
    senderDeviceId: first.session.deviceId,
  }
  await late.savePrivate(randomUUID(), '其他设备普通归档', fake)
  const original = { title: '先到', text: '先到正文。' }
  const read = () => a.sync.command('knowledge.sync.read', { id: b.sourceId })
  assert.deepEqual(await read(), original)
  await b.publish([])
  await assert.rejects(read(), /已撤回/)
  await b.publish()
  assert.deepEqual(await read(), original)
  const revoked = (await first.syncPrivate()).find(row =>
    row.senderDeviceId === first.session.deviceId && (row.data as Change).action === 'revoke')!
  await first.savePrivate(randomUUID(), revoked.text, revoked.data)
  assert.deepEqual(await read(), original)
})

test('P36 · 接收端离线时隐藏标题和正文，撤回回执丢失后重登不重复发送', async t => {
  const f = fixture(t)
  const { writer, reader, recoveryKey } = await f.pair()
  const id = await add(writer, '核对资料', '停用后不得回读。')
  await publish(writer, [id], 0)
  assert.deepEqual(await read(reader, id), { title: '核对资料', text: '停用后不得回读。' })
  f.offline.add('copy')
  await assert.rejects(read(reader, id), /联网|协作服务/)
  const offline = (await call(reader, 'state')).data
  assert.equal(offline.online, false)
  assert.equal(offline.knowledgeSync!.pending, true)
  assert.deepEqual(offline.knowledgeSync!.received, [])
  f.offline.clear()
  f.loseReceipt.add('author')
  const removed = (await call(writer, 'knowledge.remove', { id })).data
  assert.equal(removed.online, false)
  assert.equal(removed.knowledge.length, 0)
  assert.equal(removed.knowledgeSync!.pending, true)
  await assert.rejects(read(reader, id), /已撤回/)
  await writer.close()
  f.offline.clear()
  const restarted = f.start('author')
  const restored = (await f.login(restarted, recoveryKey)).knowledgeSync!
  assert.equal(restored.role, 'writer')
  assert.deepEqual(restored.sharedIds, [])
  assert.equal(restored.pending, false)
  assert.deepEqual((await refresh(reader)).received, [])
  assert.equal(f.traffic.length, 4)
})

test('P36 · 清单三页，第二页复用的乙单独撤回，旧页抵达新批后不恢复乙', { timeout: 30_000 }, async t => {
  const f = fixture(t)
  const { writer, reader, recoveryKey } = await f.pair()
  const ids: string[] = []
  for (const label of '甲乙丙丁戊') ids.push(await add(writer, label, label + '表原文。'))
  const [a, b, c, d, e] = ids
  const initial = await publish(writer, [a, b, c], 0)
  const titles = async () => (await refresh(reader)).received.map(row => row.title).sort()
  assert.deepEqual(await titles(), ['甲', '乙', '丙'].sort())
  const second = f.start('author')
  await f.login(second, recoveryKey)
  const save = SyncClient.prototype.savePrivate
  const waiting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const sent: string[][] = []
  t.mock.method(SyncClient.prototype, 'savePrivate', async function (
    this: SyncClient, id: string, text: string, data?: unknown,
  ) {
    const page = data as (Change & { type: string }) | undefined
    if (page?.type === protocol && page.action === 'keep' && page.ids.includes(b)) {
      waiting.resolve()
      await release.promise
    }
    const result = await save.call(this, id, text, data)
    if (page?.type === protocol) {
      if (page.action === 'keep') sent.push(page.ids)
      if (page.action === 'part') sent.push([page.id])
    }
    return result
  })
  // New D, retained A/B/C and new E use three actual history messages.
  const old = publish(writer, [d, a, b, c, e], initial.revision)
  try {
    await Promise.race([waiting.promise, old.then(() => assert.fail('未到达清单第二页'))])
    assert.deepEqual(sent, [[d]])
    assert.equal((await refresh(reader)).pending, true)
    assert.deepEqual(await titles(), ['甲', '乙', '丙'].sort())
    await assert.rejects(read(reader, d), /尚未送达/)
    const removed = (await call(second, 'knowledge.remove', { id: b })).data.knowledgeSync!
    await assert.rejects(read(reader, b), /已撤回/)
    assert.deepEqual(await titles(), ['甲', '丙'].sort())
    await publish(second, [d, a, c, e], removed.revision)
    assert.deepEqual(sent, [[d], [d], [a, c], [e]])
    assert.deepEqual(await titles(), ['甲', '丙', '丁', '戊'].sort())
  } finally {
    release.resolve()
    await assert.rejects(old, /已变化/)
  }
  assert.deepEqual(sent.at(-1), [a, b, c])
  assert.equal((await refresh(reader)).pending, false)
  assert.deepEqual(await titles(), ['甲', '丙', '丁', '戊'].sort())
  await assert.rejects(read(reader, b), /已撤回/)
})
