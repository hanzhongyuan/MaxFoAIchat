import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { ReadReceipts } from '../src/host/read-receipts.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const position = (membershipId = 'm', visibleSeq = 100, cursor = visibleSeq, readSeq = 0) =>
  ({ membershipId, visibleSeq, cursor, readSeq })
type Sent = [string, number, string]

test('同一批仅发送最高可见序号，迟到的低序号与其他设备已读位置不再发送', async () => {
  const sent: Sent[] = []
  const q = new ReadReceipts({
    current: id => position('m', 40, 50, id === 'synced' ? 30 : 0),
    send: async (...args) => { sent.push(args) },
  })
  for (const seq of [1, 9, 3, 9, 0, -1, Infinity, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) q.push('a','m',seq)
  q.push('b','m',50)
  q.push('synced','m',30)
  assert.equal(sent.length,0)
  await q.drain()
  q.push('a','m',7)
  q.push('b','m',50)
  q.wake()
  await q.drain()
  assert.deepEqual(sent,[['a',9,'m'],['b',40,'m']])
})

test('缺页时不抢先上报部分进度，按会话唤醒且不扩大原可见范围', async () => {
  const sent: Sent[] = []
  const rooms = new Map([['a',position('m',40,12)],['b',position('m',27,10)]])
  const q = new ReadReceipts({
    current: id => rooms.get(id),
    send: async (...args) => { sent.push(args) },
  })
  q.push('a','m',50)
  q.push('b','m',27)
  q.push('offline','m',4)
  await q.drain()
  assert.equal(sent.length,0)
  for (const id of ['a','b','offline']) rooms.set(id,position())
  q.wake('b')
  await q.drain()
  assert.deepEqual(sent,[['b',27,'m']])
  q.wake()
  await q.drain()
  assert.deepEqual(sent,[['b',27,'m'],['a',40,'m'],['offline',4,'m']])
})

test('同一会话串行合并，不同会话有界并行，等待中的会话不占并发名额', async () => {
  const gates: PromiseWithResolvers<void>[] = []
  const sent: Sent[] = []
  const q = new ReadReceipts({
    parallelism:2, current: () => position(),
    send: (...args) => {
      sent.push(args)
      const gate = Promise.withResolvers<void>()
      gates.push(gate)
      return gate.promise
    },
  })
  q.push('a','m',1)
  await tick()
  q.push('a','m',3)
  q.push('a','m',9)
  q.push('a','m',5)
  q.push('b','m',8)
  q.push('c','m',2)
  let done = false
  const idle = q.drain().then(() => { done = true })
  await tick()
  assert.deepEqual(sent,[['a',1,'m'],['b',8,'m']])
  gates[1].resolve()
  await tick()
  assert.deepEqual(sent[2],['c',2,'m'])
  assert.equal(sent.length,3)
  gates[0].resolve()
  await tick()
  assert.deepEqual(sent[3],['a',9,'m'])
  assert.equal(done,false)
  gates[2].resolve()
  gates[3].resolve()
  await idle
  assert.equal(sent.length,4)
})

test('重新入群后旧申请失效，迟到的旧回执不会吞掉新成员身份的低序号', async () => {
  const sent: Sent[] = []
  const gate = Promise.withResolvers<void>()
  const rooms = new Map([['a',position('old')],['removed',position('old')]])
  const q = new ReadReceipts({
    parallelism:1, current:id=>rooms.get(id) ?? null,
    send: async (...args) => {
      sent.push(args)
      if (sent.length===1) await gate.promise
    },
  })
  q.push('a','old',50)
  q.push('removed','old',80)
  await tick()
  rooms.delete('removed')
  rooms.set('a',position('new'))
  q.push('a','new',2)
  q.push('a','old',99)
  gate.resolve()
  await q.drain()
  rooms.set('removed',position('new'))
  q.wake()
  await q.drain()
  assert.deepEqual(sent,[['a',50,'old'],['a',2,'new']])
})

test('检查失败、同步抛错和异步断线都不会忙循环，其他群可继续并在唤醒后补发', async () => {
  const sent: Sent[] = []
  let fail = true
  const q = new ReadReceipts({
    parallelism:1,
    current: id => {
      if (id === 'check' && fail) throw new Error('offline')
      return position()
    },
    send: (...args) => {
      sent.push(args)
      if (args[0] === 'sync' && fail) throw new Error('disconnected')
      if (args[0] === 'async' && fail) return Promise.reject(new Error('disconnected'))
      return Promise.resolve()
    },
  })
  for (const id of ['check','sync','async','healthy']) q.push(id,'m',2)
  await q.drain()
  q.push('async','m',2)
  await tick()
  assert.deepEqual(sent.map(row=>row[0]),['sync','async','healthy'])
  fail = false
  q.push('async','m',8)
  await q.drain()
  assert.deepEqual(sent[3],['async',8,'m'])
  q.wake()
  await q.drain()
  assert.deepEqual(sent.slice(4),[['check',2,'m'],['sync',2,'m']])
})

test('请求自身触发的同步通知不会反复重发失败回执，显式重连时可重试', async () => {
  let calls=0
  const q=new ReadReceipts({
    current:()=>position(),
    send: async id=>{
      if (++calls<4) q.wake(id)
      if (calls===1) throw new Error('disconnected')
    },
  })
  q.push('a','m',1)
  await q.drain()
  assert.equal(calls,1)
  q.wake('a')
  await q.drain()
  assert.equal(calls,2)
  q.push('a','m',7)
  q.close()
  await tick()
  assert.equal(calls,2)
})

test('关闭立即停止新回执并释放排空等待，迟到拒绝不会抛出未处理异常', async () => {
  const gate = Promise.withResolvers<void>()
  const sent: Sent[] = []
  const callbacks = {
    current: () => position(),
    send: (...args:Sent) => { sent.push(args); return gate.promise },
  }
  assert.throws(()=>new ReadReceipts({...callbacks,parallelism:0}),RangeError)
  const q = new ReadReceipts({...callbacks,parallelism:1})
  q.push('a','m',1)
  q.push('b','m',8)
  const idle = q.drain()
  await tick()
  q.close()
  await idle
  q.push('a','m',20)
  q.wake()
  gate.reject(new Error('late transport failure'))
  await tick()
  await q.drain()
  assert.deepEqual(sent,[['a',1,'m']])
})

test('实际同步客户端补齐历史后仅标到用户看过的两条，新到的第三条保留未读', async t => {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const device = () => new SyncClient({
    deviceId:randomUUID(), masterKey:randomBytes(32), call:cloud.call, openStore:()=>new SqliteStore(),
  })
  const sender = device(), reader = device()
  t.after(()=>{ sender.expire(); reader.expire(); db.close() })
  await sender.register('发件方',randomUUID())
  const member = await reader.register('收件方',randomUUID())
  const invitation = await sender.call<{id:string}>('chat.request',{username:member.username})
  await reader.call('chat.respond',{requestId:invitation.id,accept:true})
  const {id} = await sender.call<ConversationView>('chat.create',{kind:'group',title:'会议',memberIds:[member.accountId]})
  await sender.send(id,'一')
  await sender.send(id,'二')
  let view = (await reader.refresh()).conversations[0]
  const q = new ReadReceipts({
    current: key => position(view.membershipId,view.lastSeq,reader.cursor(key),view.readSeq),
    send: (key,seq) => reader.markRead(key,seq),
  })
  t.after(()=>q.close())
  q.push(id,view.membershipId,2)
  await q.drain()
  assert.equal((await reader.refresh()).conversations[0].readSeq,0)
  await sender.send(id,'三')
  view = (await reader.refresh()).conversations[0]
  await reader.sync(id)
  q.wake(id)
  await q.drain()
  const final = (await reader.refresh()).conversations[0]
  assert.equal(final.readSeq,2)
  assert.equal(final.unread,1)
})
