import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type SendOptions } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { McpBridge, type McpOptions, type McpService } from '../src/harness/mcp/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { installation } from '../src/host/config.ts'
import { protocol, type Change } from '../src/host/knowledge-sync/catalog.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, MemoryView } from '../src/shared/api.ts'

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })
const user = (username: string) => ({ username, password: randomUUID() })
const login = async (session: Session, account: ReturnType<typeof user>, recoveryKey: string) => {
  await call(session, 'login', account)
  return (await call(session, 'unlock', { recoveryKey })).data
}
const sorted = (rows: { id: string }[]) => rows.map(row => row.id).sort()

function setup(t: TestContext) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const dir = mkdtempDisposableSync(join(root, 'p36-interleave-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => dir.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const device = (name: string) => installation(join(dir.path, name), 'embedded')
  const offline = new Set<string>()
  const start = (name: string) => {
    const network: Cloud = { ...cloud, call: async (...args) => {
      if (offline.has(name)) throw new Error('CLOUD_UNAVAILABLE')
      return cloud.call(...args)
    } }
    const session = new Session({ ...device(name), modelPort: {
      fetch: async () => assert.fail('清单同步不应调用模型'),
    } }, network)
    cleanup.defer(() => session.close())
    return session
  }
  const controller = async (account: ReturnType<typeof user>, recoveryKey: string) => {
    const { deviceId, master } = device('control')
    const client = new SyncClient({
      deviceId, masterKey: master, call: cloud.call, openStore: () => new SqliteStore(),
    })
    cleanup.defer(() => client.expire())
    await client.login(account.username, account.password)
    await client.unlockHistory(recoveryKey)
    return client
  }
  return { start, controller, device, offline, cleanup }
}

function pause() {
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  return {
    wait: async () => { reached.resolve(); await release.promise },
    resume: release.resolve,
    until: (job: Promise<unknown>) => Promise.race([
      reached.promise, job.then(() => assert.fail('任务已结束，未到达指定页')),
    ]),
  }
}

// Three independent connections share the receiving device's local directory.
// Serve only MCP discovery messages in memory. Never connect to the configured URL.
async function tools(home: string, accountId: string, cleanup: AsyncDisposableStack) {
  const names = Array.from({ length: 96 }, (_, i) => 'report_' + i.toString().padStart(2, '0'))
  const target = names[46]
  const service: McpService = {
    id: 'reports', expectedServer: 'fixture', bindingRef: 'p36',
    transport: { type: 'http', url: 'http://127.0.0.1:8123/mcp' },
    tools: Object.fromEntries(names.map(name => [name, { effect: 'read' }])),
  }
  const ctx = { actorId: 'reviewer', main: true, taskId: 'audit', runId: 'audit-1' }
  const old2 = pause(), old3 = pause(), next2 = pause(), next3 = pause()
  let revoked = false
  const requests: string[] = []
  const open = (batch: string) => {
    const store = SqliteStore.forAccount(join(home, 'accounts'), accountId)
    cleanup.defer(() => store.close())
    const fetch: McpOptions['fetch'] = async (_, init) => {
      const { method, params, id } = JSON.parse(String(init?.body))
      const reply = (result: object) => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize') return reply({
        protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1.0' },
      })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      assert.equal(method, 'tools/list')
      const page = Number(params.cursor ?? 1)
      requests.push(batch + page)
      if (batch === 'offline' && page === 2) throw new Error('断线')
      if (batch === 'old' && page === 2) await old2.wait()
      if (batch === 'old' && page === 3) await old3.wait()
      if (batch === 'next' && page === 2) await next2.wait()
      if (batch === 'next' && page === 3) await next3.wait()
      const listed = names.slice(32 * (page - 1), 32 * page)
        .filter(name => batch !== 'next' || name !== target)
      return reply({
        tools: listed.map(name => ({ name, description: batch + '-' + name, inputSchema: { type: 'object' } })),
        ...(page < 3 && { nextCursor: String(page + 1) }),
      })
    }
    const bridge = new McpBridge(store, {
      fetch, timeoutMs: 90_000, directoryScope: 'actor',
      authorize: (subject, _, _action, name) => subject.actorId === ctx.actorId && !(revoked && name === target),
    })
    cleanup.defer(() => bridge.close())
    bridge.register(service)
    return { bridge, store, refresh: () => bridge.refresh(ctx, service.id) }
  }
  const running = open('baseline')
  const task = new ToolManager(running.store, { authorize: () => true })
  const selected = await running.bridge.load(ctx, service.id, target)
  const ref = task.register(selected)
  task.load(ctx, ref)
  const check = (batch = 'baseline') => {
    const expected = names.filter(name => !revoked || name !== target)
    assert.deepEqual(running.bridge.search(ctx, '', { limit: 100 }).map(row => row.description),
      expected.map(name => batch + '-' + name))
    assert.equal(selected.available?.(), !revoked)
    assert.deepEqual(task.selected(ctx).map(row => row.ref), revoked ? [] : [ref])
  }
  check()
  await assert.rejects(open('offline').refresh(), { code: 'NETWORK' })
  check()
  assert.deepEqual(requests, ['baseline1', 'baseline2', 'baseline3', 'offline1', 'offline2'])
  return {
    old: open('old'), next: open('next'), old2, old3, next2, next3, requests, check,
    revoke: () => { revoked = true },
  }
}

test('P36 · 同一读端交错接收群记忆、个人资料和本机工具，首屏断线、删除补发与逐页核对', {
  timeout: 120_000,
}, async t => {
  const { start, controller, device, offline, cleanup } = setup(t)
  const owner = start('owner'), writer = start('writer')
  let reader = start('reader'), second = start('writer')
  const author = user('清单发布人'), group = user('记忆群主')
  const registered = await call(writer, 'register', author)
  const accountId = registered.data.session!.accountId
  const { recoveryKey } = registered.result as { recoveryKey: string }
  const ownerKey = ((await call(owner, 'register', group)).result as { recoveryKey: string }).recoveryKey
  await login(reader, author, recoveryKey)
  await login(second, author, recoveryKey)
  const control = await controller(group, ownerKey)
  await call(owner, 'friend.request', { username: author.username })
  await call(reader, 'friend.respond', { requestId: (await call(reader, 'state')).data.requests[0].id, accept: true })
  const agentId = (await call(owner, 'agent.create', { name: '校对', role: '审稿' })).data.agents[0].id
  const scopeId = (await call(owner, 'create', {
    title: '记忆与资料联测', kind: 'project', memberIds: [accountId],
  })).data.activeId!
  const books = []
  for (let i = 0; i < 26; i++) {
    const title = '第' + i + '册'
    const text = title + '核对清单。'.repeat(i < 24 ? 32 : 4250)
    const id = ((await call(writer, 'knowledge.add', { title, text })).result as { id: string }).id
    books.push({ id, title, text })
  }
  const baseline = books.slice(0, 24)
  const [head, tail] = books.slice(24)
  const removed = baseline[12]
  const retained = baseline.filter(book => book !== removed)
  const publish = (session: Session, rows: typeof baseline, revision: number) =>
    call(session, 'knowledge.sync.publish', { ids: rows.map(row => row.id), confirm: true, revision })
  const read = async (id: string) => (await call(reader, 'knowledge.sync.read', { id })).result
  const initial = (await publish(writer, baseline, 0)).data.knowledgeSync!
  const history: MemoryView[] = []
  for (const mark of '甲乙丙丁戊己') {
    history.push((await call(owner, 'memory.save', { scopeId, text: mark + '册' + mark.repeat(9200) })).result as MemoryView)
  }
  const mcp = await tools(device('reader').home, accountId, cleanup)
  const observe = async (memory: MemoryView[], knowledge: typeof baseline, pending: boolean, batch = 'baseline') => {
    const state = (await call(reader, 'open', { conversationId: scopeId })).data
    assert.equal(state.online, true)
    assert.deepEqual(sorted(state.memories), sorted(memory))
    assert.deepEqual(state.knowledge, [])
    assert.equal(state.knowledgeSync!.role, 'reader')
    assert.equal(state.knowledgeSync!.pending, pending)
    assert.deepEqual(state.knowledgeSync!.received, knowledge.map(({ id, title }) => ({ id, title })))
    mcp.check(batch)
  }
  await observe(history, baseline, false)
  const group2 = pause(), group3 = pause(), fresh2 = pause(), fresh3 = pause()
  const batches = new Map<string, Buffer[]>()
  const send = SyncClient.prototype.send
  t.mock.method(SyncClient.prototype, 'send', async function (
    this: SyncClient, room: string, text: string, options: SendOptions = {},
  ) {
    const page = options.data as { action: string, manifest: string, part: number, count: number, bytes: string } | undefined
    if (room === scopeId && page?.action === 'history') {
      assert.equal(page.count, 3)
      const parts = batches.get(page.manifest) ?? []
      batches.set(page.manifest, parts)
      assert.equal(page.part, parts.length)
      parts.push(Buffer.from(page.bytes, 'base64'))
      const old = parts === batches.values().next().value
      if (page.part === 1) await (old ? group2 : fresh2).wait()
      if (page.part === 2) await (old ? group3 : fresh3).wait()
    }
    return send.call(this, room, text, options)
  })
  const oldKeep = pause(), newKeep = pause(), newTail = pause()
  const save = SyncClient.prototype.savePrivate
  const delivered: Change[] = []
  let drop = true
  t.mock.method(SyncClient.prototype, 'savePrivate', async function (
    this: SyncClient, id: string, text: string, data?: unknown,
  ) {
    const event = data as (Change & { type: string }) | undefined
    if (event?.type !== protocol) return save.call(this, id, text, data)
    if (event.action === 'keep') await (event.ids.includes(removed.id) ? oldKeep : newKeep).wait()
    if (event.action === 'part' && event.id === tail.id) await newTail.wait()
    // The deletion is durable locally, but the request has not left this device.
    if (event.action === 'revoke' && drop) { drop = false; offline.add('writer') }
    const result = await save.call(this, id, text, data)
    if (result.status === 'sent') delivered.push(event)
    return result
  })
  const jobs: Promise<unknown>[] = []
  const track = <T>(job: Promise<T>) => { jobs.push(job); void job.catch(() => {}); return job }
  try {
    const oldGroup = track(call(owner, 'group.member', { conversationId: scopeId, agentId, remove: false, memoryHistory: true }))
    const oldKnowledge = track(publish(writer, [head, ...baseline, tail], initial.revision))
    const oldTools = track(mcp.old.refresh())
    await Promise.all([group2.until(oldGroup), oldKeep.until(oldKnowledge), mcp.old2.until(oldTools)])
    const [old] = batches.values()
    const target = history.find(row => old[1].includes(row.id) && old[1].includes(row.text))
    assert.ok(target, '被删除的记忆应完整位于第二页')
    const kept = history.filter(row => row !== target)
    assert.deepEqual(delivered.map(row => row.action), ['begin', 'part'])
    await observe(history, baseline, true)
    await assert.rejects(read(head.id), /尚未送达/)
    offline.add('reader')
    const interrupted = (await call(reader, 'open', { conversationId: scopeId })).data
    assert.equal(interrupted.online, false)
    assert.deepEqual(sorted(interrupted.memories), sorted(history))
    assert.deepEqual(interrupted.knowledgeSync!.received, [])
    await assert.rejects(read(removed.id), /离线|联网/)
    await reader.close()
    offline.delete('reader')
    reader = start('reader')
    await login(reader, author, recoveryKey)
    await observe(history, baseline, true)

    const local = (await call(second, 'knowledge.remove', { id: removed.id })).data
    assert.ok(!local.knowledge.some(row => row.id === removed.id))
    assert.equal(local.knowledgeSync!.pending, true)
    await second.close()
    assert.deepEqual(await read(removed.id), { title: removed.title, text: removed.text })
    offline.delete('writer')
    second = start('writer')
    const resumed = (await login(second, author, recoveryKey)).knowledgeSync!
    await assert.rejects(read(removed.id), /已撤回/)
    await observe(history, retained, true)
    const room = (await control.refresh()).conversations.find(row => row.id === scopeId)!
    const deletion = await control.send(scopeId, '已删除一条记忆', {
      expectedRevision: room.revision,
      data: { type: 'maxfo.memory.v1', action: 'delete', scopeId, revision: room.revision,
        target: target.id, base: target.version, key: randomUUID() },
    })
    assert.equal(deletion.status, 'sent')
    await observe(kept, retained, true)
    await assert.rejects(call(reader, 'memory.history', { scopeId, id: target.id }), /记忆版本或权限已变化/)
    mcp.revoke()
    mcp.check()

    const nextGroup = track(login(start('owner-next'), group, ownerKey))
    const nextKnowledge = track(publish(second, [head, ...retained, tail], resumed.revision))
    const nextTools = track(mcp.next.refresh())
    await Promise.all([fresh2.until(nextGroup), newKeep.until(nextKnowledge), mcp.next2.until(nextTools)])
    await observe(kept, retained, true)
    group2.resume()
    oldKeep.resume()
    mcp.old2.resume()
    await Promise.all([group3.until(oldGroup), assert.rejects(oldKnowledge, /已变化/), mcp.old3.until(oldTools)])
    await observe(kept, retained, true)
    await assert.rejects(read(removed.id), /已撤回/)
    await assert.rejects(read(head.id), /尚未送达/)
    fresh2.resume()
    newKeep.resume()
    mcp.next2.resume()
    await Promise.all([fresh3.until(nextGroup), newTail.until(nextKnowledge), mcp.next3.until(nextTools)])
    await observe(kept, retained, true)
    await assert.rejects(read(head.id), /尚未送达/)
    fresh3.resume()
    await nextGroup
    await observe(kept, retained, true)
    newTail.resume()
    await nextKnowledge
    const current = [head, ...retained, tail]
    await observe(kept, current, false)
    mcp.next3.resume()
    assert.equal((await nextTools).length, 95)
    await observe(kept, current, false, 'next')
    group3.resume()
    mcp.old3.resume()
    await Promise.all([oldGroup, assert.rejects(oldTools, { code: 'STALE_REFRESH' })])
    await observe(kept, current, false, 'next')
    assert.deepEqual(mcp.requests.slice(5), ['old1', 'old2', 'next1', 'next2', 'old3', 'next3'])
    assert.deepEqual(delivered.map(row => row.action), ['begin', 'part', 'revoke', 'begin', 'part', 'keep', 'keep', 'part'])
    assert.deepEqual(delivered.flatMap(row => row.action === 'keep' ? [row.ids] : []),
      [baseline.map(row => row.id), retained.map(row => row.id)])
    assert.deepEqual([...batches.values()].map(parts => sorted(JSON.parse(Buffer.concat(parts).toString('utf8')))),
      [sorted(history), sorted(kept)])
    await reader.close()
    reader = start('reader')
    await login(reader, author, recoveryKey)
    await observe(kept, current, false, 'next')
    await assert.rejects(read(removed.id), /已撤回/)
    await assert.rejects(call(reader, 'memory.history', { scopeId, id: target.id }), /记忆版本或权限已变化/)
    for (const { id, title, text } of [head, tail, retained.at(-1)!]) assert.deepEqual(await read(id), { title, text })
  } finally {
    for (const gate of [group2, group3, fresh2, fresh3, oldKeep, newKeep, newTail,
      mcp.old2, mcp.old3, mcp.next2, mcp.next3]) gate.resume()
    await Promise.allSettled(jobs)
  }
})

test('P36 · 新群员首份历史跨重启补齐，连续两次修订与先改后删均和群主一致', {
  timeout: 60_000,
}, async t => {
  const { start, controller } = setup(t)
  const owner = start('owner')
  let reader = start('reader')
  const group = user('修订群主'), member = user('新入群员')
  const ownerKey = ((await call(owner, 'register', group)).result as { recoveryKey: string }).recoveryKey
  const first = await call(reader, 'register', member)
  const control = await controller(group, ownerKey)
  await call(owner, 'friend.request', { username: member.username })
  await call(reader, 'friend.respond', { requestId: (await call(reader, 'state')).data.requests[0].id, accept: true })
  const scopeId = (await call(owner, 'create', { title: '首份历史', kind: 'project' })).data.activeId!
  const history: MemoryView[] = []
  for (const mark of '甲乙丙丁戊己') {
    history.push((await call(owner, 'memory.save', { scopeId, text: mark + '册' + mark.repeat(9200) })).result as MemoryView)
  }
  const second = pause(), third = pause()
  const pages: Buffer[] = []
  const send = SyncClient.prototype.send
  t.mock.method(SyncClient.prototype, 'send', async function (
    this: SyncClient, room: string, text: string, options: SendOptions = {},
  ) {
    const page = options.data as { action: string, part: number, count: number, bytes: string } | undefined
    if (room === scopeId && page?.action === 'history') {
      assert.equal(page.count, 3)
      assert.equal(page.part, pages.length)
      pages.push(Buffer.from(page.bytes, 'base64'))
      if (page.part === 1) await second.wait()
      if (page.part === 2) await third.wait()
    }
    return send.call(this, room, text, options)
  })
  const invite = call(owner, 'group.member', {
    conversationId: scopeId, accountId: first.data.session!.accountId, remove: false, memoryHistory: true,
  })
  const rows = async (session: Session) =>
    (await call(session, 'open', { conversationId: scopeId })).data.memories.filter(row => row.scopeId === scopeId)
  const restart = async () => {
    await reader.close()
    reader = start('reader')
    await login(reader, member, (first.result as { recoveryKey: string }).recoveryKey)
    return rows(reader)
  }
  try {
    await second.until(invite)
    assert.deepEqual(await rows(reader), [])
    const deleted = history.find(row => pages[1].includes(row.id) && pages[1].includes(row.text))
    const edited = history.find(row => pages[0].includes(row.id) && pages[0].includes(row.text))
    assert.ok(deleted && edited && deleted !== edited)
    const withdrawn = history.find(row => row !== edited && row !== deleted)!
    const { revision } = (await control.refresh()).conversations.find(row => row.id === scopeId)!
    const update = async (target: string, base: number, text?: string) => {
      const message = await control.send(scopeId, '修订', {
        expectedRevision: revision,
        data: { type: 'maxfo.memory.v1', scopeId, revision, key: randomUUID(), target, base,
          ...(text ? { action: 'save', text } : { action: 'delete' }) },
      })
      assert.equal(message.status, 'sent')
    }
    const v2 = { ...edited, version: 2, text: '群主已确认的第二版' }
    const v3 = { ...edited, version: 3, text: '群主已确认的第三版' }
    await update(deleted.id, 1)
    await update(edited.id, 1, v2.text)
    await update(withdrawn.id, 1, '此修订将在下一页到达后删除')
    assert.deepEqual(await rows(reader), [])
    assert.deepEqual(await restart(), [])
    second.resume()
    await third.until(invite)
    await update(edited.id, 2, v3.text)
    await update(withdrawn.id, 2)
    await update(withdrawn.id, 1, '迟到的旧基线修订')
    assert.deepEqual(await rows(reader), [])
    assert.deepEqual(await restart(), [])
    third.resume()
    await invite
    const confirmed = await rows(owner)
    const expected = history.filter(row => row !== deleted && row !== withdrawn)
    assert.deepEqual(sorted(confirmed), sorted(expected))
    assert.deepEqual(confirmed.find(row => row.id === edited.id), v3)
    const versions = async (session: Session) =>
      (await call(session, 'memory.history', { scopeId, id: edited.id })).result
    assert.deepEqual(await versions(owner), [edited, v2, v3])
    const checkTombstones = async (records: MemoryView[]) => {
      assert.deepEqual(sorted(records), sorted(expected))
      for (const { id } of [deleted, withdrawn]) {
        await assert.rejects(call(reader, 'memory.history', { scopeId, id }), /记忆版本或权限已变化/)
      }
    }
    const observed = await rows(reader)
    await checkTombstones(observed)
    const restored = await restart()
    await checkTombstones(restored)
    const revisionOf = (records: MemoryView[]) => records.find(row => row.id === edited.id)?.version
    assert.deepEqual([revisionOf(observed), revisionOf(restored)], [3, 3])
    assert.deepEqual(await versions(reader), [edited, v2, v3])
  } finally {
    second.resume()
    third.resume()
    await Promise.allSettled([invite])
  }
})
