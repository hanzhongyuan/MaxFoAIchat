import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import type { MemoryView, Settings } from '../src/shared/api.ts'

const password = 'test-pass-123'
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-library-'))
  const clients: SyncClient[] = []
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const device = (deviceId: string, call: Call = cloud.call) => {
    const client = new SyncClient({
      deviceId, masterKey: randomBytes(32).toString('base64'), call,
      openStore: accountId => SqliteStore.forAccount(join(root, deviceId), accountId),
    })
    clients.push(client)
    return client
  }
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { device, cloud }
}

async function init(client: SyncClient) {
  const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
  const lib = new MemoryLibrary(client, rooms)
  await lib.refresh()
  return { lib, rooms, refresh: async () => {
    rooms.update(await client.refresh())
    await lib.refresh()
  } }
}

async function inviteFriend(a: SyncClient, b: SyncClient) {
  const request = await a.call<{ id: string }>('chat.request', { username: b.session.username })
  await b.call('chat.respond', { requestId: request.id, accept: true })
}

async function pair(a: SyncClient, b: SyncClient) {
  await a.register('陈悦', password)
  await b.register('李明', password)
  await inviteFriend(a, b)
  return a.call<ConversationView>('chat.create', {
    title: '月报', kind: 'project', memberIds: [b.session.accountId],
  })
}

test('Personal edits are confirmed, deduplicated and recoverable only by the account', async t => {
  const { device } = fixture(t)
  const a = device('A'), other = device('B'), next = device('C')
  const first = await a.register('陈悦', password)
  await other.register('李明', password)
  const scopeId = first.accountId
  const { lib } = await init(a)
  const before = lib.basis(scopeId)
  const req = { requestId: 'note-one', scopeId, text: '月报用人民币' }
  const row = await lib.command('memory.save', req) as MemoryView
  assert.equal(row.confirmed, true)
  assert.equal(row.version, 1)
  assert.notEqual(lib.basis(scopeId), before)
  assert.deepEqual(await lib.command('memory.save', req), row)
  assert.equal((await a.syncPrivate()).length, 1)
  await assert.rejects(lib.command('memory.save', { ...req, text: '不能改写请求' }))
  const updated = await lib.command('memory.save', { ...row, text: '月报用美元' }) as MemoryView
  assert.equal(updated.version, 2)
  assert.equal(updated.id, row.id)
  assert.deepEqual(await lib.search(scopeId, '月报'), ['月报用美元'])
  assert.deepEqual(await lib.command('memory.history', { id: row.id }), [row, updated])
  await assert.rejects(lib.command('memory.delete', { ...row }))
  await assert.rejects(lib.command('memory.save', { scopeId, text: 'Authorization: Bearer SensitiveKey1234567' }))
  const stranger = await init(other)
  assert.deepEqual(stranger.lib.view(), [])
  await assert.rejects(stranger.lib.search(scopeId, '月报'))
  await assert.rejects(stranger.lib.command('memory.save', req))
  await next.login(first.username, password)
  await next.unlockHistory(first.recoveryKey!)
  const replica = await init(next)
  assert.deepEqual(replica.lib.view(), [updated])
  assert.equal(replica.lib.basis(scopeId), lib.basis(scopeId))
  await replica.lib.command('memory.delete', { ...updated })
  const oldest = (await a.syncPrivate())[0]
  await a.savePrivate('stale-copy', oldest.text, oldest.data)
  await lib.refresh()
  assert.deepEqual(lib.view(), [])
  assert.deepEqual(await lib.search(scopeId, '月报'), [])
  await assert.rejects(lib.command('memory.history', { ...updated }))
  await assert.rejects(lib.command('memory.save', req))
  await a.logout()
  await a.login(other.session.username, password)
  assert.throws(() => lib.view())
  await assert.rejects(lib.search(scopeId, '月报'))
})

test('Only a signed owner decision confirms a proposal in its own project', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  const room = await pair(a, b), scopeId = room.id
  const sub = await a.call<ConversationView>('chat.create', {
    title: '英语', kind: 'task', parentId: room.id, memberIds: [b.session.accountId],
  })
  const chat = await a.call<ConversationView>('chat.create', {
    title: '闲聊', kind: 'group', memberIds: [b.session.accountId],
  })
  const owner = await init(a), member = await init(b)
  const initial = owner.lib.basis(scopeId)
  const subBefore = owner.lib.basis(sub.id)
  const candidate = await member.lib.command('memory.propose', { scopeId, text: '验证码有效期 10 分钟' }) as MemoryView
  assert.equal(candidate.confirmed, false)
  await owner.refresh()
  assert.deepEqual(owner.lib.view(), [candidate])
  assert.equal(owner.lib.basis(scopeId), initial)
  assert.deepEqual(await owner.lib.search(scopeId, '验证码'), [])
  await assert.rejects(owner.lib.command('memory.save', { scopeId: chat.id, text: '真人群' }))
  await assert.rejects(member.lib.command('memory.confirm', { ...candidate }))
  await assert.rejects(member.lib.command('memory.save', { scopeId, text: '越权写入' }))
  await assert.rejects(member.lib.command('memory.delete', { ...candidate }))
  await assert.rejects(owner.lib.command('memory.confirm', { ...candidate, scopeId: sub.id }))
  const fake = { ...((await b.sync(scopeId))[0].data as object), action: 'save', text: '冒充确认' }
  await b.send(scopeId, '记忆修订已提交', { data: fake })
  await a.send(scopeId, JSON.stringify(fake))
  await a.send(sub.id, '跨群重放', { data: fake })
  await owner.refresh()
  await member.refresh()
  assert.deepEqual(owner.lib.view(), [candidate])
  assert.deepEqual(member.lib.view(), [candidate])
  const official = await owner.lib.command('memory.confirm', { ...candidate }) as MemoryView
  await member.refresh()
  assert.deepEqual(member.lib.view(), [official])
  assert.equal(official.confirmed, true)
  assert.equal(official.text, candidate.text)
  assert.notEqual(owner.lib.basis(scopeId), initial)
  assert.equal(member.lib.basis(scopeId), owner.lib.basis(scopeId))
  assert.equal(owner.lib.basis(sub.id), subBefore)
  assert.deepEqual(await member.lib.search(sub.id, '验证码'), [])
  const edit = await member.lib.command('memory.propose', { ...official, text: '验证码有效期 5 分钟' }) as MemoryView
  await owner.refresh()
  assert.deepEqual(await member.lib.search(scopeId, '验证码'), [official.text])
  const revised = await owner.lib.command('memory.save', { ...edit, text: '验证码有效期改为 5 分钟' }) as MemoryView
  await member.refresh()
  assert.equal(revised.version, 2)
  assert.deepEqual(member.lib.view(), [revised])
  assert.deepEqual(await member.lib.command('memory.history', { ...revised }), [official, revised])
  const rejected = await member.lib.command('memory.propose', { scopeId, text: '不合适的建议' }) as MemoryView
  await owner.refresh()
  await owner.lib.command('memory.delete', { ...rejected })
  await member.refresh()
  assert.deepEqual(member.lib.view(), [revised])
})

test('Project history is reissued at the new membership, excluding sources, erased values and drafts', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), c = device('C')
  const room = await pair(a, b), scopeId = room.id
  await c.register('何平', password)
  await inviteFriend(a, c)
  const owner = await init(a), member = await init(b)
  await a.send(scopeId, '早期聊天只限老成员')
  const first = await owner.lib.command('memory.save', { scopeId, text: '旧规则' }) as MemoryView
  const second = await owner.lib.command('memory.save', { ...first, text: '新规则' }) as MemoryView
  const erased = await owner.lib.command('memory.save', { scopeId, text: '已删除的私密值' }) as MemoryView
  await owner.lib.command('memory.delete', { ...erased })
  await member.lib.command('memory.propose', { scopeId, text: '尚未核准的提议' })
  const joined = await a.call<ConversationView>('chat.invite', {
    conversationId: scopeId, revision: room.revision, accountId: c.session.accountId, memoryHistory: true,
  })
  await owner.refresh()
  const newcomer = await init(c)
  assert.deepEqual(newcomer.lib.view(), [second])
  assert.deepEqual(await newcomer.lib.command('memory.history', { id: second.id }), [first, second])
  assert.equal(newcomer.lib.basis(scopeId), owner.lib.basis(scopeId))
  const messages = await c.sync(scopeId)
  assert.ok(messages.every(m => m.revision === joined.revision))
  assert.ok(messages.every(m => !m.text.includes('早期聊天只限老成员')))
  const history = messages.map(m => m.data as { action?: string, bytes?: string })
    .filter(d => d?.action === 'history').map(d => Buffer.from(d.bytes!, 'base64'))
  assert.doesNotMatch(Buffer.concat(history).toString('utf8'), /早期聊天|私密值|尚未核准/)
  const removed = await a.call<ConversationView>('chat.remove', {
    conversationId: scopeId, revision: joined.revision, accountId: c.session.accountId,
  })
  await newcomer.refresh()
  assert.deepEqual(newcomer.lib.view(), [])
  await assert.rejects(newcomer.lib.search(scopeId, '规则'))
  await assert.rejects(newcomer.lib.command('memory.history', { ...second }))
  await owner.refresh()
  await owner.lib.command('memory.delete', { ...second })
  const third = await owner.lib.command('memory.save', { scopeId, text: '重入时仅有这一条' })
  await a.call('chat.invite', {
    conversationId: scopeId, revision: removed.revision, accountId: c.session.accountId, memoryHistory: true,
  })
  await owner.refresh()
  await newcomer.refresh()
  assert.deepEqual(newcomer.lib.view(), [third])
  await assert.rejects(newcomer.lib.command('memory.history', { ...second }))
})

test('Concurrent account devices cannot both amend the same version', async t => {
  const { device } = fixture(t)
  const left = device('A'), right = device('B')
  const user = await left.register('何平', password)
  await right.login(user.username, password)
  await right.unlockHistory(user.recoveryKey!)
  const a = await init(left)
  const row = await a.lib.command('memory.save', { scopeId: user.accountId, text: '报告两页' }) as MemoryView
  const b = await init(right)
  const edits = await Promise.allSettled([
    a.lib.command('memory.save', { ...row, text: '报告三页' }),
    b.lib.command('memory.save', { ...row, text: '报告四页' }),
  ])
  assert.equal(edits.filter(result => result.status === 'fulfilled').length, 1)
  await a.refresh()
  await b.refresh()
  assert.deepEqual(a.lib.view(), b.lib.view())
  assert.equal(a.lib.view()[0].version, 2)
  assert.equal((await b.lib.command('memory.history', { ...row }) as MemoryView[]).length, 2)
})

function localSettings(): Settings {
  return {
    workspace: tmpdir(), retryCount: 3, retentionDays: 7, notifications: false, skillDepth: 8,
    model: { provider: 'local', model: 'default', endpoint: 'http://127.0.0.1:11434/v1',
      effort: 'low', roles: ['memory'], overrides: { memory: { model: 'memory-model', effort: 'high' } } },
  }
}

function answer(result: unknown) {
  return Response.json({ id: 'model-answer', model: 'memory-model', choices: [
    { message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' },
  ] })
}

test('An explicit private selection generates only suggestions; a deletion blocks the whole origin across devices', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), c = device('C')
  await pair(a, b)
  const recovery = await a.exportHistory()
  const room = await a.call<ConversationView>('chat.create', { kind: 'direct', memberIds: [b.session.accountId] })
  const scopeId = a.session.accountId
  const first = '我喜欢简洁的月报', second = '默认保留附表'
  const source = await a.send(room.id, first + '。' + second + '。')
  const request = { scopeId, conversationId: room.id, messageId: source.id }
  const { rooms, lib: noSettings } = await init(a)
  await assert.rejects(noSettings.command('memory.extract', request))
  const calls: string[] = []
  const transport: typeof globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions')
    const req = JSON.parse(String(init?.body))
    assert.equal(req.model, 'memory-model')
    assert.equal(req.reasoning_effort, 'high')
    assert.equal(req.tools, undefined)
    assert.equal(init?.redirect, 'error')
    const material = JSON.parse(req.messages.at(-1).content)
    assert.equal(material.original.text, source.text)
    calls.push(req.messages[0].content)
    return answer({ claims: [
      { quote: first, topic: '月报', kind: 'preference' }, { quote: second, topic: '附表', kind: 'agreement' },
    ] })
  }
  const options = { settings: localSettings, fetch: transport }
  const lib = new MemoryLibrary(a, rooms, options)
  await lib.refresh()
  assert.equal(calls.length, 0)
  const [pending, same] = await Promise.all([
    lib.command('memory.extract', request), lib.command('memory.extract', request),
  ]) as MemoryView[][]
  assert.deepEqual(same, pending)
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0], calls[1])
  assert.equal(pending.length, 2)
  assert.ok(pending.every(row => !row.confirmed))
  assert.deepEqual(await lib.search(scopeId, '月报'), [])
  const stored = await lib.command('memory.confirm', { ...pending.find(row => row.text === first)! }) as MemoryView
  assert.deepEqual(await lib.search(scopeId, '月报'), [first])
  const amended = await lib.command('memory.save', {
    ...pending.find(row => row.text === second)!, text: '审阅时保留附表',
  }) as MemoryView
  await lib.command('memory.delete', { ...stored })
  assert.deepEqual(await lib.command('memory.extract', request), [])
  assert.deepEqual(lib.view(), [amended])
  assert.equal(amended.confirmed, true)
  await c.login(a.session.username, password)
  await c.unlockHistory(recovery)
  const replica = new MemoryLibrary(c, (await init(c)).rooms, options)
  assert.deepEqual(await replica.command('memory.extract', request), [])
  assert.deepEqual(replica.view(), lib.view())
  assert.equal(calls.length, 2)
})

test('Cross-scope, foreign private messages, credentials and unauthorized endpoints never reach inference', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  const project = await pair(a, b)
  const direct = await a.call<ConversationView>('chat.create', { kind: 'direct', memberIds: [b.session.accountId] })
  const own = await a.send(direct.id, '以后采用人民币')
  const other = await b.send(direct.id, '我喜欢美元')
  const group = await b.send(project.id, '每次先对账')
  const typed = await a.send(project.id, '提议消息', { data: { type: 'pretend' } })
  const secret = await a.send(direct.id, 'Authorization: Bearer MySecret4567890123')
  const { rooms } = await init(a)
  const settings = localSettings()
  let calls = 0
  const lib = new MemoryLibrary(a, rooms, { settings: () => settings, fetch: async () => {
    calls++
    return answer({ claims: [] })
  } })
  const select = (scopeId: string, conversationId: string, messageId: string) =>
    lib.command('memory.extract', { scopeId, conversationId, messageId })
  await assert.rejects(select(project.id, direct.id, own.id))
  await assert.rejects(select(a.session.accountId, direct.id, other.id))
  await assert.rejects(select(a.session.accountId, project.id, group.id))
  await assert.rejects(select(project.id, project.id, typed.id))
  await assert.rejects(select(a.session.accountId, direct.id, secret.id))
  settings.model.provider = 'demo'
  await assert.rejects(select(project.id, project.id, group.id))
  settings.model.provider = 'local'
  settings.model.endpoint = 'https://external.invalid/v1'
  await assert.rejects(select(project.id, project.id, group.id))
  settings.model.endpoint = localSettings().model.endpoint
  settings.model.roles = []
  await assert.rejects(select(project.id, project.id, group.id))
  assert.equal(calls, 0)
  assert.deepEqual(lib.view(), [])
})

test('A project extraction checks the original twice, then compares existing records before owner review', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  const room = await pair(a, b)
  const owner = await init(a), member = await init(b)
  const prior = '月报默认用人民币', quote = '月报默认用美元'
  const initial = await owner.lib.command('memory.save', { scopeId: room.id, text: prior })
  const source = await a.send(room.id, quote)
  let calls = 0
  const lib = new MemoryLibrary(b, member.rooms, { settings: localSettings, fetch: async (_, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages.at(-1).content)
    calls++
    if (data.original) return answer({ claims: [{ quote, topic: '月报' }] })
    assert.deepEqual(data, { existing: prior, proposed: quote })
    return answer({ ...data, kind: 'conflict' })
  } })
  const result = await lib.command('memory.extract', {
    scopeId: room.id, conversationId: room.id, messageId: source.id,
  }) as MemoryView[]
  assert.equal(calls, 3)
  assert.equal(result.length, 1)
  assert.match(result[0].warning!, /冲突/)
  await owner.refresh()
  assert.deepEqual(owner.lib.view(), [result[0], initial])
  await assert.rejects(owner.lib.command('memory.confirm', { ...result[0] }))
  await owner.lib.command('memory.delete', { ...result[0] })
  assert.deepEqual(owner.lib.view(), [initial])
})

test('A running extraction permits other reads and close cancels it without publishing', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), room = await pair(a, b)
  const message = await b.send(room.id, '我喜欢每页都有日期')
  const { rooms } = await init(a)
  const started = Promise.withResolvers<void>()
  const lib = new MemoryLibrary(a, rooms, { settings: localSettings, fetch: async (_url, init) => {
    started.resolve()
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  } })
  const running = lib.command('memory.extract', {
    scopeId: room.id, conversationId: room.id, messageId: message.id,
  })
  await started.promise
  assert.deepEqual(await lib.search(room.id, '日期'), [])
  lib.close()
  await assert.rejects(running)
  assert.throws(() => lib.view())
  assert.equal((await a.sync(room.id)).length, 1)
  assert.deepEqual((await init(a)).lib.view(), [])
})

test('A failed independent check leaves no draft and explicit retry starts a fresh pair', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), room = await pair(a, b)
  const quote = '每次交付前核对原始单位'
  const source = await a.send(room.id, quote)
  const { rooms } = await init(a)
  let calls = 0
  const lib = new MemoryLibrary(a, rooms, { settings: localSettings, fetch: async () =>
    answer({ claims: ++calls === 2 ? [] : [{ quote }] }),
  })
  const input = { scopeId: room.id, conversationId: room.id, messageId: source.id }
  await assert.rejects(lib.command('memory.extract', input))
  assert.equal(calls, 2)
  assert.deepEqual(lib.view(), [])
  assert.equal((await a.sync(room.id)).length, 1)
  await lib.command('memory.extract', input)
  assert.equal(calls, 4)
  assert.equal(lib.view().length, 1)
  assert.equal(lib.view()[0].confirmed, false)
})

test('Background extraction follows one source and attempt through failure, retry and membership changes', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), room = await pair(a, b)
  const quote = '装箱定额为36册'
  const source = await b.send(room.id, quote)
  const { rooms } = await init(a)
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const lib = new MemoryLibrary(a, rooms, { settings: localSettings, fetch: async () => {
    await gate.promise
    return answer({ claims: ++calls === 2 ? [] : [{ quote }] })
  } })
  const input = { scopeId: room.id, conversationId: room.id, messageId: source.id, background: true }
  const start = (requestId: string) => lib.command('memory.extract', { ...input, requestId })
  assert.deepEqual(await start('one'), { requestId: 'one' })
  assert.deepEqual(await start('one-again'), { requestId: 'one' })
  const first = lib.extractions(room.id)
  assert.equal(first.length, 1)
  assert.equal(first[0].status, 'running')
  assert.deepEqual(lib.extractions('other'), [])
  gate.resolve()
  await lib.drainExtractions()
  assert.equal(first[0].status, 'running')
  assert.equal(lib.extractions(room.id)[0].status, 'failed')
  assert.deepEqual(await start('one'), { requestId: 'one' })
  await lib.drainExtractions()
  assert.equal(calls, 2)
  assert.deepEqual(lib.view(), [])
  assert.deepEqual(await start('two'), { requestId: 'two' })
  await lib.drainExtractions()
  const done = lib.extractions(room.id)
  assert.equal(done.length, 1)
  assert.equal(done[0].requestId, 'two')
  assert.equal(done[0].status, 'done')
  assert.equal(JSON.stringify(done).includes(quote), false)
  assert.equal(lib.view().length, 1)
  assert.deepEqual(done[0].candidates, [lib.view()[0].id])
  assert.deepEqual(await start('two'), { requestId: 'two' })
  assert.equal(calls, 4)
  await a.call('chat.remove', { conversationId: room.id, revision: room.revision, accountId: b.session.accountId })
  rooms.update(await a.refresh())
  assert.deepEqual(lib.extractions(room.id), [])
})

test('A missing publication reply stays uncertain until the exact signed receipt syncs back', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), room = await pair(a, b)
  const quote = '装箱定额为36册'
  const source = await b.send(room.id, quote)
  const { rooms } = await init(a)
  let calls = 0, sends = 0
  const lib = new MemoryLibrary(a, rooms, { settings: localSettings, fetch: async () => {
    calls++
    return answer({ claims: [{ quote }] })
  } })
  const send = a.send.bind(a)
  a.send = async (...args) => {
    sends++
    await send(...args)
    throw new Error('CLOUD_RESULT_UNKNOWN')
  }
  const input = { scopeId: room.id, conversationId: room.id, messageId: source.id, background: true, requestId: 'first' }
  await lib.command('memory.extract', input)
  await lib.drainExtractions()
  assert.equal(lib.extractions(room.id)[0].status, 'unknown')
  assert.deepEqual(await lib.command('memory.extract', { ...input, requestId: 'another' }), { requestId: 'first' })
  await lib.refresh()
  const [done] = lib.extractions(room.id)
  assert.equal(done.status, 'done')
  assert.equal(done.error, undefined)
  assert.deepEqual(done.candidates, [lib.view()[0].id])
  assert.equal(lib.view().length, 1)
  assert.equal(calls, 2)
  assert.equal(sends, 1)
})

test('Membership lost during inference prevents the second release and no proposals enter the project', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), room = await pair(a, b)
  const quote = '每次交付前核对原始单位'
  const source = await a.send(room.id, quote)
  const { rooms } = await init(b)
  let calls = 0
  const lib = new MemoryLibrary(b, rooms, { settings: localSettings, fetch: async () => {
    calls++
    await a.call('chat.remove', {
      conversationId: room.id, revision: room.revision, accountId: b.session.accountId,
    })
    return answer({ claims: [{ quote }] })
  } })
  await assert.rejects(lib.command('memory.extract', {
    scopeId: room.id, conversationId: room.id, messageId: source.id,
  }))
  assert.equal(calls, 1)
  assert.equal((await a.sync(room.id)).length, 1)
  assert.deepEqual((await init(a)).lib.view(), [])
})

test('Large group histories reassemble all UTF-8 pages and retain the original record identity', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  await a.register('陈悦', password)
  await b.register('李明', password)
  await inviteFriend(a, b)
  const room = await a.call<ConversationView>('chat.create', { kind: 'project', title: '月报' })
  const owner = await init(a)
  const first = await owner.lib.command('memory.save', {
    scopeId: room.id, text: '最初要求'.repeat(3500),
  }) as MemoryView
  const updated = await owner.lib.command('memory.save', { ...first, text: '修订要求'.repeat(3500) })
  await a.call('chat.invite', {
    conversationId: room.id, revision: room.revision, accountId: b.session.accountId, memoryHistory: true,
  })
  await owner.refresh()
  const joined = await init(b)
  assert.equal((await b.sync(room.id)).length, 2)
  assert.deepEqual(joined.lib.view(), [updated])
  assert.deepEqual(await joined.lib.command('memory.history', { id: first.id }), [first, updated])
  assert.equal(joined.lib.basis(room.id), owner.lib.basis(room.id))
})

test('An owner deletion observed before the old history prevents an out-of-order restore', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  await a.register('陈悦', password)
  await b.register('李明', password)
  await inviteFriend(a, b)
  const room = await a.call<ConversationView>('chat.create', { kind: 'project', title: '月报' })
  const owner = await init(a)
  const row = await owner.lib.command('memory.save', {
    scopeId: room.id, text: '不应恢复的旧稿',
  }) as MemoryView
  const saved = (await a.sync(room.id))[0].data as object
  const joined = await a.call<ConversationView>('chat.invite', {
    conversationId: room.id, revision: room.revision, accountId: b.session.accountId, memoryHistory: true,
  })
  await a.send(room.id, '先收到删除记录', {
    data: { type: 'maxfo.memory.v1', action: 'delete', scopeId: room.id, revision: joined.revision,
      base: row.version, target: row.id, key: 'owner-delete' },
  })
  await a.send(room.id, '迟到的旧备份', { data: { ...saved, revision: joined.revision } })
  const newcomer = await init(b)
  assert.deepEqual(newcomer.lib.view(), [])
  await owner.refresh()
  assert.deepEqual(owner.lib.view(), [])
  await newcomer.refresh()
  assert.deepEqual(newcomer.lib.view(), [])
})
