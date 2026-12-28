import assert from 'node:assert/strict'
import { Socket } from 'node:net'
import { test, type TestContext } from 'node:test'
import { UserError } from '../src/host/http.ts'
import { HostOutbound, type OutboundItem } from '../src/host/outbound.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

const deliveries = 'app.outbound.deliveries.v1'
const annual = { requestId: 'annual', recipient: '丙', title: '年报', version: '3', text: '收入 128 万元', interrupt: true }
const key = ({ id, digest }: OutboundItem) => ({ id, digest })
const command = async (box: HostOutbound, action: string, input: Input) => {
  const result = await box.command('outbound.' + action, input)
  assert.equal(result.simulated, true)
  const item = result.items.find(i => i.id === (input.requestId ?? input.id))
  assert.ok(item)
  return item
}

async function send(box: HostOutbound, input: Input) {
  const draft = await command(box, 'create', input)
  assert.equal(draft.status, 'approval')
  await assert.rejects(command(box, 'release', key(draft)), /批准/)
  assert.equal((await command(box, 'approve', key(draft))).status, 'approved')
  return command(box, 'release', key(draft))
}

async function original(t: TestContext, confirm = false) {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('禁止网络请求'))
  const sockets = t.mock.method(Socket.prototype, 'connect', () => assert.fail('禁止网络连接'))
  t.after(() => {
    assert.equal(fetch.mock.callCount(), 0)
    assert.equal(sockets.mock.callCount(), 0)
  })
  const store = new SqliteStore()
  t.after(() => store.close())
  const box = new HostOutbound(store, 'alice')
  const lost = await send(box, annual)
  assert.equal(lost.status, 'unknown')
  const [[effect, saved]] = store.entries<Input>(deliveries)
  assert.equal(saved.effectId, effect)
  assert.equal(saved.digest, lost.digest)
  if (confirm) {
    const checked = await command(box, 'reconcile', key(lost))
    assert.equal(checked.status, 'succeeded')
    assert.equal(checked.receipt, saved.receipt)
  }
  // The simulated outlet survives independently. Do not copy drafts, approvals, gateway or tool rows.
  function reopen(patch: Input = {}) {
    const fresh = new SqliteStore()
    t.after(() => fresh.close())
    fresh.set(deliveries, effect, { ...saved, ...patch })
    return { fresh, box: new HostOutbound(fresh, 'alice') }
  }
  return { saved, reopen }
}

async function replay(box: HostOutbound, fresh: SqliteStore, input: Input, originalReceipt?: unknown) {
  const before = fresh.entries(deliveries)
  let args: Input = input
  for (const action of ['create', 'approve', 'release', 'reconcile', 'release']) {
    const item = await command(box, action, args).catch((error: unknown) => {
      // A host refusal is acceptable. Internal exceptions are not a recovery result.
      assert.ok(error instanceof UserError && error.message.trim())
      return undefined
    })
    assert.deepEqual(fresh.entries(deliveries), before, action + ' 不得改变原出口或新增第二次投递')
    if (!item) {
      if (action === 'create') return
      continue
    }
    args = key(item)
    if (item.status === 'succeeded') {
      assert.ok(originalReceipt, '冲突记录不得确认成功')
      assert.equal(item.receipt, originalReceipt)
    } else assert.equal(item.receipt, undefined)
  }
}

for (const confirmed of [false, true]) {
  test('模拟发件箱只保留出口回执，同号同义重建不得二次投递 · ' + (confirmed ? '已核对成功' : '放行后断流'), async t => {
    const { saved, reopen } = await original(t, confirmed)
    const { fresh, box } = reopen()
    await replay(box, fresh, annual, saved.receipt)
  })
}

test('同一编号改变收件人、版本或正文不能沿用原回执或再次放行', async t => {
  const { reopen } = await original(t)
  for (const change of [{ recipient: '乙' }, { version: '4' }, { text: '收入 129 万元' }]) {
    const { fresh, box } = reopen()
    await replay(box, fresh, { ...annual, ...change })
  }
})

test('同一父请求的出口记录缺回执或来源冲突，不能采信或补发', async t => {
  const { reopen } = await original(t)
  for (const patch of [{ receipt: undefined }, { operationId: 'other' }, { effectId: 'other' },
    { ref: 'other' }, { digest: 'other' }, { sender: 'B' }, { text: '不同正文' }]) {
    const { fresh, box } = reopen(patch)
    await replay(box, fresh, annual)
  }
})

test('无历史回执的新请求、另一个请求号及不同所有者各自批准一次后可以投递', async t => {
  const { reopen } = await original(t)
  const { fresh, box } = reopen()
  const next = await send(box, { ...annual, requestId: 'annual-next', interrupt: false })
  const other = await send(new HostOutbound(fresh, 'bob'), { ...annual, interrupt: false })
  assert.equal(next.status, 'succeeded')
  assert.equal(other.status, 'succeeded')
  assert.notEqual(next.receipt, other.receipt)
  assert.equal(fresh.list(deliveries).length, 3)
})
