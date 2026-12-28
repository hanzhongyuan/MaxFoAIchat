import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { verifyControl } from '../src/cloud/control/signature.ts'
import type { ConversationView, ChatPage, ChatMessage } from '../src/cloud/chat/types.ts'

const password = 'test-pass-123'
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-sync-'))
  const clients: SyncClient[] = []
  const db = new SqliteStore()
  let time = Date.now()
  const now = () => time
  const cloud = createCloud(db, { auth: { now, offlineWindowMs: 5000 } })
  const keys = new Map<string, string>()
  const device = (deviceId: string, call: Call = cloud.call) => {
    if (!keys.has(deviceId)) keys.set(deviceId, randomBytes(32).toString('base64'))
    const client = new SyncClient({ deviceId, masterKey: keys.get(deviceId)!, now, call,
      openStore: accountId => SqliteStore.forAccount(join(root, deviceId), accountId) })
    clients.push(client)
    return client
  }
  t.after(() => {
    for (const client of clients) client.expire()
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { cloud, db, device, advance: (ms: number) => { time += ms } }
}

async function mutual(a: SyncClient, b: SyncClient, kind: 'group' | 'direct' = 'direct') {
  const first = await a.register('陈悦', password)
  const second = await b.register('李明', password)
  const request = await a.call<{ id: string }>('chat.request', { username: second.username })
  await b.call('chat.respond', { requestId: request.id, accept: true })
  const room = await a.call<ConversationView>('chat.create', { kind, title: '交付', memberIds: [second.accountId] })
  return { first, second, room, rid: room.id }
}

test('P04/P16 authenticated encrypted messages, separate unlock, cross-device history and read state', async t => {
  const { device, cloud } = fixture(t)
  const a = device('A'), b = device('B'), next = device('C')
  const { first, second, rid } = await mutual(a, b)
  const original = await a.send(rid, '第一章密文🎈', { data: { assignment: '译者' } })
  assert.equal(original.status, 'sent')
  const receipt = await cloud.call('chat.receipt', { conversationId: rid, clientId: original.clientId }, first.token) as ChatMessage
  assert.equal(JSON.stringify(receipt).includes('第一章'), false)
  assert.equal(Buffer.from(receipt.ciphertext, 'base64url').toString().includes('译者'), false)
  assert.equal((await b.sync(rid))[0].text, '第一章密文🎈')
  assert.equal((await b.markRead(rid, 1)).unread, 0)
  await b.send(rid, '复核通过', { replyTo: original.id })
  assert.equal((await a.sync(rid))[1].replyTo, original.id)
  const login = await next.login(second.username, password)
  assert.ok(login.locked && login.challenge)
  assert.throws(() => next.store, /HISTORY_LOCKED/)
  await assert.rejects(next.sync(rid), /HISTORY_LOCKED/)
  await assert.rejects(next.unlockHistory(first.recoveryKey!), /CANNOT_DECRYPT/)
  assert.equal((await next.unlockHistory(second.recoveryKey!)).locked, false)
  assert.equal((await next.refresh()).conversations[0].readSeq, 1)
  assert.equal(next.cursor(rid), 0)
  assert.deepEqual(await next.sync(rid), b.messages(rid))
  assert.equal(await next.exportHistory(), second.recoveryKey)
  await next.logout()
  const restored = await next.login(second.username, password)
  assert.equal(restored.locked, false)
  assert.deepEqual(next.messages(rid), [])
  await next.refresh()
  assert.equal(next.messages(rid).length, 2)
  await next.logout()
  await next.register('另一用户', password)
  assert.deepEqual(next.messages(rid), [])
  await assert.rejects(next.sync(rid), /CHAT_FORBIDDEN/)
})

test('P14 commit with lost response stays unknown until checked, no automatic sends, stable across restart', async t => {
  const { cloud, device } = fixture(t)
  let attempts = 0, loseReceipt = true
  const flaky: Call = async (action, input, token) => {
    const response = await cloud.call(action, input, token)
    if (action === 'chat.send' && ++attempts === 1) throw new Error('CLOUD_RESULT_UNKNOWN')
    if (action === 'chat.receipt' && loseReceipt) throw new Error('CLOUD_RESULT_UNKNOWN')
    return response
  }
  let a = device('A', flaky)
  const b = device('B')
  const { first, rid } = await mutual(a, b)
  const unknown = await a.send(rid, '丙', { clientId: 'lost' })
  assert.equal(unknown.status, 'unknown')
  assert.throws(() => a.discard('lost'), /RECEIPT_PENDING/)
  await a.send(rid, '甲', { clientId: 'chosen', offline: true })
  await a.send(rid, '乙', { clientId: 'kept', offline: true })
  await a.logout()
  a = device('A', flaky)
  await a.login(first.username, password)
  await a.refresh()
  assert.equal(attempts, 1)
  assert.equal(a.outbox().filter(m => m.status === 'unknown').length, 1)
  const [sent, duplicate] = await Promise.all([a.sendQueued('chosen'), a.sendQueued('chosen')])
  assert.equal(sent.id, duplicate.id)
  assert.equal(attempts, 2)
  loseReceipt = false
  await a.refresh()
  assert.equal(attempts, 2)
  assert.deepEqual(a.outbox().map(m => m.text), ['乙'])
  assert.deepEqual((await b.sync(rid)).map(m => m.text), ['丙', '甲'])
  assert.equal(a.cursor(rid), 2)
  const edited = a.editQueued('kept', '改乙')
  assert.notEqual(edited.clientId, 'kept')
  assert.equal(a.outbox()[0].text, '改乙')
  await assert.rejects(a.send(rid,'乙',{clientId:'kept'}), /SYNC_DRAFT_REPLACED/)
  assert.equal(a.discard(edited.clientId), true)
  assert.equal(a.outbox().length, 0)
})

test('P14 · 原信封在途或暂未查到回执，禁止改为新版本重复发送', async t => {
  const {cloud,device} = fixture(t)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let sends = 0
  const a = device('A',async (action,input,token) => {
    if (action==='chat.send' && ++sends===1) {
      started.resolve()
      await release.promise
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return cloud.call(action,input,token)
  })
  const b = device('B')
  const {rid} = await mutual(a,b)
  const pending = a.send(rid,'原内容',{clientId:'delayed'})
  await started.promise
  try {
    assert.throws(()=>a.editQueued('delayed','改文'),/SYNC_NOT_EDITABLE/)
  } finally { release.resolve() }
  assert.equal((await pending).status,'unknown')
  assert.equal((await a.reconcile('delayed')).status,'queued')
  assert.equal(a.canEditQueued('delayed'),false)
  assert.throws(()=>a.editQueued('delayed','改文'),/SYNC_NOT_EDITABLE/)
  assert.equal(sends,1)
  assert.equal((await a.sendQueued('delayed')).status,'sent')
  assert.deepEqual((await b.sync(rid)).map(m=>m.text),['原内容'])
})

test('P14 · 同机另一窗口在发送前完成改稿，旧窗口不能恢复原版本', async t => {
  const {cloud,device} = fixture(t)
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let hold = false, sends = 0
  const a = device('A',async (action,input,token)=>{
    if (hold && action==='chat.room') {
      started.resolve()
      await resume.promise
    }
    if (action==='chat.send') sends++
    return cloud.call(action,input,token)
  })
  const b = device('B')
  const {first,rid} = await mutual(a,b)
  await a.refresh()
  const second = device('A')
  await second.login(first.username,password)
  await second.refresh()
  const old = await a.send(rid,'甲',{offline:true})
  hold = true
  const release = a.sendQueued(old.clientId)
  await started.promise
  try { second.editQueued(old.clientId,'乙') }
  finally { resume.resolve() }
  await assert.rejects(release,/SYNC_DRAFT_REPLACED/)
  assert.equal(sends,0)
  assert.deepEqual(a.outbox().map(m=>m.text),['乙'])
  assert.deepEqual(await b.sync(rid),[])
})

test('P15 private offline answer is archived exactly once, credential expiry prevents further use', async t => {
  const { device, advance } = fixture(t)
  const a = device('A'), c = device('C')
  const account = await a.register('离线用户', password)
  a.recordPrivateAnswer('work-1', '第一问', '第一次回答')
  a.recordPrivateAnswer('work-1', '第一问', '第一次回答')
  assert.equal(a.outbox().length, 0)
  advance(6000)
  assert.equal(a.canAskOffline(), false)
  assert.throws(() => a.recordPrivateAnswer('work-2', '第二问', '非法'), /OFFLINE_GRANT_EXPIRED/)
  await a.refresh()
  await a.refresh()
  assert.equal(a.canAskOffline(), true)
  await a.savePrivate('file-1', '正式备份', { id: 'attachment-1', kind: 'backup', key: 'not-a-real-key' })
  await c.login(account.username, password)
  await c.unlockHistory(account.recoveryKey!)
  const history = await c.syncPrivate()
  assert.equal(history.length, 2)
  assert.equal(history[0].mode, 'history')
  assert.deepEqual(history[0].data, { type: 'answer', question: '第一问' })
  assert.equal(history[1].text, '正式备份')
  assert.equal((await c.refresh()).conversations.length, 0)
  a.recordPrivateAnswer('work-3', '第三问', '不得补传')
  await c.call('auth.revokeDevice', { deviceId: 'A' })
  await assert.rejects(a.refresh(), /DEVICE_REVOKED/)
  assert.throws(() => a.store, /SIGN_IN_REQUIRED/)
  assert.equal((await c.syncPrivate()).length, 2)
})

test('P17 removal and readmission invalidate cached history, old pending messages and positions', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  const { rid, room, second } = await mutual(a, b, 'group')
  await a.send(rid, '旧范围')
  await b.sync(rid)
  const host = new Rooms(b, await b.refresh(), randomBytes(32))
  const page = () => host.page({ conversationId: rid, beforeSeq: 2 })
  assert.deepEqual(page().messages.map(m => m.text), ['旧范围'])
  const draft = await b.send(rid, '旧指令', { offline: true })
  const removed = await a.call<ConversationView>('chat.remove', {
    conversationId: rid, revision: room.revision, accountId: second.accountId,
  })
  await b.refresh()
  assert.deepEqual(b.messages(rid), [])
  assert.throws(page, /SYNC_STALE_ROOM/)
  await a.send(rid, '已移除时的正文')
  await a.call('chat.invite', { conversationId: rid, revision: removed.revision, accountId: second.accountId })
  await a.send(rid, '新成员可读')
  assert.deepEqual((await b.sync(rid)).map(m => m.text), ['新成员可读'])
  assert.throws(page, /SYNC_STALE_ROOM/)
  host.update(await b.refresh())
  assert.deepEqual(page().messages.map(m => m.text), ['新成员可读'])
  await assert.rejects(b.sendQueued(draft.clientId), /MEMBERSHIP_CHANGED/)
  assert.equal(b.cursor(rid), 1)
})

test('P16 history joins the first 500 without gaps or duplicates while new messages arrive', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  const { rid } = await mutual(a, b)
  for (let seq = 1; seq <= 1001; seq++) await a.send(rid, String(seq))
  await b.sync(rid)
  const host = new Rooms(b, await b.refresh(), randomBytes(32))
  const read = (beforeSeq: number, limit?: number) =>
    host.page({ conversationId: rid, beforeSeq, limit })
  const first = b.tail(rid, 500).map(m => host.projectMessage(m))
  assert.equal(first.length, 500)
  assert.equal(first[0].seq, 502)
  await a.send(rid, '新消息')
  await b.sync(rid)
  host.update(await b.refresh())
  assert.equal(b.latest(rid)?.seq, 1002)
  const second = read(first[0].seq, 500)
  assert.equal(second.hasMore, true)
  assert.equal(second.messages.length, 500)
  assert.equal(second.messages[0].seq, 2)
  assert.equal(read(502).messages.length, 100)
  assert.ok(second.messages.every(m => !('data' in m || 'clientId' in m)))
  const last = read(second.messages[0].seq, 500)
  assert.equal(last.hasMore, false)
  assert.deepEqual([...last.messages, ...second.messages, ...first].map(m => m.text),
    Array.from({ length: 1001 }, (_, i) => String(i + 1)))
  assert.deepEqual(read(1), { messages: [], hasMore: false })
  assert.throws(() => read(0))
  assert.throws(() => read(1.5))
  assert.throws(() => read(502, 501))
  assert.throws(() => read(502, 0))
  assert.throws(() => host.page({ conversationId: 'not-a-room', beforeSeq: 1 }))
})

test('P17 losing membership during catch-up hides cached content before the next refresh', async t => {
  const { device, cloud } = fixture(t)
  const a = device('A')
  let revoke: (() => Promise<unknown>) | undefined
  const b = device('B', async (action, input, token) => {
    if (action === 'chat.received') await revoke?.()
    return cloud.call(action, input, token)
  })
  const { rid, room, second } = await mutual(a, b, 'group')
  await a.send(rid, '授权内')
  await b.sync(rid)
  revoke = () => a.call('chat.remove', { conversationId: rid, accountId: second.accountId, revision: room.revision })
  await a.send(rid, '核对中撤权')
  await assert.rejects(b.sync(rid), /CHAT_FORBIDDEN/)
  assert.equal(b.latest(rid), undefined)
  assert.deepEqual(b.messages(rid), [])
  assert.equal(b.cursor(rid), 0)
})

test('P32 out-of-order 11,11,13 does not skip 12; replying references the original message', async t => {
  const { device, cloud } = fixture(t)
  let gap = false
  const a = device('A')
  const b = device('B', async (action, input, token) => {
    const page = await cloud.call(action, input, token)
    if (gap && action === 'chat.messages') {
      const [one, , three] = (page as ChatPage).messages
      return { ...page as ChatPage, messages: [one, one, three] }
    }
    return page
  })
  const { rid } = await mutual(a, b)
  for (let i = 1; i <= 10; i++) await a.send(rid, String(i))
  await b.sync(rid)
  gap = true
  await a.send(rid, '11')
  const quote = await a.send(rid, '12')
  await a.send(rid, '13', { replyTo: quote.id })
  await b.sync(rid)
  assert.equal(b.cursor(rid), 11)
  assert.equal(b.messages(rid).length, 12)
  const host = new Rooms(b, await b.refresh(), randomBytes(32))
  assert.throws(() => host.page({ conversationId: rid, beforeSeq: 13 }), /SYNC_HISTORY_GAP/)
  assert.equal(host.page({ conversationId: rid, beforeSeq: 12 }).messages.length, 11)
  await assert.rejects(b.markRead(rid, 13), /READ_GAP/)
  gap = false
  const complete = await b.sync(rid)
  assert.equal(b.cursor(rid), 13)
  assert.equal(complete.length, 13)
  assert.equal(complete[12].replyTo, complete[11].id)
  const first = await b.send(rid, '同文', { offline: true })
  const other = await b.send(rid, '同文', { offline: true })
  await b.sendQueued(first.clientId)
  assert.equal(b.outbox()[0].clientId, other.clientId)
  assert.equal((await a.sync(rid)).length, 14)
})

test('Reject substituted metadata and encrypted body before displaying or acknowledging a page', async t => {
  const { device, cloud } = fixture(t)
  let corrupt = true
  const b = device('B', async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (corrupt && action === 'chat.messages') (result as ChatPage).messages[0].clientId = 'altered'
    return result
  })
  const a = device('A')
  const { rid } = await mutual(a, b)
  await a.send(rid, '保留原文')
  await assert.rejects(b.sync(rid), /MESSAGE_UNVERIFIED/)
  assert.equal(b.cursor(rid), 0)
  assert.equal(b.messages(rid).length, 0)
  corrupt = false
  assert.equal((await b.sync(rid))[0].text, '保留原文')
  await assert.rejects(b.send(rid, 'wrong file id', { attachmentIds: ['X'],
    data: { attachment: { id: 'Y' } } }), /ATTACHMENT_MISMATCH/)
})

test('P05 separate identity rebuild, history rotation and scoped account-private snapshot keys', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), c = device('C')
  const first = await a.register('验证身份', password)
  const scope = JSON.stringify(['snapshot', 'project', 'batch', 3, 300])
  const envelope = a.sealShared(scope, { value: '仅限本人' })
  a.setSecret('project', 'K', { draft: true })
  assert.deepEqual(a.secretKeys('project'), ['K'])
  assert.deepEqual(a.getSecret('project', 'K'), { draft: true })
  const original = await a.savePrivate('origin', '旧身份记录', { v: 1 })
  const key = await a.rotateHistoryKey()
  await b.login(first.username, password)
  await assert.rejects(b.unlockHistory(first.recoveryKey!), /CANNOT_DECRYPT/)
  await b.unlockHistory(key)
  assert.deepEqual(b.openShared(scope, envelope), { value: '仅限本人' })
  const longScope = scope + '年度报告'.repeat(200)
  assert.equal(b.openShared(longScope, a.sealShared(longScope, '长范围')), '长范围')
  assert.throws(() => b.openShared(scope + 'changed', envelope), /CANNOT_DECRYPT/)
  assert.equal(b.getSecret('project', 'K'), undefined)
  assert.equal((await b.savePrivate('origin', '旧身份记录', { v: 1 })).id, original.id)
  assert.equal((await b.syncPrivate()).length, 1)
  await c.register('其他账号', password)
  assert.throws(() => c.openShared(scope, envelope), /CANNOT_DECRYPT/)
  const replacement = await a.rebuildIdentity(password, { confirmed: true })
  assert.equal(replacement.identityVersion, 2)
  assert.equal(a.getSecret('project', 'K'), undefined)
  assert.throws(() => a.openShared(scope, envelope), /CANNOT_DECRYPT/)
  await assert.rejects(b.refresh(), /SESSION_INVALID/)
  assert.deepEqual(await a.syncPrivate(), [])
  await a.savePrivate('after-rebuild', '新身份')
  assert.deepEqual((await a.syncPrivate()).map(m => m.text), ['新身份'])
})

test('P11 prevent queued messages or approved materials from reaching an expanded group', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B')
  const { rid } = await mutual(a, b, 'group')
  const limited = await a.call<ConversationView>('chat.create', { kind: 'group', title: '仅本人' })
  await a.refresh()
  const pending = await a.send(limited.id, '请勿扩大范围', { offline: true })
  await a.call('chat.invite', { conversationId: limited.id, revision: limited.revision, accountId: b.session.accountId })
  await assert.rejects(a.sendQueued(pending.clientId), /AUDIENCE_CHANGED/)
  await assert.rejects(a.send(limited.id, '旧授权', { expectedRevision: limited.revision }), /AUDIENCE_CHANGED/)
  assert.equal((await b.sync(limited.id)).length, 0)
  const msg = await a.send(rid, '可转摘要')
  const forwarded = await a.forward(limited.id, '摘要', {
    sourceConversationId: rid, sourceMessageId: msg.id, confirmDisclosure: true,
  })
  assert.equal(forwarded.mode, 'forward')
  assert.equal((await b.sync(limited.id))[0].data, undefined)
})

test('P32 own echo precedes HTTP rejection and receiver ACK loss is retried after restart', async t => {
  const { device, cloud } = fixture(t)
  let acknowledged = 0
  const a: SyncClient = device('A', async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.send') {
      await a.sync(String(input.conversationId))
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  })
  const lossy: Call = async (action, input, token) => {
    if (action === 'chat.received' && ++acknowledged === 1) throw new Error('CLOUD_RESULT_UNKNOWN')
    return cloud.call(action, input, token)
  }
  let b = device('B', lossy)
  const { second, rid } = await mutual(a, b)
  const accepted = await a.send(rid, '先到的回声')
  assert.equal(accepted.status, 'sent')
  assert.equal(a.outbox().length, 0)
  await assert.rejects(b.sync(rid), /RESULT_UNKNOWN/)
  assert.equal(b.cursor(rid), 1)
  await b.logout()
  b = device('B', lossy)
  await b.login(second.username, password)
  assert.equal((await b.sync(rid)).length, 1)
  assert.equal(acknowledged, 2)
})

test('P04 delayed response from the prior window cannot populate a newly selected account', async t => {
  const { device, cloud } = fixture(t)
  const received = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const b = device('B', async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.messages') {
      received.resolve()
      await resume.promise
    }
    return result
  })
  const a = device('A')
  const { rid } = await mutual(a, b)
  await a.send(rid, '原账号内容')
  const reading = b.sync(rid)
  await received.promise
  await b.logout()
  await b.register('新账号', password)
  resume.resolve()
  await assert.rejects(reading, /SESSION_CHANGED/)
  assert.deepEqual(b.messages(rid), [])
  assert.equal(b.outbox().length, 0)
})

test('P05 the approved device decrypts an expiring one-use handoff without the server seeing the recovery key', async t => {
  const { device, cloud, advance } = fixture(t)
  const requests: string[] = []
  const a = device('A', (action, input, token) => {
    requests.push(JSON.stringify(input))
    return cloud.call(action, input, token)
  })
  const b = device('B'), c = device('C')
  const first = await a.register('主人', password)
  const restored = await b.login(first.username, password)
  assert.equal(await b.tryDeviceUnlock(), false)
  await a.savePrivate('document', '可恢复')
  const wrong = restored.challenge!.split('.')[0] + '.wrong'
  await assert.rejects(a.trustDevice(restored.deviceId, wrong), /AUTH_DEVICE_FORBIDDEN/)
  await a.trustDevice(restored.deviceId, restored.challenge!)
  assert.equal(requests.some(s => s.includes(first.recoveryKey!)), false)
  assert.equal(b.session.locked, true)
  await assert.rejects(a.trustDevice(restored.deviceId, restored.challenge!), /AUTH_DEVICE_FORBIDDEN/)
  assert.equal(await b.tryDeviceUnlock(), true)
  assert.equal(b.session.trusted, true)
  assert.equal(b.session.challenge, undefined)
  assert.equal((await b.syncPrivate())[0].text, '可恢复')
  const history = await b.call<{challengeHistoryEnvelope?:string}>('auth.history', {})
  assert.equal(history.challengeHistoryEnvelope, undefined)
  const pending = await c.login(first.username, password)
  await a.trustDevice(pending.deviceId, pending.challenge!)
  advance(15 * 60_000 + 1)
  assert.equal(await c.tryDeviceUnlock(), false)
  assert.equal(c.session.locked, true)
})

test('P15 reinstate both sides of offline private Q&A in order without a second live request', async t => {
  const { device, cloud } = fixture(t)
  let archived = 0, live = 0
  const a = device('A', async (action, input, token) => {
    if (action === 'chat.send') live++
    const result = await cloud.call(action, input, token)
    if (action === 'chat.archiveHistory' && ++archived === 2) throw new Error('CLOUD_RESULT_UNKNOWN')
    return result
  })
  const person = await a.register('个人', password)
  const bot = await a.call<{ id: string }>('chat.createAgent', { name: '智能体' })
  const room = await a.call<ConversationView>('chat.create', { kind: 'ai', agentIds: [bot.id] })
  await a.refresh()
  const target = { conversationId: room.id, agentId: bot.id }
  assert.throws(() => a.recordPrivateAnswer('wrong', '问', '答', { ...target, agentId: 'other' }), /PRIVATE_ONLY/)
  a.recordPrivateAnswer('work-1', '第一问', '答一', target)
  a.recordPrivateAnswer('work-2', '第二问', '答二', target)
  assert.deepEqual(a.personalMessages(room.id).map(m => m.text), ['第一问', '答一', '第二问', '答二'])
  await a.refresh()
  assert.equal(a.personalMessages(room.id).length, 1)
  await a.refresh()
  assert.equal(a.personalMessages(room.id).length, 0)
  assert.equal(live, 0)
  assert.equal(archived, 4)
  assert.equal(a.latest(room.id)?.text, '答二')
  assert.deepEqual(a.tail(room.id, 2).map(m => m.text), ['第二问', '答二'])
  a.recordPrivateAnswer('work-1', '第一问', '答一', target)
  assert.throws(() => a.recordPrivateAnswer('work-1', '第一问', '已变更', target), /CLIENT_ID_CONFLICT/)
  assert.deepEqual(a.personalMessages(room.id), [])
  const b = device('B')
  await b.login(person.username, password)
  await b.unlockHistory(person.recoveryKey!)
  const history = await b.sync(room.id)
  assert.deepEqual(history.map(m => m.text), ['第一问', '答一', '第二问', '答二'])
  assert.ok(history.every(m => m.mode === 'history'))
  assert.equal(history[1].replyTo, history[0].id)
  assert.equal(history[3].replyTo, history[2].id)
  assert.equal(history[3].agentId, bot.id)
})

test('P05 a new device verifies signed history from a retired identity without sending to the retired key', async t => {
  const { device } = fixture(t)
  const a = device('A'), b = device('B'), c = device('C')
  const { first, second, rid, room } = await mutual(a, b)
  assert.equal(a.pinnedIdentity(second.accountId), undefined)
  await b.send(rid, '身份一')
  await a.sync(rid)
  const original = b.pinnedIdentity(second.accountId)
  assert.deepEqual(a.pinnedIdentity(second.accountId), original)
  await b.rebuildIdentity(password, { confirmed: true })
  const changed = (await a.refresh()).identityChanges.find(k => k.accountId === second.accountId)
  assert.ok(changed?.fingerprint)
  await assert.rejects(a.send(rid, '禁止发送'), /IDENTITY_CONFIRMATION_REQUIRED|IDENTITY_STALE/)
  assert.deepEqual(a.pinnedIdentity(second.accountId), original)
  await a.verifyIdentity(second.accountId, changed.identityVersion, changed.fingerprint)
  assert.deepEqual(a.pinnedIdentity(second.accountId), b.pinnedIdentity(second.accountId))
  await a.call('chat.renewMember', {
    accountId: second.accountId, conversationId: rid, identityVersion: 2, revision: room.revision, confirmed: true,
  })
  await b.send(rid, '身份二')
  await c.login(first.username, password)
  await c.unlockHistory(first.recoveryKey!)
  assert.deepEqual((await c.sync(rid)).map(m => m.text), ['身份一', '身份二'])
  assert.deepEqual((await b.sync(rid)).map(m => m.text), ['身份二'])
})

test('P32 an authentic envelope cannot be published a second time at a different server sequence', async t => {
  const { device, cloud } = fixture(t)
  const a = device('A'), b = device('B', async (action, input, token) => {
    const result = await cloud.call(action, input, token)
    if (action === 'chat.messages') {
      const page = result as ChatPage
      page.messages.push({ ...page.messages[0], id: 'replay', seq: 2 })
    }
    return result
  })
  const { rid } = await mutual(a, b)
  await a.send(rid, '一条消息')
  await assert.rejects(b.sync(rid), /SEQUENCE_CONFLICT/)
  assert.equal(b.cursor(rid), 0)
  assert.deepEqual(b.messages(rid), [])
})

test('P13 device signs sensitive controls, not renderer-provided signatures or mutable input', async t => {
  const { device, cloud } = fixture(t)
  let pause: Record<string, unknown> | undefined
  const a = device('A', (action, input, token) => {
    if (action === 'control.pause') pause = structuredClone(input)
    return cloud.call(action, input, token)
  })
  const user = await a.register('控制', password)
  const projectId = (await a.call<ConversationView>('chat.create', { kind: 'project', title: '测试项目' })).id
  const { revision } = await a.call<{revision:number}>('control.acquire', {
    projectId, expectedFence: 0, confirmed: true, requestId: 'first',
  })
  const proposal = { projectId, requestId: 'pause-1', expectedRevision: revision }
  await assert.rejects(cloud.call('control.pause', proposal, user.token), /CONTROL_SIGNATURE_INVALID/)
  const result = a.call<{restricted:boolean}>('control.pause', proposal)
  proposal.expectedRevision++
  assert.equal((await result).restricted, true)
  assert.equal(pause?.expectedRevision, revision)
  assert.equal(typeof pause?.signature, 'string')
  await assert.rejects(a.call('control.pause', pause), /SYNC_EXTERNAL_SIGNATURE/)
  await assert.rejects(cloud.call('control.pause', { ...pause, requestId: 'replay' }, user.token),
    /CONTROL_SIGNATURE_INVALID/)
  const replay = await cloud.call('control.pause', pause!, user.token) as { pendingPauseCount: number }
  assert.equal(replay.pendingPauseCount, 1)
})

test('All device-approved control routes sign the exact account, action, device, version and contents', async t => {
  const { device, cloud } = fixture(t)
  let check = false
  const a = device('signer', (action, input, token) => check ? Promise.resolve(input) : cloud.call(action, input, token))
  const session = await a.register('签发', password)
  const { publicKey } = await a.call<{publicKey:string}>('auth.me')
  check = true
  for (const operation of [
    'grant', 'revokeGrant', 'approve', 'cancelApproval', 'abort', 'prepare', 'release', 'receipt',
    'revokeLease', 'setBackup', 'cancelTransfer', 'handoff', 'confirmRecovery', 'pause',
    'withdrawPause', 'acceptPause', 'ackPause', 'resume', 'tombstone', 'acquire',
    'renew', 'stage', 'append', 'commit',
  ]) {
    const action = 'control.' + operation
    const input = { requestId: 'op', expectedFence: 1, roles: { z: 'actor', a: 'issuer' }, recipient: 'A' }
    const wire = await a.call<Record<string, unknown>>(action, input)
    assert.equal(typeof wire.signature, 'string', action)
    verifyControl(action, JSON.parse(JSON.stringify(wire)), session, publicKey)
    assert.throws(() => verifyControl(action, { ...wire, recipient: 'B' }, session, publicKey), /SIGNATURE_INVALID/)
    assert.throws(() => verifyControl(action, wire, { ...session, deviceId: 'other' }, publicKey), /SIGNATURE_INVALID/)
    assert.throws(() => verifyControl(action, wire, { ...session, identityVersion: 2 }, publicKey), /SIGNATURE_INVALID/)
  }
  assert.deepEqual(await a.call('control.status', {}), {})
})

test('Desktop host refuses arbitrary grant, approval and signing requests from a renderer', async t => {
  const { Session } = await import('../src/host/session.ts')
  const { installation } = await import('../src/host/config.ts')
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-signed-host-'))
  const store = new SqliteStore()
  const cloud = createCloud(store)
  const signed: { action: string; wire: Record<string, unknown> }[] = []
  const session = new Session(installation(dir, 'embedded'), {
    ...cloud,
    call(action: string, input: Record<string, unknown>, token?: string) {
      if ('signature' in input) signed.push({ action, wire: input })
      return cloud.call(action, input, token)
    },
  })
  t.after(async () => {
    await session.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await session.call('register', { username: '宿主校验', password })
  const room = await session.call('create', { title: '权限', kind: 'project', requestId: 'create' })
  const conversationId = room.data.activeId
  assert.ok(conversationId)
  for (const action of ['control.grant', 'control.approve', 'control.release', 'control.acquire', 'sign']) {
    await assert.rejects(session.call(action, { requestId: action, conversationId, confirmed: true }))
    assert.equal(signed.some(s => s.action === action), false)
  }
  await session.call('control.pause', { requestId: 'pause', conversationId, recipient: 'not-an-input',
    signature: 'not-a-signature', expectedRevision: -100 })
  const pause = signed.find(s => s.action === 'control.pause')
  assert.ok(pause)
  assert.equal(pause.wire.recipient, undefined)
  assert.notEqual(pause.wire.signature, 'not-a-signature')
  assert.notEqual(pause.wire.expectedRevision, -100)
})
