import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type SyncOptions } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { protocol } from '../src/host/knowledge-sync/catalog.ts'
import { KnowledgeSync } from '../src/host/knowledge-sync/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const publish = (sync: KnowledgeSync, ids: string[]) =>
  sync.command('knowledge.sync.publish', { ids, revision: sync.view().revision, confirm: true })

async function delayedReceipt(t: TestContext, recovering: boolean, withdrawAgain: boolean) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const home = mkdtempDisposableSync(join(root, 'p36-shared-regrant-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const device = { deviceId: randomUUID(), masterKey: randomBytes(32),
    openStore: (id: string) => SqliteStore.forAccount(join(home.path, 'accounts'), id) }
  const start = (options: SyncOptions) => {
    const client = new SyncClient(options)
    cleanup.defer(() => client.expire())
    return client
  }
  const committed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let pause = false
  const writer = () => {
    const link = { offline: false, cutAfterReceipt: false }
    const client = start({ ...device, call: async (...args) => {
      if (link.offline) throw new Error('CLOUD_UNAVAILABLE')
      const result = await cloud.call(...args)
      if (args[0] === 'chat.archiveHistory') {
        if (link.cutAfterReceipt) link.offline = true
        if (pause) {
          pause = false
          committed.resolve()
          await release.promise
        }
      }
      return result
    } })
    return { client, link }
  }
  const old = writer(), second = writer()
  const password = randomUUID()
  const account = await old.client.register('双窗口重新授权', password)
  const scopeId = account.accountId
  const attach = (client: SyncClient, books = new KnowledgeManager(client.store, {
    authorize: (_, ref) => ref.scopeId === scopeId,
  })) => {
    const sync = new KnowledgeSync(client, books)
    cleanup.defer(() => sync.close())
    return sync
  }
  const login = async (client: SyncClient) => {
    await client.login(account.username, password)
    await client.unlockHistory(account.recoveryKey!)
    return attach(client)
  }
  const books = new KnowledgeManager(old.client.store, { authorize: (_, ref) => ref.scopeId === scopeId })
  const ids: string[] = []
  for (const title of '甲乙丙') {
    const sourceId = randomUUID()
    await books.submitSource({ scopeId, sourceId, sourceRev: '1', title, text: title + '正文', operationId: randomUUID() })
    ids.push(sourceId)
  }
  const [keep, first, again] = ids
  const original = attach(old.client, books)
  await publish(original, ids)
  const initial = original.view()
  const current = await login(second.client)
  assert.notEqual(old.client.store, second.client.store)
  assert.equal(old.client.session.deviceId, second.client.session.deviceId)
  await current.refresh()
  assert.deepEqual(current.view(), initial)
  const observer = start({
    deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(), call: cloud.call,
  })
  const reader = await login(observer)
  const read = (id: string) => reader.command('knowledge.sync.read', { id })
  const text = { title: '丙', text: '丙正文' }
  assert.deepEqual(await read(again), text)

  // Disconnect after 乙 succeeds, before savePrivate can stage an envelope for 丙.
  const interrupt = async (sync: KnowledgeSync, window: typeof old) => {
    window.link.cutAfterReceipt = true
    await assert.rejects(publish(sync, [keep]), /CLOUD_UNAVAILABLE/)
    assert.equal(window.link.offline, true)
    await assert.rejects(read(first), /已撤回/)
    assert.deepEqual(await read(again), text)
  }
  if (recovering) {
    await interrupt(original, old)
    old.link.offline = old.link.cutAfterReceipt = false
  }
  pause = true
  const pending = recovering ? original.refresh() : publish(original, [keep, first])
  let renewedGrant: number
  try {
    await Promise.race([committed.promise, pending.then(() => assert.fail('未暂停在丙的旧回执'))])
    await assert.rejects(read(again), /已撤回/)
    await current.refresh()
    assert.deepEqual(current.view().sharedIds, recovering ? [keep] : [keep, first])
    await publish(current, ids)
    renewedGrant = current.view().revision
    assert.ok(renewedGrant > initial.revision)
    assert.deepEqual(await read(again), text)
    if (withdrawAgain) await interrupt(current, second)
  } finally {
    release.resolve()
    await pending.catch(error => assert.match(String(error), /已变化/))
  }

  original.close()
  current.close()
  old.client.expire()
  second.client.expire()
  const reopened = await login(writer().client)
  await reopened.refresh()
  await reopened.refresh()
  const final = await observer.syncPrivate()
  const revocations = final.map(row => row.data as { action: string, id: string })
    .filter(event => event.action === 'revoke' && event.id === again)
  const grants = withdrawAgain ? [initial.revision, renewedGrant] : [initial.revision]
  assert.deepEqual(revocations, grants.map(grant => ({ type: protocol, scopeId, action: 'revoke', id: again, grant })))
  const expected = withdrawAgain ? [keep] : ids
  assert.deepEqual(reopened.view().sharedIds, expected)
  assert.equal(reopened.view().pending, false)
  await reader.refresh(final)
  assert.deepEqual(reader.view().received.map(row => row.id), expected)
  if (withdrawAgain) await assert.rejects(read(again), /已撤回/)
  else assert.deepEqual(await read(again), text)
}

for (const recovering of [false, true]) {
  const action = recovering ? '补撤' : '撤回'
  for (const withdrawAgain of [false, true]) {
    const outcome = withdrawAgain ? '须保留同一资料新授权的撤回待办' : '不得撤掉同一资料的新授权'
    test('P36 · 共用 SQLite 的旧窗口迟收' + action + '回执，' + outcome,
      { timeout: 10_000 }, t => delayedReceipt(t, recovering, withdrawAgain))
  }
}
