import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SyncClient, type Call, type PlainMessage } from '../src/app/sync/index.ts'
import { createCloud, createCloudClient, listenCloud, type CloudListener } from '../src/cloud/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('a missed group wake recovers from the old cursor on reconnect to a reopened cloud, without a new send',
  { timeout: 30_000 }, async t => {
    const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-wake-'))
    const path = join(dir.path, 'cloud.sqlite')
    let store = new SqliteStore(path)
    const cloud = createCloud(store)
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let block = false
    let office: CloudListener | undefined, remote: CloudListener | undefined
    let stop: (() => void) | undefined
    const devices: SyncClient[] = []
    t.after(async () => {
      stop?.()
      release.resolve()
      await Promise.all([office?.close(), remote?.close()])
      for (const device of devices) device.expire()
      store.close()
      dir.remove()
    })

    // Disconnect one listener independently of the writers and the database.
    office = await listenCloud(cloud, { port: 0 })
    remote = await listenCloud({
      ...cloud,
      async authenticate(token) {
        const session = await cloud.authenticate(token)
        if (block) {
          held.resolve()
          await release.promise
        }
        return session
      },
    }, { port: 0 })
    const local = createCloudClient(office.url)
    const network = createCloudClient(remote.url, { reconnectMaxMs: 50 })
    const after: unknown[] = []
    async function device(username: string, call: Call = local.call) {
      const client = new SyncClient({
        call, deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
      })
      devices.push(client)
      await client.register(username, randomUUID())
      return client
    }
    const owner = await device('主编'), writer = await device('作者'), manual = await device('校对')
    const reader = await device('审阅', (action, input, token) => {
      if (action === 'chat.messages') after.push(input.after)
      return network.call(action, input, token)
    })
    const members = [writer, manual, reader]
    for (const member of members) {
      const { id } = await owner.call<{ id: string }>('chat.request', { username: member.session.username })
      await member.call('chat.respond', { requestId: id, accept: true })
    }
    const { id } = await owner.call<ConversationView>('chat.create', {
      kind: 'group', title: '合稿', memberIds: members.map(member => member.session.accountId),
    })

    // Only watch callbacks may start the reader's HTTP catch-up. The manual
    // device has no subscription and serves as a separate explicit-pull control.
    let pulled = Promise.withResolvers<PlainMessage[]>()
    let wakes = 0
    stop = network.watch(reader.session.token, () => {
      wakes++
      pulled.resolve(reader.sync(id))
    }, () => pulled.reject(new Error('unexpected session expiry')))
    const expected: PlainMessage[] = []
    async function expectPull(count: number) {
      assert.deepEqual(await pulled.promise, expected)
      assert.equal(wakes, count)
      assert.equal(reader.cursor(id), expected.length)
      pulled = Promise.withResolvers<PlainMessage[]>()
    }
    await expectPull(1)
    expected.push(await owner.send(id, '开篇'))
    await expectPull(2)
    assert.deepEqual(await manual.sync(id), expected)
    const cursor = reader.cursor(id)
    assert.equal(cursor, 1)

    // Hold the actual WS recheck while both writers commit. Close the
    // connection before its coalesced notification can reach the reader.
    block = true
    expected.push(await writer.send(id, '修订开始'))
    await held.promise
    for (let round = 1; round <= 4; round++) {
      const pair = await Promise.all([owner.send(id, '甲' + round), writer.send(id, '乙' + round)])
      expected.push(...pair.sort((a, b) => a.seq - b.seq))
    }
    assert.ok(expected.every((row, i) => row.status === 'sent' && row.seq === i + 1))
    assert.equal(new Set(expected.map(row => row.id)).size, expected.length)
    await remote.close()
    release.resolve()
    assert.equal((await owner.call<ConversationView>('chat.room', { conversationId: id })).lastSeq, expected.length)
    assert.equal(wakes, 2)
    assert.equal(reader.cursor(id), cursor)
    assert.deepEqual(after, [0])

    // The old feed and store are both gone. Reuse only the file and ports.
    await office.close()
    store.close()
    store = new SqliteStore(path)
    const reopened = createCloud(store)
    office = await listenCloud(reopened, { port: Number(new URL(office.url).port) })
    remote = await listenCloud(reopened, { port: Number(new URL(remote.url).port) })
    await expectPull(3)
    assert.deepEqual(after, [0, cursor])
    assert.equal(manual.cursor(id), cursor)
    assert.deepEqual(await manual.sync(id), expected)
    assert.deepEqual(await manual.sync(id), expected)

    const caughtUp = expected.length
    expected.push(await writer.send(id, '续稿'))
    await expectPull(4)
    assert.deepEqual(after, [0, cursor, caughtUp])
    for (const member of [owner, writer, manual]) {
      assert.deepEqual(await member.sync(id), expected)
      assert.equal(member.cursor(id), expected.length)
    }
  })
