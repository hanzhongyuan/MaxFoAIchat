import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { digest } from '../src/host/config.ts'
import { UserError } from '../src/host/http.ts'
import { HostOutbound, type OutboundItem } from '../src/host/outbound.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const deliveries = 'app.outbound.deliveries.v1'
const actions = 'harness.model.actions'
const operations = 'harness.tools.operations.v1'
const writers = 'harness.tools.writers.v1'
const key = ({ id, digest }: OutboundItem) => ({ id, digest })

async function exercise(t: TestContext, missing: '工具' | '网关' | '工具和网关', interrupt: boolean, conflict?: Input) {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('禁止网络请求'))
  const sockets = t.mock.method(Socket.prototype, 'connect', () => assert.fail('禁止网络连接'))
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'partial-outbound-'))
  const account = 'local-' + randomUUID(), drafts = 'app.outbound.drafts.v1.' + digest(account)
  const open = () => SqliteStore.forAccount(realpathSync.native(temp.path), account)
  let store = open(), box = new HostOutbound(store, account)
  t.after(() => {
    store.close()
    temp.remove()
    assert.equal(fetch.mock.callCount(), 0)
    assert.equal(sockets.mock.callCount(), 0)
  })
  const command = (action: string, input: Input = {}) => box.command('outbound.' + action, input)
  const input = { requestId: 'report', recipient: '丙', title: '年报', version: '3', text: '收入 128 万元',
    mode: interrupt ? 'dynamic' : 'fixed', interrupt }
  async function send(proposal: typeof input) {
    const draft = (await command('create', proposal)).items.find(row => row.id === proposal.requestId)!
    assert.equal(draft.status, 'approval')
    await command('approve', key(draft))
    const sent = await command('release', key(draft))
    assert.equal(sent.simulated, true)
    return sent.items.find(row => row.id === proposal.requestId)!
  }
  const healthy = await send({ ...input, requestId: 'other', recipient: '甲', interrupt: false })
  const original = await send(input)
  assert.equal(healthy.status, 'succeeded')
  assert.equal(original.status, interrupt ? 'unknown' : 'succeeded')
  const initial = store.entries<Input>(deliveries)
  assert.equal(initial.length, 2)
  const [effect, saved] = initial.find(([, row]) => row.digest === original.digest)!
  assert.equal(effect, saved.effectId)
  assert.ok(typeof saved.parentId === 'string' && typeof saved.receipt === 'string')
  const parent = saved.parentId
  const draft = store.get<Input>(drafts, parent)
  assert.equal(draft?.id, original.id)
  const [operation] = store.entries<Input>(operations).find(([, row]) => row.effectId === effect)!
  const backup: [string, string, unknown][] = []
  function remove(bucket: string, id: string) {
    const value = store.get(bucket, id)
    assert.ok(value)
    backup.push([bucket, id, value])
    assert.ok(store.delete(bucket, id))
  }
  store.transaction(() => {
    if (missing.includes('工具')) {
      remove(operations, operation)
      if (interrupt) remove(writers, parent)
    }
    if (missing.includes('网关')) remove(actions, parent)
    if (conflict) store.set(deliveries, effect, { ...saved, ...conflict })
  })
  const before = store.entries(deliveries), identity = store.inspect().transactionDomainId
  store.close()
  store = open()
  assert.equal(store.inspect().durability, 'disk')
  assert.equal(store.inspect().transactionDomainId, identity)
  assert.deepEqual(store.get(drafts, parent), draft)
  for (const [bucket, id] of backup) assert.equal(store.get(bucket, id), undefined)
  const writes = t.mock.method(store, 'set')
  box = new HostOutbound(store, account)

  async function pending(action = 'list', args: Input = {}) {
    const view = await command(action, args)
    assert.equal(view.simulated, true)
    assert.equal(view.items.length, 2)
    assert.deepEqual(view.items.find(row => row.id === healthy.id), healthy)
    const item = view.items.find(row => row.id === original.id)!
    assert.equal(item.status, 'unknown', action)
    assert.equal(item.receipt, undefined)
    assert.ok(item.attempts === null || item.attempts === 1)
    assert.deepEqual(store.entries(deliveries), before)
    return item
  }
  const current = await pending()
  await pending('create', input)
  await assert.rejects(command('create', { ...input, recipient: '乙' }), UserError)
  await assert.rejects(command('reconcile', { ...key(current), receipt: saved.receipt }), UserError)
  for (const args of [key(original), key(current)]) {
    for (const action of ['release', 'approve', 'release', 'cancel', 'reconcile', 'release']) {
      // An old window may still submit the digest it saw before the gateway disappeared.
      try {
        await pending(action, args)
      } catch (error) {
        if (!(error instanceof UserError && error.message.trim())) throw error
      }
      await pending()
    }
  }
  assert.deepEqual(store.get(drafts, parent), draft)
  // Keep the outlet and the original draft in place. Only put back the missing ledger rows.
  store.transaction(() => {
    for (const [bucket, id, value] of backup) store.set(bucket, id, value)
  })
  if (conflict) {
    await pending('reconcile', key(original))
    store.set(deliveries, effect, saved)
  }
  for (const action of ['reconcile', 'release', 'reconcile']) {
    const item = (await command(action, key(original))).items.find(row => row.id === original.id)!
    assert.equal(item.status, 'succeeded')
    assert.equal(item.receipt, saved.receipt)
    assert.equal(item.attempts, 1)
    assert.equal(item.digest, original.digest)
  }
  assert.deepEqual(store.entries(deliveries), initial)
  assert.equal(writes.mock.calls.filter(c => c.arguments[0] === deliveries).length, conflict ? 1 : 0)
}

for (const missing of ['工具和网关', '工具', '网关'] as const) {
  for (const interrupt of [true, false]) {
    test('保留草稿和模拟出口，仅丢失' + missing + '流水，重开后同号重试只等原回执 · ' + (interrupt ? '断流' : '已成功'),
      t => exercise(t, missing, interrupt))
  }
}

for (const field of ['effectId', 'recipient', 'receipt']) {
  test('模拟发件双流水丢失，补回流水后仍不能采信冲突的 ' + field,
    t => exercise(t, '工具和网关', true, { [field]: 'other' }))
}
