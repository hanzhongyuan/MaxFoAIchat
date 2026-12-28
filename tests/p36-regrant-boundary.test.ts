import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type SyncOptions } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { KnowledgeSync } from '../src/host/knowledge-sync/index.ts'
import { protocol } from '../src/host/knowledge-sync/catalog.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const publish = (sync: KnowledgeSync, ids: string[], revision: number, confirm = true) =>
  sync.command('knowledge.sync.publish', { ids, revision, confirm })

async function fixture(t: TestContext) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const home = mkdtempDisposableSync(join(root, 'p36-regrant-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const device = { deviceId: randomUUID(), masterKey: randomBytes(32) }
  const openStore = (id: string) => SqliteStore.forAccount(join(home.path, 'accounts'), id)
  const start = (options: SyncOptions) => {
    const client = new SyncClient(options)
    cleanup.defer(() => client.expire())
    return client
  }
  let disconnect = false, offline = false
  const client = start({ ...device, openStore, call: async (...args) => {
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    const result = await cloud.call(...args)
    if (disconnect && args[0] === 'chat.archiveHistory') offline = true
    return result
  } })
  const password = randomUUID()
  const account = await client.register('资料重新授权', password)
  const scopeId = account.accountId
  const login = async (window: SyncClient) => {
    await window.login(account.username, password)
    await window.unlockHistory(account.recoveryKey!)
  }
  const knowledge = (window: SyncClient) =>
    new KnowledgeManager(window.store, { authorize: (_, ref) => ref.scopeId === scopeId })
  const source = knowledge(client)
  const ids: string[] = []
  for (const title of '甲乙丙丁') {
    const sourceId = randomUUID()
    await source.submitSource({ scopeId, sourceId, sourceRev: '1', title, text: title + '正文', operationId: randomUUID() })
    ids.push(sourceId)
  }
  const attach = (window: SyncClient, books: KnowledgeManager) => {
    const sync = new KnowledgeSync(window, books)
    cleanup.defer(() => sync.close())
    return sync
  }
  const writer = attach(client, source)
  await publish(writer, ids, 0)
  const initial = writer.view()
  const observer = start({
    deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(), call: cloud.call,
  })
  await login(observer)
  const reader = attach(observer, knowledge(observer))
  const history = () => observer.syncPrivate()
  await reader.refresh(await history())
  assert.deepEqual(reader.view().received.map(row => row.id), ids)
  const secondWindow = async () => {
    // Share the installation's device proof. Keep a separate local snapshot
    // so this window cannot drain the disconnected window's retry records.
    const second = start({ ...device, call: cloud.call, openStore: id =>
      id === scopeId ? new SqliteStore() : openStore(id) })
    await login(second)
    assert.equal(second.session.deviceId, client.session.deviceId)
    const books = knowledge(second)
    books.importState(source.exportState(scopeId))
    const sync = attach(second, books)
    await sync.refresh()
    assert.deepEqual(sync.view(), initial)
    return sync
  }
  const interrupt = async () => {
    disconnect = true
    await assert.rejects(publish(writer, [ids[0]], initial.revision), /CLOUD_UNAVAILABLE/)
    assert.equal(offline, true)
  }
  const reopen = async () => {
    writer.close()
    client.expire()
    disconnect = offline = false
    await login(client)
    await client.refresh()
    const sync = attach(client, knowledge(client))
    await sync.refresh()
    await sync.refresh()
    return sync.view()
  }
  return { ids, scopeId, writer, reader, initial, history, secondWindow, interrupt, reopen }
}

for (const remainder of [false, true]) {
  const action = remainder ? '仅补撤丁的原授权' : '不再补发撤回'
  test('P36 · 同设备另一窗口撤回并重新授权丙，旧窗口重登' + action, async t => {
    const { ids, scopeId, reader, initial, history, secondWindow, interrupt, reopen } = await fixture(t)
    const [keep, first, again, last] = ids
    const second = await secondWindow()
    const before = await history()
    await interrupt()
    const revoked = (id: string) => ({
      type: protocol, scopeId, action: 'revoke', id, grant: initial.revision,
    })
    assert.deepEqual((await history()).slice(before.length).map(row => row.data), [revoked(first)])
    await second.refresh()
    const retained = remainder ? [keep, last] : [keep]
    await publish(second, retained, second.view().revision)
    assert.deepEqual(second.view().sharedIds, retained)
    await assert.rejects(reader.command('knowledge.sync.read', { id: again }), /已撤回/)
    await publish(second, [...retained, again], second.view().revision)
    const renewed = second.view()
    assert.ok(renewed.revision > initial.revision)
    assert.equal(renewed.pending, false)
    assert.deepEqual(renewed.sharedIds, [...retained, again])
    const checkpoint = await history()
    const restored = await reopen()
    const final = await history()
    assert.deepEqual(final.slice(checkpoint.length).map(row => row.data), remainder ? [revoked(last)] : [])
    assert.deepEqual(restored, {
      ...renewed, sharedIds: [keep, again], revision: remainder ? final.at(-1)!.seq : renewed.revision,
    })
    await reader.refresh(final)
    assert.deepEqual(reader.view().received.map(row => row.id), [keep, again])
    assert.deepEqual(await reader.command('knowledge.sync.read', { id: again }), { title: '丙', text: '丙正文' })
    for (const id of [first, last]) await assert.rejects(reader.command('knowledge.sync.read', { id }), /已撤回/)
  })
}

for (const confirmed of [false, true]) {
  test('P36 · ' + (confirmed ? '过期清单版本' : '未确认清单') + '被拒绝后重登不产生撤回', async t => {
    const { writer, ids, initial, history, reopen } = await fixture(t)
    if (confirmed) await publish(writer, ids.slice(1), initial.revision)
    const current = writer.view()
    const before = await history()
    await assert.rejects(publish(writer, [], initial.revision, confirmed),
      confirmed ? /已变化/ : /明确确认/)
    assert.deepEqual(await reopen(), current)
    assert.deepEqual(await history(), before)
  })
}
