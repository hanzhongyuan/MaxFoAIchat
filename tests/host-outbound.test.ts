import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { installation, workLog } from '../src/host/config.ts'
import { HostOutbound, type OutboundItem, type OutboundView } from '../src/host/outbound.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const deliveries = 'app.outbound.deliveries.v1'
const proposal = { requestId: 'annual', recipient: '甲', title: '年报', version: '3', text: '已发送\n这是草稿原文。' }
const exact = ({ id, digest }: OutboundItem) => ({ id, digest })
const first = async (box: HostOutbound, action = 'list', input: Input = {}) =>
  (await box.command('outbound.' + action, input)).items[0]

function directory() {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'maxfo-outbound-'))
  return { path: realpathSync.native(temp.path), remove: () => temp.remove() }
}

function fixture(t: TestContext, now?: () => number) {
  const store = new SqliteStore()
  t.after(() => store.close())
  return { store, box: new HostOutbound(store, 'alice', now) }
}

test('P38 · 草稿文字不充当回执，重启前后核对完整快照，改收件人和终止各零次，放行仅一次', async t => {
  const temp = directory(), path = join(temp.path, 'desk.sqlite')
  let store = new SqliteStore(path)
  t.after(() => { store.close(); temp.remove() })
  let box = new HostOutbound(store, 'alice')
  for (const filter of ['change', 'deny', 'allow']) {
    const input = { ...proposal, requestId: filter, filter }
    const draft = await first(box, 'create', input)
    const key = exact(draft)
    assert.equal(draft.status, 'approval')
    assert.equal(draft.receipt, undefined)
    assert.equal(draft.attempts, 0)
    await assert.rejects(first(box, 'release', key), /请先核对/)
    store.close()
    store = new SqliteStore(path)
    box = new HostOutbound(store, 'alice')
    assert.deepEqual(await first(box), draft)
    assert.deepEqual(await first(box, 'create', input), draft)
    await assert.rejects(first(box, 'approve', { ...key, digest: 'other' }), /不符/)
    const approved = await first(box, 'approve', key)
    assert.equal(approved.status, 'approved')
    assert.equal(store.list(deliveries).length, 0)
    for (const patch of [{ recipient: '乙' }, { version: '4' }, { text: '修订稿' }, { title: '月报' }]) {
      await assert.rejects(first(box, 'create', { ...input, ...patch }))
      await assert.rejects(first(box, 'release', { ...key, ...patch }))
    }
    const result = await first(box, 'release', key)
    if (filter === 'allow') {
      assert.equal(result.status, 'succeeded')
      assert.equal(result.attempts, 1)
      assert.match(result.receipt!, /^SIM-/)
      assert.deepEqual(await first(box, 'release', key), result)
      assert.deepEqual(await first(box, 'reconcile', key), result)
      assert.equal(store.list(deliveries).length, 1)
      assert.deepEqual(store.list<Input>(deliveries).map(d => [d.recipient, d.version, d.text, d.receipt, d.digest]),
        [['甲', '3', proposal.text, result.receipt, draft.digest]])
    } else {
      assert.equal(result.status, 'blocked')
      assert.equal(result.receipt, undefined)
      assert.equal(result.attempts, 0)
      assert.match(result.reason!, filter === 'change' ? /收件人/ : /终止/)
      await assert.rejects(first(box, 'release', key))
      assert.deepEqual(store.list(deliveries), [])
    }
  }
  assert.doesNotMatch(JSON.stringify(workLog(store)), /草稿原文|年报/)
})

test('P23 · 同名模拟工具绑定切换，来回切换也不会恢复旧批准，跨账号无法读写旧操作', async t => {
  const { store, box } = fixture(t)
  const key = exact(await first(box, 'create', proposal))
  await first(box, 'approve', key)
  const secondWindow = new HostOutbound(store, 'alice')
  const otherUser = new HostOutbound(store, 'bob')
  assert.deepEqual((await otherUser.command('outbound.list')).items, [])
  await assert.rejects(first(otherUser, 'approve', key))
  await first(secondWindow, 'switch', { sender: 'B' })
  await assert.rejects(first(box, 'create', { ...proposal, sender: 'A', requestId: 'stale' }))
  await assert.rejects(first(box, 'release', key), /切换/)
  await first(secondWindow, 'switch', { sender: 'A' })
  assert.equal((await first(box)).status, 'blocked')
  await assert.rejects(first(box, 'release', key), /切换/)
  assert.deepEqual(store.list(deliveries), [])
  assert.notEqual((await first(otherUser, 'create', proposal)).digest, key.digest)
  await assert.rejects(first(otherUser, 'approve', key))
})

test('P23 · 窗口已经点击放行，工具调用前另一连接切换账号，原发送仍被拦截', async t => {
  const temp = directory(), path = join(temp.path, 'desk.sqlite')
  const firstStore = new SqliteStore(path), secondStore = new SqliteStore(path)
  t.after(() => { firstStore.close(); secondStore.close(); temp.remove() })
  const box = new HostOutbound(firstStore, 'alice'), other = new HostOutbound(secondStore, 'alice')
  const key = exact(await first(box, 'create', proposal))
  await first(box, 'approve', key)
  const pending = first(box, 'release', key)
  await first(other, 'switch', { sender: 'B' })
  const result = await pending
  assert.equal(result.status, 'blocked')
  assert.equal(result.attempts, 0)
  assert.deepEqual(firstStore.list(deliveries), [])
  assert.deepEqual(secondStore.list(deliveries), [])
})

test('P35 · 建议、仅事后通知、固定动作改稿均零发送，逐笔拦截后断流，按父请求查原账号回执', async t => {
  const temp = directory(), path = join(temp.path, 'desk.sqlite')
  let store = new SqliteStore(path)
  t.after(() => { store.close(); temp.remove() })
  let box = new HostOutbound(store, 'alice')
  for (const mode of ['suggest', 'notify']) {
    const row = await first(box, 'create', { ...proposal, requestId: mode, mode })
    assert.equal(row.status, mode === 'suggest' ? 'suggested' : 'blocked')
    await assert.rejects(first(box, 'approve', exact(row)))
    await assert.rejects(first(box, 'release', exact(row)))
  }
  const changed = await first(box, 'create', { ...proposal, requestId: 'fixed', mode: 'fixed', filter: 'edit' })
  await first(box, 'approve', exact(changed))
  const stopped = await first(box, 'release', exact(changed))
  assert.equal(stopped.status, 'blocked')
  assert.match(stopped.reason!, /正文/)
  assert.deepEqual(store.list(deliveries), [])
  const input = { ...proposal, mode: 'dynamic', interrupt: true }
  const key = exact(await first(box, 'create', input))
  await first(box, 'approve', key)
  const lost = await first(box, 'release', key)
  assert.equal(lost.status, 'unknown')
  assert.equal(lost.receipt, undefined)
  const [saved] = store.list<Input>(deliveries)
  assert.equal(saved.recipient, '甲')
  assert.equal(store.get<Input>('harness.model.actions', String(saved.parentId))?.sealed, false)
  store.close()
  store = new SqliteStore(path)
  box = new HostOutbound(store, 'alice')
  assert.deepEqual(await first(box, 'create', input), lost)
  await assert.rejects(first(box, 'create', { ...input, recipient: '乙' }))
  assert.deepEqual(await first(box, 'release', key), lost)
  await first(box, 'switch', { sender: 'B' })
  await assert.rejects(first(box, 'reconcile', { ...key, receipt: 'SIM-fake' }))
  const result = await first(box, 'reconcile', key)
  assert.equal(result.receipt, saved.receipt)
  assert.equal(result.sender, 'A')
  assert.equal(result.status, 'succeeded')
  assert.equal(result.attempts, 1)
  assert.equal(store.get<Input>('harness.model.actions', String(saved.parentId))?.sealed, true)
  assert.deepEqual(await first(box, 'release', key), result)
  assert.deepEqual(store.list(deliveries), [saved])
})

test('缺失或不匹配的模拟回执保持未知，无法通过取消、重试或伪造结果解除', async t => {
  const { box, store } = fixture(t)
  const key = exact(await first(box, 'create', { ...proposal, interrupt: true }))
  await first(box, 'approve', key)
  const unknown = await first(box, 'release', key)
  const [[effect, saved]] = store.entries<Input>(deliveries)
  store.delete(deliveries, effect)
  for (const action of ['reconcile', 'cancel', 'release']) assert.deepEqual(await first(box, action, key), unknown)
  for (const field of ['recipient', 'version', 'text', 'digest', 'sender', 'ref', 'operationId', 'effectId', 'parentId', 'receipt']) {
    store.set(deliveries, effect, { ...saved, [field]: 'other' })
    assert.deepEqual(await first(box, 'reconcile', key), unknown)
  }
  store.set(deliveries, effect, saved)
  assert.equal((await first(box, 'reconcile', key)).receipt, saved.receipt)
})

test('P35 · 本机投递完成后清单尚未封闭，不把空清单当成零次，恢复原清单后只核对回执', async t => {
  const { box, store } = fixture(t)
  const key = exact(await first(box, 'create', proposal))
  await first(box, 'approve', key)
  const sent = await first(box, 'release', key)
  const bucket = 'harness.model.actions'
  const [[parent, log]] = store.entries<Input>(bucket)
  store.set(bucket, parent, { ...log, sealed: false, actions: [] })
  const incomplete = await first(new HostOutbound(store, 'alice'))
  assert.equal(incomplete.status, 'unknown')
  assert.equal(incomplete.attempts, null)
  assert.equal(incomplete.receipt, undefined)
  store.set(bucket, parent, { ...log, sealed: false })
  assert.equal((await first(box, 'release', key)).status, 'unknown')
  assert.deepEqual(await first(box, 'reconcile', key), sent)
  assert.equal(store.list(deliveries).length, 1)
})

test('两窗口并发提交固定动作，批准只消耗一次，取消、过期和重复批准均不会重新放行', async t => {
  let time = 100
  const { store, box } = fixture(t, () => time)
  const other = new HostOutbound(store, 'alice', () => time)
  const key = exact(await first(box, 'create', { ...proposal, mode: 'fixed' }))
  await first(box, 'approve', key)
  await Promise.all([box, other, box].map(window => first(window, 'release', key)))
  assert.equal((await first(box)).status, 'succeeded')
  assert.equal(store.list(deliveries).length, 1)
  assert.equal(workLog(store).filter(r => r.status === '已取得模拟回执').length, 1)
  for (const requestId of ['cancel', 'expire']) {
    const next = exact(await first(box, 'create', { ...proposal, requestId }))
    const approved = await first(box, 'approve', next)
    time += 10
    assert.deepEqual(await first(other, 'approve', next), approved)
    if (requestId === 'cancel') {
      await first(other, 'cancel', next)
      assert.equal((await first(box, 'release', next)).status, 'cancelled')
    } else {
      time = approved.approvedUntil!
      await assert.rejects(first(other, 'release', next), /过期/)
      await assert.rejects(first(box, 'approve', next), /过期/)
    }
  }
  assert.equal(store.list(deliveries).length, 1)
})

test('本机模拟入口只接受文本快照，拒绝路径、端点、凭据、替换工具与任意回执', async t => {
  const { store, box } = fixture(t)
  for (const patch of [
    { requestId: '../send' }, { path: 'C:/target' }, { url: 'https://example.invalid' }, { host: '127.0.0.1' },
    { tool: 'send' }, { approved: true }, { receipt: 'forged' }, { accountId: 'bob' }, { mode: 'external' },
    { sender: 'C' }, { filter: 'script' }, { text: 'password=test-fixture' }, { recipient: '甲\n乙' },
    { version: '' }, { mode: 'notify', interrupt: true }, { filter: 'deny', interrupt: true }, { interrupt: 'true' },
  ]) await assert.rejects(first(box, 'create', { ...proposal, ...patch }))
  await assert.rejects(first(box, 'execute', {}))
  assert.deepEqual(await box.command('outbound.list'), { simulated: true, sender: 'A', items: [] })
  assert.deepEqual(store.list(deliveries), [])
})

test('Session → Desk · 仅已登录本人可访问模拟发件箱，注销再登录保留原回执，聊天与离线队列不受影响', async t => {
  const temp = directory(), home = temp.path, store = new SqliteStore()
  const cloud = createCloud(store, { files: { objectRoot: join(home, 'objects') } })
  const session = new Session(installation(join(home, 'local'), 'embedded'), cloud)
  t.after(async () => { await session.close(); store.close(); temp.remove() })
  const call = async (action: string, input: Input = {}) => (await session.call('outbound.' + action, input)).result as OutboundView
  const user = { username: 'alice', password: randomUUID() }
  await assert.rejects(call('list'), /登录/)
  await session.call('register', user)
  const draft = (await call('create', proposal)).items[0]
  await call('approve', exact(draft))
  const sent = await call('release', exact(draft))
  assert.equal(sent.simulated, true)
  assert.equal(sent.items[0].status, 'succeeded')
  const { data } = await session.call('state', {})
  assert.deepEqual(data.messages, [])
  assert.deepEqual(data.outbox, [])
  assert.doesNotMatch(JSON.stringify(data), /草稿原文/)
  await session.call('logout', {})
  await session.call('register', { username: 'bob', password: randomUUID() })
  assert.deepEqual((await call('list')).items, [])
  await session.call('logout', {})
  await session.call('login', user)
  assert.deepEqual(await call('list'), sent)
})
