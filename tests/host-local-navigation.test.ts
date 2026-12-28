import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Conversation, Input } from '../src/shared/api.ts'

function gate() {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  return { entered, resume }
}

// With both network responses suspended, a local command can still finish
// before yielding the event loop. Avoid load-dependent millisecond limits.
async function immediate<T>(work: Promise<T>) {
  const result = await Promise.race([work.then(value => ({ value })), turn()])
  assert.ok(result, '本机操作在等待网络请求')
  return result.value
}

function room(data: AppState, id: string) {
  const value = data.conversations.find(r => r.id === id)
  assert.ok(value?.viewKey)
  return value
}

function local(target: Conversation, fields: Input = {}) {
  return { conversationId: target.id, viewKey: target.viewKey, localOnly: true, ...fields }
}

async function rejected(host: Session, target: Conversation, reason: RegExp) {
  for (const action of ['open', 'draft', 'read', 'history.page']) {
    await assert.rejects(immediate(host.call(action, local(target, { text: '旧草稿', seq: 1, beforeSeq: 2, revision:target.revision }))), reason)
  }
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'local-navigation-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { auth: { sessionTtlMs: 60_000 } })
  const requests: string[] = []
  const reads: Input[] = []
  const pages: Input[] = []
  let offline = false
  const held = new Map<string, ReturnType<typeof gate>>()
  const hold = (action: string) => {
    const latch = gate()
    held.set(action, latch)
    return latch
  }
  const watches: { changed: () => void; expired?: () => void; stopped: boolean }[] = []
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    async call(action, input, token) {
      requests.push(action)
      if (offline) throw new Error('CLOUD_UNAVAILABLE')
      if (action === 'chat.read') reads.push(input)
      if (action === 'chat.messages') pages.push(input)
      const latch = held.get(action)
      if (latch) {
        latch.entered.resolve()
        await latch.resume.promise
      }
      return cloud.call(action, input, token)
    },
    watch(_token, changed, expired) {
      const item = { changed, expired, stopped: false }
      watches.push(item)
      return () => { item.stopped = true }
    },
  }
  const host = new Session(installation(join(home, 'reader'), 'remote', randomBytes(32).toString('base64')), remote)
  const owner = new SyncClient({
    deviceId: randomUUID(), call: cloud.call, masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  t.after(async () => {
    for (const latch of held.values()) latch.resume.resolve()
    await host.close()
    owner.expire()
    db.close()
    dir.remove()
  })
  const user = { username: '收件人', password: randomUUID() }
  const accountId = (await host.call('register', user)).data.session!.accountId
  await owner.register('群主', randomUUID())
  const request = await owner.call<{ id: string }>('chat.request', { username: user.username })
  await host.call('friend.respond', { requestId: request.id, accept: true })
  const create = async (title: string) => {
    const group = await owner.call<ConversationView>('chat.create', { kind: 'group', title, memberIds: [accountId] })
    await owner.send(group.id, title + '的消息')
    return group.id
  }
  const first = await create('甲群')
  const second = await create('乙群')
  const refresh = () => {
    watches.at(-1)!.changed()
    return host.call('state', {})
  }
  const { data } = await refresh()
  return { host, owner, accountId, user, home, cloud, a: room(data, first), b: room(data, second),
    requests, reads, pages, watches, hold, refresh, disconnect:()=>{offline=true} }
}

test('历史页命中本机缓存时，不等同步、不切走当前群、不重建全量快照，离线也能读', async t => {
  const {host, a, b, hold, requests, refresh, disconnect} = await fixture(t)
  await host.call('open',local(b))
  const directory=hold('chat.state')
  const pending=refresh()
  await immediate(directory.entered.promise)
  const sample=async()=>{
    const start=requests.length
    const fields={beforeSeq:2,limit:100,revision:a.revision,resultOnly:true}
    const page=await immediate(host.call('history.page',local(a,fields)))
    assert.deepEqual(page.data.messages,[])
    assert.deepEqual(page.data.conversations,[])
    const result=page.result as {messages:AppState['messages'],hasMore:boolean}
    assert.deepEqual(result.messages.map(m=>m.text),['甲群的消息'])
    assert.equal(result.hasMore,false)
    for(const patch of [{viewKey:b.viewKey},{revision:-1}]){
      await assert.rejects(immediate(host.call('history.page',local(a,{...fields,...patch}))),/成员资格/)
    }
    const compact=await immediate(host.call('draft',local(a,{text:'后台草稿',resultOnly:true})))
    assert.deepEqual(compact.data.messages,[])
    assert.equal(requests.length,start)
  }
  await sample()
  directory.resume.resolve()
  const {data}=await pending
  assert.equal(data.activeId,b.id)
  assert.equal(room(data,a.id).draft,'后台草稿')
  disconnect()
  assert.equal((await refresh()).data.online,false)
  await sample()
})

test('两次翻页共享后台补齐，缺页期间能切到别群，晚到的历史和已读回执不抢焦点', async t => {
  const { host, owner, accountId, b, hold, refresh, pages, reads, requests } = await fixture(t)
  const { id } = await owner.call<ConversationView>('chat.create', {
    kind: 'group', title: '长记录', memberIds: [accountId],
  })
  for (let seq = 1; seq <= 106; seq++) await owner.send(id, '记录' + seq)
  const downloads = () => pages.filter(p => p.conversationId === id).map(p => [p.after, p.limit])
  const page = (target: Conversation, beforeSeq: number) => host.call('history.page', local(target, {
    revision: target.revision, resultOnly: true, beforeSeq, limit: 3,
  }))
  const latest = hold('chat.messages')
  const pending = refresh()
  await immediate(latest.entered.promise)
  const directory = await immediate(host.call('open', local(b)))
  const waiting = room(directory.data, id)
  assert.equal(waiting.historyPending, true)
  assert.equal(room(directory.data, b.id).historyPending, undefined)
  assert.deepEqual((await immediate(host.call('open', local(waiting)))).data.messages, [])
  const beforeFirstPage = requests.length
  await assert.rejects(immediate(page(waiting, 7)), /本机还没有这段记录/)
  await assert.rejects(immediate(host.call('read', local(waiting, { seq: 106, resultOnly: true }))),
    /已读位置|本机还没有这段记录/)
  await turn()
  assert.equal(requests.length, beforeFirstPage)
  assert.deepEqual(downloads(), [[6, 100]])
  assert.equal(reads.length, 0)

  // The suffix request has already entered the first gate. Suspend only the
  // subsequent backfill, so the first screen can complete with a real gap.
  latest.resume.resolve()
  const earlier = hold('chat.messages')
  const { data } = await pending
  const current = room(data, id)
  assert.equal(current.historyPending, undefined)
  assert.equal(current.unread, 106)
  assert.deepEqual(data.messages.map(m => m.seq), Array.from({ length: 100 }, (_, i) => i + 7))
  await turn()
  await immediate(earlier.entered.promise)
  assert.deepEqual(downloads(), [[6, 100], [0, 6]])
  const start = requests.length
  const pendingPages = [page(current, 7), page(current, 4)]
  assert.equal(await Promise.race([...pendingPages, turn()]), undefined)
  const receipt = hold('chat.read')
  const read = await immediate(host.call('read', local(current, { seq: 104, resultOnly: true })))
  assert.deepEqual(read.data.messages, [])
  const switched = await immediate(host.call('open', local(b)))
  assert.equal(switched.data.activeId, b.id)
  assert.equal(room(switched.data, id).unread, 106)
  const cached = await immediate(page(b, 2))
  assert.deepEqual((cached.result as { messages: AppState['messages'] }).messages.map(m => m.text), ['乙群的消息'])
  assert.equal(reads.length, 0)
  assert.deepEqual(requests.slice(start), [])

  earlier.resume.resolve()
  const results = await Promise.all(pendingPages)
  for (const [index, response] of results.entries()) {
    assert.deepEqual(response.data.messages, [])
    assert.deepEqual(response.data.conversations, [])
    assert.equal(response.data.activeId, undefined)
    const result = response.result as { messages: AppState['messages']; hasMore: boolean }
    assert.deepEqual(result.messages.map(m => m.seq), index === 0 ? [4, 5, 6] : [1, 2, 3])
    assert.ok(result.messages.every(m => m.conversationId === id && m.text === '记录' + m.seq))
    assert.equal(result.hasMore, index === 0)
  }
  await immediate(receipt.entered.promise)
  assert.deepEqual(downloads(), [[6, 100], [0, 6]])
  assert.deepEqual(reads.map(r => [r.conversationId, r.seq]), [[id, 104]])
  receipt.resume.resolve()
  await turn()
  const final = (await host.call('state', {})).data
  assert.equal(final.activeId, b.id)
  assert.deepEqual(final.messages.map(m => m.text), ['乙群的消息'])
  assert.equal(room(final, b.id).unread, 1)
  assert.equal(room(final, id).unread, 2)
  assert.equal(reads.length, 1)
})

test('挂起目录轮询和已读回执时，甲乙群连续切换、草稿和已读均从本机立即返回', async t => {
  const { host, a, b, requests, reads, hold, refresh } = await fixture(t)
  assert.equal(b.unread, 1)
  const directory = hold('chat.state')
  const receipt = hold('chat.read')
  const pending = refresh()
  assert.equal(host.call('state', {}), pending)
  await immediate(directory.entered.promise)
  const start = requests.length
  const [first, draft, second, read, last] = await immediate(Promise.all([
    host.call('open', local(a)),
    host.call('draft', local(a, { text: '留在甲群', scroll: 37, anchor: { seq: 1, offset: -8 } })),
    host.call('open', local(b)),
    host.call('read', local(b, { seq: 1 })),
    host.call('open', local(a)),
  ]))
  assert.deepEqual([first, draft, second, read, last].map(r => r.data.activeId), [a.id, a.id, b.id, b.id, a.id])
  assert.deepEqual(second.data.messages.map(m => m.text), ['乙群的消息'])
  assert.deepEqual(last.data.messages.map(m => m.text), ['甲群的消息'])
  assert.equal(room(last.data, b.id).draft, '')
  assert.equal(room(last.data, b.id).unread, 1)
  const saved = room(last.data, a.id)
  assert.equal(saved.draft, '留在甲群')
  assert.equal(saved.scroll, 37)
  assert.deepEqual(saved.anchor, { seq: 1, offset: -8 })
  await immediate(receipt.entered.promise)
  await turn()
  assert.deepEqual(requests.slice(start), ['chat.read'])
  assert.equal(reads[0].conversationId, b.id)
  assert.equal(reads[0].seq, 1)
  assert.ok(reads[0].membershipId)
  receipt.resume.resolve()
  await turn()
  const acknowledged = await immediate(host.call('open', local(a)))
  assert.equal(room(acknowledged.data, b.id).unread, 0)
  assert.deepEqual(requests.slice(start), ['chat.read'])
  directory.resume.resolve()
  const { data } = await pending
  assert.equal(data.activeId, a.id)
  assert.equal(room(data, a.id).draft, '留在甲群')
  assert.equal(room(data, b.id).unread, 0)
})

test('设备列表迟到时，切换后的刷新不复用原会话快照，重复轮询仍然合并', async t => {
  const { host, a, b, refresh, hold } = await fixture(t)
  await host.call('open', local(a))
  t.mock.timers.setTime(Date.now() + 10_001)
  // The first poll has already captured A when it requests the device list.
  const devices = hold('auth.devices')
  const pending = refresh()
  await Promise.race([devices.entered.promise, pending.then(() => assert.fail('未触发设备列表刷新'))])
  const opened = await immediate(host.call('open', local(b)))
  assert.equal(opened.data.activeId, b.id)
  const next = host.call('state', {})
  assert.notEqual(next, pending)
  assert.equal(next, host.call('state', {}))
  devices.resume.resolve()
  await pending
  const { data } = await next
  assert.equal(data.activeId, b.id)
  assert.deepEqual(data.messages.map(m => m.text), ['乙群的消息'])
})

test('移出再加入同一群后，旧页面不能切换、写入草稿或提交新成员资格的已读位置', async t => {
  const { host, owner, accountId, a, b, refresh, reads } = await fixture(t)
  await host.call('draft', local(a, { text: '仅旧成员可见' }))
  await host.call('open', local(b))
  const target = { conversationId: a.id, accountId }
  const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: a.revision })
  await owner.call('chat.invite', { ...target, revision: removed.revision })
  await owner.send(a.id, '重新入群后的消息')
  const current = room((await refresh()).data, a.id)
  assert.notEqual(current.viewKey, a.viewKey)
  await rejected(host, a, /成员资格已变化/)
  await rejected(host, { ...current, viewKey: undefined }, /成员资格|重新打开/)
  assert.equal((await host.call('state', {})).data.activeId, b.id)
  const { data } = await host.call('open', local(current))
  assert.deepEqual(data.messages.map(m => m.text), ['重新入群后的消息'])
  assert.equal(room(data, a.id).draft, '')
  assert.equal(room(data, a.id).unread, 1)
  assert.deepEqual(reads, [])
})

for (const renewed of [false, true]) {
  test(renewed ? '迟到的已读拒绝不能隐藏重新入群后的新消息' : '已读遭拒时立即隐藏已失效的群历史', async t => {
    const { host, owner, accountId, a, refresh, hold, reads } = await fixture(t)
    const receipt = hold('chat.read')
    await host.call('open', local(a))
    await host.call('read', local(a, { seq: 1 }))
    await immediate(receipt.entered.promise)
    const target = { conversationId: a.id, accountId }
    const removed = await owner.call<ConversationView>('chat.remove', { ...target, revision: a.revision })
    await owner.call('chat.invite', { ...target, revision: removed.revision })
    await owner.send(a.id, '仅新成员资格可读')
    const current = renewed ? room((await refresh()).data, a.id) : a
    receipt.resume.resolve()
    await turn()
    const { data } = await host.call('open', local(current))
    assert.deepEqual(data.messages.map(m => m.text), renewed ? ['仅新成员资格可读'] : [])
    if (renewed) {
      assert.equal(room(data, a.id).unread, 1)
      await host.call('read', local(current, { seq: 1 }))
      await turn()
      assert.equal(reads.length, 2)
      assert.notEqual(reads[0].membershipId, reads[1].membershipId)
      assert.equal(room((await host.call('open', local(current))).data, a.id).unread, 0)
    }
  })
}

test('锁定的新设备和本机已过期的登录不能返回缓存内容或写入已读', async t => {
  const { host, user, home, cloud, a, watches, requests } = await fixture(t)
  const locked = new Session(installation(join(home, 'locked'), 'embedded'), cloud)
  try {
    assert.equal((await locked.call('login', user)).data.session?.locked, true)
    await rejected(locked, a, /登录|解锁/)
  } finally { await locked.close() }
  const start = requests.length
  t.mock.timers.setTime(Date.now() + 60_001)
  await rejected(host, a, /过期|登录/)
  assert.equal(watches[0].stopped, true)
  assert.equal(requests.length, start)
  assert.equal((await host.call('state', {})).data.session, undefined)
})

test('退出排队期间立即拒绝旧页面，跨账号轮询不会复用旧会话或监听', async t => {
  const { host, a, watches, hold, refresh } = await fixture(t)
  const directory = hold('chat.state')
  const first = refresh()
  assert.equal(first, host.call('state', {}))
  await immediate(directory.entered.promise)
  const quit = host.call('logout', {})
  const next = host.call('state', {})
  assert.notEqual(next, first)
  await rejected(host, a, /登录|结束/)
  directory.resume.resolve()
  await Promise.all([assert.rejects(first, /会话已结束/), quit])
  assert.equal((await next).data.session, undefined)
  await rejected(host, a, /登录/)
  const other = await host.call('register', { username: '新账号', password: randomUUID() })
  assert.equal(watches[0].stopped, true)
  watches[0].changed()
  watches[0].expired?.()
  await rejected(host, a, /会话不存在|可见范围/)
  const { data } = await host.call('state', {})
  assert.equal(data.session?.accountId, other.data.session?.accountId)
  assert.deepEqual(data.messages, [])
  assert.deepEqual(data.conversations, [])
})
