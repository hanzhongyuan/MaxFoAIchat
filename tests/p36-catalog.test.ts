import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type SendOptions } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { KnowledgeManager, type SourceRef } from '../src/harness/knowledge/index.ts'
import { MemoryManager, type MemoryPolicy } from '../src/harness/memory/index.ts'
import { installation } from '../src/host/config.ts'
import { HostConnectors } from '../src/host/connectors.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, MemoryView } from '../src/shared/api.ts'
import { description, respond, startServer } from './fixtures/mcp/network.ts'

function setup(t: TestContext) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  assert.equal(realpathSync.native(root), root)
  const dir = mkdtempDisposableSync(join(root, 'p36-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  const before = process.env.MAXFO_VECTORS_FILE
  delete process.env.MAXFO_VECTORS_FILE
  cleanup.defer(() => { if (before !== undefined) process.env.MAXFO_VECTORS_FILE = before })
  cleanup.defer(() => dir.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const offline = new Set<string>()
  const device = (name: string) => installation(join(dir.path, name), 'embedded')
  const start = (name: string) => {
    const network: Cloud = { ...cloud, call: async (...args) => {
      if (offline.has(name)) throw new Error('CLOUD_UNAVAILABLE')
      return cloud.call(...args)
    } }
    const session = new Session(device(name), network)
    cleanup.defer(() => session.close())
    return session
  }
  const store = (name: string, accountId: string) => {
    const db = SqliteStore.forAccount(join(dir.path, name, 'accounts'), accountId)
    cleanup.defer(() => db.close())
    return db
  }
  return { cloud, start, store, device, cleanup, offline }
}

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })

// The sender waits before handing the page to SyncClient. No synthetic success,
// unsent data or direct store edit passes for a received page.
function barrier() {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return {
    wait: async () => { arrived.resolve(); await release.promise },
    resume: release.resolve,
    reached: (job: Promise<unknown>) => Promise.race([
      arrived.promise, job.then(() => assert.fail('未到达预定分页位置')),
    ]),
  }
}

test('P36 · 群记忆三页，断线重登时已知记录仍在，第二页删除通知先于两批余页到达', { timeout: 60_000 }, async t => {
  const { cloud, start, device, cleanup, offline } = setup(t)
  const owner = start('writer')
  let reader = start('reader')
  const writer = { username: '清单作者', password: randomUUID() }
  const member = { username: '清单读者', password: randomUUID() }
  const { result } = await call(owner, 'register', writer)
  const readerId = (await call(reader, 'register', member)).data.session!.accountId
  await call(owner, 'friend.request', { username: member.username })
  const request = (await call(reader, 'state')).data.requests[0]
  await call(reader, 'friend.respond', { requestId: request.id, accept: true })
  const agentId = (await call(owner, 'agent.create', { name: '校对', role: '审稿' })).data.agents[0].id
  const scopeId = (await call(owner, 'create', {
    title: '清单联测', kind: 'project', memberIds: [readerId],
  })).data.activeId!
  const rows: MemoryView[] = []
  for (const marker of '甲乙丙丁戊己') {
    const saved = await call(owner, 'memory.save', { scopeId, text: marker + '册' + marker.repeat(9_200) })
    rows.push(saved.result as MemoryView)
  }
  const sorted = (items: MemoryView[]) => items.map(item => item.id).sort()
  const visible = async () => sorted((await call(reader, 'open', { conversationId: scopeId })).data.memories)
  assert.deepEqual(await visible(), sorted(rows))

  // Observe the actual 64 KiB fragments, and release them in this order:
  // A1, deletion, B1, A2, B2, B3, A3. A new owner device publishes B.
  const a2 = barrier(), a3 = barrier(), b2 = barrier()
  const batches = new Map<string, Buffer[]>()
  const send = SyncClient.prototype.send
  t.mock.method(SyncClient.prototype, 'send', async function (
    this: SyncClient, room: string, text: string, options: SendOptions = {},
  ) {
    const page = options.data as { action?: string, manifest: string, part: number, count: number, bytes: string } | undefined
    if (room === scopeId && page?.action === 'history') {
      assert.equal(page.count, 3)
      const pages = batches.get(page.manifest) ?? []
      batches.set(page.manifest, pages)
      assert.equal(page.part, pages.length)
      pages.push(Buffer.from(page.bytes, 'base64'))
      const old = pages === batches.values().next().value
      if (old && page.part === 1) await a2.wait()
      if (old && page.part === 2) await a3.wait()
      if (!old && page.part === 1) await b2.wait()
    }
    return send.call(this, room, text, options)
  })
  const publishing = call(owner, 'group.member', { conversationId: scopeId, agentId, remove: false, memoryHistory: true })
  try {
    await a2.reached(publishing)
    const [first] = batches.values()
    const target = rows.find(row => first[1].includes(row.id) && first[1].includes(row.text))
    assert.ok(target, '撤回项须完整落在第二页')
    const remaining = sorted(rows.filter(row => row !== target))
    assert.deepEqual(await visible(), sorted(rows))
    offline.add('reader')
    const disconnected = (await call(reader, 'open', { conversationId: scopeId })).data
    assert.equal(disconnected.online, false)
    assert.deepEqual(sorted(disconnected.memories), sorted(rows))
    offline.clear()
    await reader.close()
    reader = start('reader')
    assert.deepEqual(sorted((await call(reader, 'login', member)).data.memories), sorted(rows))

    // An independent owner device can send the signed deletion while A is
    // blocked. Exercise the actual message policy and recipient's tombstone.
    const second = device('control')
    const control = new SyncClient({
      call: cloud.call, deviceId: second.deviceId, masterKey: second.master,
      openStore: id => SqliteStore.forAccount(join(second.home, 'accounts'), id),
    })
    cleanup.defer(() => control.expire())
    await control.login(writer.username, writer.password)
    const recoveryKey = (result as { recoveryKey: string }).recoveryKey
    await control.unlockHistory(recoveryKey)
    const room = (await control.refresh()).conversations.find(row => row.id === scopeId)!
    const data = { type: 'maxfo.memory.v1', scopeId, revision: room.revision, action: 'delete',
      key: randomUUID(), target: target.id, base: target.version }
    const deletion = await control.send(scopeId, '已删除一条记忆', { expectedRevision: room.revision, data })
    assert.equal(deletion.status, 'sent')
    assert.deepEqual(await visible(), remaining)
    await assert.rejects(call(reader, 'memory.history', { scopeId, id: target.id }), /记忆版本或权限已变化/)

    const replacement = start('writer-next')
    const next = call(replacement, 'login', writer).then(() => call(replacement, 'unlock', { recoveryKey }))
    await b2.reached(next)
    a2.resume()
    await a3.reached(publishing)
    assert.deepEqual(await visible(), remaining)
    b2.resume()
    assert.deepEqual(sorted((await next).data.memories), remaining)
    assert.deepEqual(await visible(), remaining)
    a3.resume()
    await publishing
    assert.deepEqual(await visible(), remaining)
    assert.equal(batches.size, 2)
    for (const [index, parts] of [...batches.values()].entries()) {
      assert.equal(parts.length, 3)
      const decoded = JSON.parse(Buffer.concat(parts).toString('utf8')) as MemoryView[]
      assert.deepEqual(sorted(decoded), index === 0 ? sorted(rows) : remaining)
    }
    const tail = rows.find(row => first[2].includes(row.id))!
    assert.deepEqual((await call(reader, 'memory.history', { scopeId, id: tail.id })).result, [tail])
  } finally {
    a2.resume()
    a3.resume()
    b2.resume()
    await Promise.allSettled([publishing])
  }
})

test('P36 / HX19 · 撤回第二页记忆的读权，重开后关键词、向量及派生摘录均不能恢复旧项', t => {
  const { store } = setup(t)
  const ctx = { scopeId: 'p36', actorId: 'writer', purpose: 'chat' }
  const encoded: string[] = []
  const policy: MemoryPolicy = {
    authorize: (subject, _, scope) => subject.actorId === ctx.actorId && scope === ctx.scopeId,
    embed: text => { encoded.push(text); return [1, 0] },
  }
  const source = new MemoryManager(store('source', ctx.actorId), policy)
  let db = store('destination', ctx.actorId)
  let replica = new MemoryManager(db, policy)
  source.ensureScope(ctx)
  const save = (text: string, origin?: string) => {
    const candidate = source.propose(ctx, { text, ...(origin && {
      relations: [{ kind: 'derived', id: origin, version: 1 }],
    }) })
    return source.confirm(ctx, candidate.id, candidate.version)
  }
  const a = save('核对甲表'), b = save('核对乙表'), c = save('核对丙表')
  const derivative = save('乙表摘录', b.id)
  const baseline = source.snapshot(ctx)
  replica.restore(ctx, baseline.frame, baseline.manifest)
  const after = baseline.frame.through
  const edit = source.edit(ctx, b.id, 1, { text: '核对乙表的迟到修订' })
  source.confirm(ctx, edit.id, edit.version)
  const newer = save('本批增补')
  // Preserve the authenticated frame's order and place the second
  // record's version pointer on page two.
  const old = source.snapshot(ctx, after)
  const split = (frame: typeof old.frame) => {
    const target = frame.rows.findIndex(row => row.table === 'current' && row.id === b.id)
    assert.ok(target > 0 && target < frame.rows.length - 1)
    return [frame.rows.slice(0, target), frame.rows.slice(target, target + 1), frame.rows.slice(target + 1)]
      .map((rows, i) => ({ ...frame, rows, pages: 3, page: i + 1 }))
  }
  const first = split(old.frame)
  const ids = (manager: MemoryManager) => manager.list(ctx).map(item => item.id).sort()
  assert.equal(replica.receivePage(ctx, first[0], old.manifest), 'partial')
  assert.deepEqual(ids(replica), [a.id, b.id, c.id, derivative.id].sort())
  assert.equal(replica.read(ctx, b.id)?.version, 1)
  assert.equal(replica.read(ctx, newer.id), undefined)
  source.revoke(ctx, b.id)
  const current = source.snapshot(ctx, after)
  const next = split(current.frame)
  replica.applyControls(ctx, current.manifest)
  const assertWithdrawn = () => {
    assert.equal(replica.read(ctx, b.id), undefined)
    assert.equal(replica.read(ctx, derivative.id), undefined)
    encoded.length = 0
    assert.deepEqual(replica.lookup(ctx, '乙表').items.map(item => item.id).sort(), ids(replica))
    assert.ok(!encoded.some(value => value.includes('核对乙表') || value.includes('乙表摘录')))
    const keywords = new MemoryManager(db, { ...policy, embed: undefined })
    assert.deepEqual(keywords.lookup(ctx, '乙').items, [])
  }
  assert.deepEqual(ids(replica), [a.id, c.id].sort())
  assertWithdrawn()
  db.close()
  db = store('destination', ctx.actorId)
  replica = new MemoryManager(db, policy)
  assert.deepEqual(ids(replica), [a.id, c.id].sort())
  assertWithdrawn()
  assert.equal(replica.receivePage(ctx, next[0], current.manifest), 'partial')
  assert.equal(replica.receivePage(ctx, first[1], old.manifest), 'stale')
  assert.equal(replica.receivePage(ctx, next[2], current.manifest), 'partial')
  assert.equal(replica.receivePage(ctx, first[2], old.manifest), 'stale')
  assert.equal(replica.receivePage(ctx, next[1], current.manifest), 'applied')
  assert.deepEqual(ids(replica), [a.id, c.id, newer.id].sort())
  assert.equal(replica.receivePage(ctx, first[1], old.manifest), 'stale')
  assert.equal(replica.receivePage(ctx, next[1], current.manifest), 'duplicate')
  assertWithdrawn()
})

test('P36 · 两端 Session 查同一知识清单，分页断开、撤权、换批和迟到交接均复核原文与检索', async t => {
  const { start, store } = setup(t)
  const owner = start('author')
  let reader = start('copy')
  const user = { username: '资料交接', password: randomUUID() }
  const { data, result } = await call(owner, 'register', user)
  const scopeId = data.session!.accountId
  const books: SourceRef[] = []
  for (const label of '甲乙丙') {
    const row = await call(owner, 'knowledge.add', { title: label + '表', text: '周报核对' + label + '表。' })
    books.push({ scopeId, sourceId: (row.result as { id: string }).id, sourceRev: '1' })
  }
  await call(reader, 'login', user)
  const { recoveryKey } = result as { recoveryKey: string }
  assert.deepEqual((await call(reader, 'unlock', { recoveryKey })).data.knowledge, [])
  const open = (device: string) => new KnowledgeManager(store(device, scopeId), {
    authorize: (_, ref) => ref.scopeId === scopeId,
  })
  // Session owns import/search and projection. Drive the supported handover
  // on the two actual account stores because Session has no syncPage command.
  const source = open('author')
  let replica = open('copy')
  let cursor = 0
  const handoff = () => {
    const transfer = source.exportState(scopeId, cursor)
    replica.importState(structuredClone(transfer))
    cursor = transfer.control.seq
    return transfer
  }
  const check = async (titles: string[]) => {
    for (const query of ['周报', 'weekly report']) {
      const projection = await call(reader, 'knowledge.search', { query })
      assert.deepEqual(projection.data.knowledge.map(row => row.title).sort(), [...titles].sort())
      assert.ok(Array.isArray(projection.result))
      assert.deepEqual(projection.result.map(row => row.title).sort(), [...titles].sort())
      if (!titles.includes('乙表')) assert.doesNotMatch(JSON.stringify(projection.result), /乙表/)
    }
  }
  const page = (revision: number, index: number) => ({
    scopeId, batchId: 'batch-' + revision, revision, total: 3, index, entries: [books[index - 1]],
  })
  const initial = handoff()
  const all = ['甲表', '乙表', '丙表']
  await check(all)
  assert.equal(source.syncPage(page(1, 1)), 'partial')
  const prior = handoff()
  await reader.close()
  reader = start('copy')
  await call(reader, 'login', user)
  replica = open('copy')
  await check(all)
  const target = { ...books[1], chapterId: 'ch1' }
  assert.equal(replica.readEvidence(target).text, '周报核对乙表。')
  source.invalidate({ ...books[1], operationId: randomUUID(), reason: 'revoked' })
  const revoked = handoff()
  assert.equal(revoked.books.length, 0)
  assert.throws(() => replica.readEvidence(target))
  const survivors = ['甲表', '丙表']
  await check(survivors)
  assert.equal(source.syncPage(page(2, 1)), 'partial')
  handoff()
  assert.equal(replica.syncPage(page(1, 2)), 'stale')
  assert.throws(() => replica.importState(prior), /连续位置/)
  assert.equal(source.syncPage(page(2, 3)), 'partial')
  handoff()
  await check(survivors)
  assert.equal(source.syncPage(page(2, 2)), 'complete')
  handoff()
  assert.equal(replica.syncPage(page(1, 3)), 'stale')
  assert.throws(() => replica.importState(initial), /连续位置/)
  assert.throws(() => replica.readEvidence(target))
  assert.equal(replica.readEvidence({ ...books[2], chapterId: 'ch1' }).text, '周报核对丙表。')
  await check(survivors)
})

test('P36 / HX16 · 工作台刷新三页本机工具，第二页断线、撤权并阻止晚到旧工具替换新清单', { timeout: 45_000 }, async t => {
  const { start, store, cleanup } = setup(t)
  const stalled = barrier()
  const seen: string[] = []
  let mode = 'baseline'
  const api = await startServer(async (rpc, response) => {
    if (rpc.method !== 'tools/list') return false
    const [group, page] = String(rpc.params.cursor ?? mode + '/1').split('/')
    seen.push(group + page)
    if (group === 'offline' && page === '2') {
      response.destroy()
      return true
    }
    if (group === 'late' && page === '2') await stalled.wait()
    const name = page === '1' ? 'first' : page === '3' ? 'third' : group === 'late' ? 'late' : 'second'
    respond(response, rpc, {
      tools: [description(name, group + '-' + name)],
      ...(page !== '3' && { nextCursor: group + '/' + (Number(page) + 1) }),
    })
    return true
  })
  cleanup.defer(() => api.close())
  cleanup.defer(stalled.resume)
  const user = { username: '工具清单', password: randomUUID() }
  let desk = start('tools')
  const accountId = (await call(desk, 'register', user)).data.session!.accountId
  const actorId = (await call(desk, 'agent.create', { name: '查表', role: '阅读' })).data.agents[0].id
  const ctx = { actorId, main: true, taskId: 'p36', runId: 'check' }
  const serviceId = 'reports'
  const configure = (tools: string[]) => call(desk, 'mcp.configure', {
    services: [{ id: serviceId, serverName: 'fixture', url: api.url, actors: [actorId], tools }],
  })
  const refresh = async () => (await call(desk, 'mcp.refresh', { actorId, serviceId })).result
  const db = store('tools', accountId)
  const open = () => {
    const connector = new HostConnectors(db, accountId)
    cleanup.defer(() => connector.close())
    return connector
  }
  const tools = ['first', 'second', 'third', 'late']
  await configure(tools)
  assert.deepEqual(await refresh(), [{ service: serviceId, count: 3 }])
  const previous = open()
  assert.deepEqual(previous.search(ctx).map(row => row.name), tools.slice(0, 3))
  mode = 'offline'
  assert.deepEqual(await refresh(), [{ service: serviceId, error: 'NETWORK' }])
  assert.deepEqual(seen, ['baseline1', 'baseline2', 'baseline3', 'offline1', 'offline2'])
  await desk.close()
  desk = start('tools')
  await call(desk, 'login', user)
  assert.deepEqual(previous.search(ctx).map(row => [row.name, row.availability, row.description]),
    tools.slice(0, 3).map(name => [name, 'verify', 'baseline-' + name]))
  await configure(tools.filter(name => name !== 'second'))
  assert.deepEqual(previous.search(ctx), [])
  const active = open()
  assert.ok(!active.search(ctx).some(row => row.name === 'second'))
  mode = 'late'
  const waiting = active.refresh(ctx, serviceId)
  try {
    await stalled.reached(waiting)
    mode = 'fresh'
    assert.deepEqual(await refresh(), [{ service: serviceId, count: 2 }])
    const cached = () => active.search(ctx).map(row => row.description)
    assert.deepEqual(cached(), ['fresh-first', 'fresh-third'])
    stalled.resume()
    assert.deepEqual(await waiting, [{ service: serviceId, error: 'STALE_REFRESH' }])
    assert.deepEqual(cached(), ['fresh-first', 'fresh-third'])
    assert.ok(!api.calls.some(row => row.method === 'tools/call'))
  } finally {
    stalled.resume()
    await waiting
  }
})
