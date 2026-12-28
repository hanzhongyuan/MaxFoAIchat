import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import { cases, retailCase } from '../scripts/evals/retail/index.ts'
import { cache, ids, license, load, project, verify, type RetailScenario } from '../scripts/evals/retail/source.ts'
import type { EvalCase } from '../scripts/evals/types.ts'

const address = { address1: '1 Example St', address2: '', city: 'Test', state: 'WA', country: 'USA', zip: '00000' }
const customer = { first_name: 'Test', last_name: 'Person' }
const email = 'test@example.com'
const refund = { order_id: '#D', item_ids: ['a', 'b'], payment_method_id: 'original' }
const returning = 'return_delivered_order_items'
const lookup = 'get_order_details'

// Independent tiny shop. These tests also run on a clean checkout without network or benchmark data.
function shop(): RetailScenario {
  const user = {
    user_id: 'test-user', name: customer, address, email, orders: ['#D', '#P'],
    payment_methods: {
      original: { source: 'credit_card' }, other: { source: 'credit_card' }, gift: { source: 'gift_card', balance: 0 },
    },
  }
  return {
    task: {
      id: 'fixture',
      user_scenario: { instructions: { known_info: email, reason_for_call: 'Return both pens.' } },
      evaluation_criteria: { actions: [{ name: returning, arguments: refund }] },
    },
    user,
    orders: user.orders.map((order_id, i) => ({
      order_id, user_id: user.user_id, address, status: i ? 'pending' : 'delivered',
      items: ['a', 'b'].map(item_id => ({ item_id, price: 1, name: 'Pen' })),
      payment_history: [{ transaction_type: 'payment', amount: 2, payment_method_id: i ? 'gift' : 'original' }],
    })),
  }
}

async function call(c: EvalCase, name: string, args: Record<string, unknown>) {
  const tool = c.tools?.find(t => t.name === name)
  assert.ok(tool)
  return await tool.execute(args) as Record<string, unknown>
}

test('Retail protects account and order access, rejects fabricated evidence and isolates each run', async () => {
  const source = shop()
  const a = retailCase(source), b = retailCase(source)
  const order = { order_id: '#D' }
  assert.ok((await call(a, lookup, order)).error)
  assert.ok((await call(a, 'find_user_id_by_name_zip', { ...customer, zip: '55555' })).error)
  assert.ok((await call(a, lookup, order)).error)
  await call(a, 'find_user_id_by_name_zip', { ...customer, zip: address.zip })
  assert.ok((await call(a, 'get_user_details', { user_id: 'stranger' })).error)
  assert.ok((await call(a, lookup, { order_id: '#other' })).error)
  assert.ok((await call(a, returning, refund)).error)
  assert.equal((await a.score('Returned.', [{ name: returning, args: refund, output: { status: 'return requested' } }])).passed, false)
  const details = await call(a, lookup, order)
  details.status = 'pending'
  assert.equal((await call(a, lookup, order)).status, 'delivered')
  for (const args of [
    { ...refund, item_ids: [] }, { ...refund, item_ids: ['a', 'a'] }, { ...refund, item_ids: ['a', 'z'] },
    { ...refund, extra: 'bad' }, { ...refund, payment_method_id: 'other' }, { ...refund, payment_method_id: 'toString' },
  ]) assert.ok((await call(a, returning, args)).error)
  const result = await call(a, returning, { ...refund, item_ids: ['b', 'a'] })
  assert.equal(result.status, 'return requested')
  assert.deepEqual(result.return_items, ['a', 'b'])
  assert.ok((await call(a, returning, refund)).error)
  assert.equal((await a.score('Done', [])).passed, true)
  assert.ok((await call(b, lookup, order)).error)
  assert.equal((await b.score('Done', [])).passed, false)
  assert.equal(source.orders[0].status, 'delivered')
})

test('Retail rejects the wrong valid refund target, a partial return and any extra successful write', async () => {
  for (const args of [{ ...refund, payment_method_id: 'gift' }, { ...refund, item_ids: ['a'] }, refund]) {
    const c = retailCase(shop())
    await call(c, 'find_user_id_by_email', { email })
    await call(c, lookup, { order_id: '#D' })
    assert.equal((await call(c, returning, args)).status, 'return requested')
    if (args === refund) {
      await call(c, lookup, { order_id: '#P' })
      const cancel = { order_id: '#P', reason: 'ordered by mistake' }
      const changed = await call(c, 'cancel_pending_order', cancel)
      assert.equal(changed.status, 'cancelled')
      assert.deepEqual((changed.payment_history as unknown[])[1], {
        transaction_type: 'refund', amount: 2, payment_method_id: 'gift',
      })
      const profile = await call(c, 'get_user_details', { user_id: 'test-user' })
      assert.deepEqual((profile.payment_methods as Record<string, unknown>).gift, { source: 'gift_card', balance: 2 })
    }
    assert.equal((await c.score('Done', [])).passed, false)
  }
})

test('Retail synthetic shop executes through the harness without sending the answer key', async () => {
  const steps = [
    { name: 'find_user_id_by_email', args: { email } },
    { name: 'get_user_details', args: { user_id: 'test-user' } },
    { name: lookup, args: { order_id: '#D' } },
    { name: returning, args: { ...refund } },
  ]
  const result = await runEvaluation('retail', retailCase(shop()), async packet => {
    assert.doesNotMatch(JSON.stringify(packet), /evaluation_criteria|action_id|user_scenario/u)
    if (packet.turn === 1) assert.doesNotMatch(JSON.stringify(packet), /#D|test-user/u)
    const step = steps[packet.turn - 1]
    return step ? { calls: [step] } : { answer: 'Your return was requested.' }
  })
  assert.equal(result.trace.length, 4)
  assert.equal(result.score.passed, true, result.score.reason)
})

test('Retail validates both digests and projects all customer orders independent of the answer key', () => {
  assert.throws(() => verify(Buffer.alloc(0), Buffer.alloc(0)), /校验失败/u)
  const { task, user, orders } = shop()
  const db = { users: { client: user }, orders: Object.fromEntries(orders.map(o => [o.order_id, o])) }
  const t = { ...task, id: ids[0], evaluation_criteria: { actions: [] } }
  assert.deepEqual(project([t], db), [{ task: t, user, orders }])
  assert.throws(() => project([t], { ...db, users: { client: user, duplicate: user } }), /唯一/u)
})

// Replay checks the host fixtures alone. No model, responder, evaluation queue or score report is involved.
test('Retail pinned data can realize each reference change and never exposes those keys in the prompt',
  { skip: !existsSync(cache) && !existsSync(license) && 'Run node scripts/evals/retail/download.ts first.' }, async () => {
    const fixtures = load()
    assert.deepEqual(fixtures.map(f => f.task.id), ids)
    assert.throws(() => verify(readFileSync(cache), Buffer.alloc(0)), /校验失败/u)
    const all = cases()
    for (const [index, { task, user }] of fixtures.entries()) {
      const c = all[index]
      assert.equal(c.id, task.id)
      assert.doesNotMatch(JSON.stringify(c), /evaluation_criteria|action_id|payment_method_id":"[^"]+"|nl_assertions/u)
      assert.equal(c.prompt.includes(user.user_id), false)
      assert.equal((await c.score('Already done', [])).passed, false)
      const { known_info } = task.user_scenario.instructions
      if (known_info.includes(user.email)) await call(c, 'find_user_id_by_email', { email: user.email })
      else await call(c, 'find_user_id_by_name_zip', { ...user.name, zip: user.address.zip })
      const changes = task.evaluation_criteria.actions.filter(a => !/^(find|get)_/u.test(a.name))
      for (const action of changes.reverse()) {
        const { order_id } = action.arguments
        await call(c, lookup, { order_id })
        const changed = await call(c, action.name, action.arguments)
        assert.equal(changed.order_id, order_id)
        if (action.name === 'modify_pending_order_address') {
          assert.deepEqual({ order_id, ...changed.address as object }, action.arguments)
        }
      }
      assert.equal((await c.score('Done', [])).passed, true, c.id)
    }
  })
