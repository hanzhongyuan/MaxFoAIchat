import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { SyncClient, type SendOptions } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { digest } from '../src/host/config.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { MemoryView } from '../src/shared/api.ts'

interface Page {
  action: 'history'
  manifest: string
  count: number
  part: number
  bytes: string
}

const ids = (rows: MemoryView[]) => rows.map(row => row.id).sort()
const library = async (client: SyncClient) => {
  const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
  const lib = new MemoryLibrary(client, rooms)
  const refresh = async () => {
    rooms.update(await client.refresh())
    await lib.refresh()
    return lib.view()
  }
  return { lib, refresh }
}

for (const repeated of [true, false]) {
  const kind = repeated ? '已收到的旧批重复到齐' : '无此记录的旧批首次到齐'
  test('P36 · 新群员等候首份修订基线时，' + kind + '不应丢失待补的修订', { timeout: 45_000 }, async t => {
    const db = new SqliteStore()
    const cloud = createCloud(db)
    const clients: SyncClient[] = []
    const device = () => {
      const client = new SyncClient({
        call: cloud.call, deviceId: randomUUID(), masterKey: randomBytes(32),
        openStore: () => new SqliteStore(),
      })
      clients.push(client)
      return client
    }
    t.after(() => {
      for (const client of clients) client.expire()
      db.close()
    })
    const owner = device(), control = device(), first = device(), reader = device()
    const password = randomUUID()
    const account = await owner.register('清单作者', password)
    await control.login(account.username, password)
    await control.unlockHistory(account.recoveryKey!)
    for (const [name, client] of [['原群员', first], ['新群员', reader]] as const) {
      await client.register(name, randomUUID())
      const { id } = await owner.call<{ id: string }>('chat.request', { username: name })
      await client.call('chat.respond', { requestId: id, accept: true })
    }
    const { id: scopeId, revision } = await owner.call<ConversationView>('chat.create', {
      kind: 'project', title: '重叠的群记忆历史',
    })
    const source = await library(owner)
    const save = async (letters: string) => {
      const rows: MemoryView[] = []
      for (const letter of letters) {
        const text = letter + '册' + letter.repeat(9200)
        rows.push(await source.lib.command('memory.save', { scopeId, text }) as MemoryView)
      }
      return rows
    }
    const invite = (member: SyncClient, revision: number) => owner.call<ConversationView>('chat.invite', {
      conversationId: scopeId, revision, accountId: member.session.accountId, memoryHistory: true,
    })

    // Capture the actual two-page, three-record history before the target existed.
    const old = await save('甲乙丙')
    const before = await invite(first, revision)
    await source.refresh()
    const archived = (await owner.sync(scopeId)).map(row => row.data as Page)
      .filter(row => row.action === 'history')
    assert.deepEqual(archived.map(row => [row.part, row.count]), [[0, 2], [1, 2]])
    const decoded = Buffer.concat(archived.map(row => Buffer.from(row.bytes, 'base64'))).toString('utf8')
    assert.deepEqual(ids(JSON.parse(decoded)), ids(old))
    const added = await save('丁戊己')
    const target = added[0]
    const updated = { ...target, version: 2, text: '新群员应看到已经确认的第二版' }
    const joined = await invite(reader, before.revision)
    await control.refresh()
    const incoming = await library(reader)
    // Reissue the exact old rows under this membership. These are independent
    // owner sends with fresh operation IDs. A retry of a single clientId would
    // be deduplicated by the service before reaching the receiving library.
    const common = { type: 'maxfo.memory.v1', scopeId, revision: joined.revision }
    const send = async (data: object) => {
      const message = await control.send(scopeId, '群记忆', {
        expectedRevision: joined.revision, data: { ...data, ...common },
      })
      assert.equal(message.status, 'sent')
    }
    const manifest = digest(JSON.stringify([scopeId, joined.revision, decoded]))
    const reissue = async () => {
      for (const row of archived) await send({ ...row, manifest })
      assert.deepEqual(ids(await incoming.refresh()), ids(old))
    }
    if (repeated) await reissue()
    const firstPage = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    const original = owner.send
    const parts: number[] = []
    t.mock.method(owner, 'send', async function (this: SyncClient, room: string, text: string, options: SendOptions = {}) {
      const page = options.data as Page
      if (room === scopeId && page?.action === 'history') {
        assert.equal(page.count, 3)
        assert.notEqual(page.manifest, manifest)
        if (page.part === 1) { firstPage.resolve(); await resume.promise }
        parts.push(page.part)
      }
      return original.call(this, room, text, options)
    })
    const publishing = source.refresh()
    try {
      await Promise.race([firstPage.promise, publishing.then(() => assert.fail('未暂停于三页清单的第二页'))])
      assert.deepEqual(parts, [0])
      const prior = repeated ? ids(old) : []
      assert.deepEqual(ids(await incoming.refresh()), prior)
      await send({ action: 'save', key: randomUUID(), target: target.id, base: 1, text: updated.text })
      assert.deepEqual(ids(await incoming.refresh()), prior)
      await reissue()
    } finally {
      resume.resolve()
      await publishing
    }
    assert.deepEqual(parts, [0, 1, 2])
    assert.deepEqual((await source.refresh()).find(row => row.id === target.id), updated)
    const after = await incoming.refresh()
    assert.deepEqual(ids(after), ids([...old, ...added]))
    incoming.lib.close()
    const reopened = await library(reader)
    const restored = await reopened.refresh()
    const version = (rows: MemoryView[]) => rows.find(row => row.id === target.id)?.version
    assert.deepEqual([version(after), version(restored)], [2, 2])
    assert.deepEqual(await reopened.lib.command('memory.history', { scopeId, id: target.id }), [target, updated])
    assert.equal(reopened.lib.basis(scopeId), source.lib.basis(scopeId))
  })
}
