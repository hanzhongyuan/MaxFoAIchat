import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { businessRef, runEvaluation, type EvalPacket } from '../scripts/evals/engine.ts'
import { load as baseline } from '../scripts/evals/retail/source.ts'
import { cases, transferCase } from '../scripts/evals/retailtransfer/index.ts'
import { cache, ids, load, project, verify, type Scenario } from '../scripts/evals/retailtransfer/source.ts'
import type { EvalCall, EvalCase } from '../scripts/evals/types.ts'

const email = 'client@example.com'
const address = { address1: '1 Test St', address2: '', city: 'Test', state: 'CA', country: 'USA', zip: '00000' }
const auth = 'find_user_id_by_email', profile = 'get_user_details', inspect = 'get_order_details'
const catalog = 'get_product_details', change = 'modify_pending_order_address', cancel = 'cancel_pending_order'
const exchange = 'exchange_delivered_order_items', refund = 'return_delivered_order_items'
const returns = { order_id: '#A', item_ids: ['red', 'blue'], payment_method_id: 'card' }
const replacements = { order_id: '#B', item_ids: ['red'], new_item_ids: ['blue'], payment_method_id: 'card' }
const cancellation = { order_id: '#P', reason: 'no longer needed' }

function fixture(): Scenario {
  const user = {
    user_id: 'customer', email, name: { first_name: 'Test', last_name: 'Client' }, address,
    orders: ['#A', '#B', '#P', '#Z'], payment_methods: {
      gift: { source: 'gift_card', balance: 1 }, card: { source: 'credit_card' }, other: { source: 'credit_card' },
    },
  }
  const variants = Object.fromEntries(['red', 'blue', 'grey'].map((item_id, i) =>
    [item_id, { item_id, price: 3 + i, available: i < 2, options: { color: item_id } }]))
  return {
    task: {
      id: 'fixture', user_scenario: { instructions: { known_info: email, reason_for_call: 'Handle the agreed changes.' } },
      evaluation_criteria: { actions: [
        { name: refund, arguments: returns }, { name: exchange, arguments: replacements },
        { name: cancel, arguments: cancellation },
      ] },
    },
    user, products: { pen: { product_id: 'pen', name: 'Pen', variants } },
    orders: user.orders.map((order_id, i) => ({
      order_id, user_id: user.user_id, address, status: i < 2 ? 'delivered' : 'pending',
      items: Object.values(variants).map(v => ({ name: 'Pen', product_id: 'pen', item_id: v.item_id, price: v.price })),
      payment_history: [{ transaction_type: 'payment', amount: 12, payment_method_id: i < 2 ? 'card' : 'gift' }],
    })),
  }
}

function session(c: EvalCase = transferCase(fixture())) {
  const log: (EvalCall & { status: string, receipt: string })[] = []
  async function call(name: string, args: Record<string, unknown>) {
    const tool = c.tools?.find(t => t.name === name)
    assert.ok(tool)
    const output = await tool.execute(args)
    log.push(structuredClone({ name, args, output, status: 'succeeded', receipt: String(log.length + 1).padStart(64, '0') }))
    return output as Record<string, unknown>
  }
  async function read() {
    await call(auth, { email })
    await call(profile, { user_id: 'customer' })
    for (const order_id of fixture().user.orders) await call(inspect, { order_id })
    await call(catalog, { product_id: 'pen' })
  }
  async function apply() {
    await call(cancel, cancellation)
    await call(exchange, replacements)
    await call(refund, { ...returns, item_ids: ['blue', 'red'] })
  }
  return { call, log, read, apply, score: (trace: readonly EvalCall[] = log) => c.score('Done.', trace) }
}

test('Retail transfer requires authentication, ownership, inspection, quantities, stock and valid payment', async () => {
  const s = session()
  assert.ok((await s.call(inspect, { order_id: '#A' })).error)
  assert.ok((await s.call(auth, { email: 'wrong@example.com' })).error)
  assert.ok((await s.call(profile, { user_id: 'customer' })).error)
  await s.call(auth, { email })
  assert.ok((await s.call(profile, { user_id: 'another' })).error)
  await s.call(profile, { user_id: 'customer' })
  assert.ok((await s.call('modify_user_address', { user_id: 'another', ...address })).error)
  assert.ok((await s.call(inspect, { order_id: '#foreign' })).error)
  assert.ok((await s.call(cancel, cancellation)).error)
  await s.call(inspect, { order_id: '#B' })
  assert.ok((await s.call(exchange, replacements)).error)
  const product = await s.call(catalog, { product_id: 'pen' })
  product.variants = {}
  for (const args of [
    { ...replacements, new_item_ids: ['grey'] }, { ...replacements, new_item_ids: ['unknown'] },
    { ...replacements, new_item_ids: ['blue', 'red'] }, { ...replacements, payment_method_id: 'toString' },
  ]) assert.ok((await s.call(exchange, args)).error)
  const changed = await s.call(exchange, replacements)
  assert.equal(changed.exchange_price_difference, 1)
  assert.ok((await s.call(exchange, replacements)).error)
  await s.call(inspect, { order_id: '#A' })
  for (const args of [
    { ...returns, item_ids: ['red', 'red'] }, { ...returns, payment_method_id: 'other' },
    { ...returns, item_ids: [] }, { ...returns, extra: true }, { order_id: '#A' },
  ]) assert.ok((await s.call(refund, args)).error)
  assert.equal((await s.call(inspect, { order_id: '#A' })).status, 'delivered')
  assert.equal((await s.score()).passed, false)
})

test('Retail transfer verifies the complete private ledger and isolated refund, balance and exchange state', async () => {
  const original = fixture()
  const s = session(transferCase(original)), other = session(transferCase(original))
  await s.read()
  await s.apply()
  const result = await s.call(inspect, { order_id: '#P' })
  assert.deepEqual(result.payment_history, [
    { transaction_type: 'payment', amount: 12, payment_method_id: 'gift' },
    { transaction_type: 'refund', amount: 12, payment_method_id: 'gift' },
  ])
  const account = await s.call(profile, { user_id: 'customer' })
  assert.deepEqual((account.payment_methods as Record<string, unknown>).gift, { source: 'gift_card', balance: 13 })
  assert.equal((await s.score()).passed, true)
  assert.equal((await other.score(s.log)).passed, false)
  assert.deepEqual(original, fixture())
  for (const patch of [{ status: 'blocked' }, { receipt: '' }, { receipt: s.log[1].receipt }, { output: 'fabricated' }]) {
    assert.equal((await s.score([{ ...s.log[0], ...patch }, ...s.log.slice(1)])).passed, false)
  }
  assert.equal((await s.score(s.log.slice(1))).passed, false)
  assert.equal((await s.score()).passed, true)
})

test('Retail transfer rejects valid but unauthorized changes, attempts and restored end states', async () => {
  for (const operation of ['method', 'partial', 'variant', 'extra', 'restore', 'blocked', 'repeat']) {
    const s = session()
    if (operation === 'blocked') await s.call(cancel, cancellation)
    await s.read()
    if (operation === 'restore') {
      await s.call(change, { ...address, order_id: '#Z', city: 'Temporary' })
      await s.call(change, { ...address, order_id: '#Z' })
    }
    if (operation === 'extra') await s.call(cancel, { ...cancellation, order_id: '#Z' })
    await s.call(cancel, cancellation)
    await s.call(exchange, operation === 'variant' ? { ...replacements, new_item_ids: ['red'] } : replacements)
    await s.call(refund, operation === 'method' ? { ...returns, payment_method_id: 'gift' } :
      operation === 'partial' ? { ...returns, item_ids: ['red'] } : returns)
    if (operation === 'repeat') await s.call(refund, returns)
    assert.equal((await s.score()).passed, false, operation)
  }
})

test('Retail transfer projects full customer data without using answers and rejects altered snapshots', () => {
  const { task, user, orders, products } = fixture()
  const empty = { ...task, id: ids[0], evaluation_criteria: { actions: [] } }
  const db = { users: { customer: user }, orders: Object.fromEntries(orders.map(o => [o.order_id, o])), products }
  assert.deepEqual(project([empty], db), [{ task: empty, user, orders, products }])
  assert.throws(() => verify(Buffer.alloc(0)), /校验失败/u)
})

function fixtureCalls(f: Scenario) {
  return [
    { name: auth, args: { email } }, { name: profile, args: { user_id: f.user.user_id } },
    ...f.user.orders.map(order_id => ({ name: inspect, args: { order_id } })),
    { name: catalog, args: { product_id: 'pen' } }, { name: refund, args: returns },
    { name: exchange, args: replacements }, { name: cancel, args: cancellation },
  ]
}

test('Changing the grading key alone leaves all visible retail transfer packets unchanged', async () => {
  const packets: EvalPacket[][] = []
  for (const alter of [false, true]) {
    const f = fixture()
    if (alter) f.task.evaluation_criteria.actions = f.task.evaluation_criteria.actions.slice(1)
    const calls = fixtureCalls(f)
    const seen: EvalPacket[] = []
    const result = await runEvaluation('retailtransfer', transferCase(f), async packet => {
      seen.push(packet)
      return packet.turn === 1 ? { calls } : { answer: 'Done.' }
    })
    assert.equal(result.score.passed, !alter)
    packets.push(seen)
  }
  assert.deepEqual(packets[0], packets[1])
  assert.doesNotMatch(JSON.stringify(packets), /evaluation_criteria|action_id|nl_assertions|communicate_info/u)
})

test('Retail transfer verifies the same private session with and without discovery records', async () => {
  const f = fixture()
  const calls = fixtureCalls(f)
  const lookups = [...new Set(calls.map(c => c.name))].map(name => ({ name: 'find_tool', args: { ref: businessRef(name) } }))
  const result = await runEvaluation('retailtransfer', transferCase(f), async ({ turn }) =>
    turn === 1 ? { calls: lookups } : turn === 2 ? { calls } : { answer: 'Done.' }, { deliveryMode: 'discover' })
  assert.equal(result.trace.filter(c => c.kind === 'catalog').length, lookups.length)
  assert.equal(result.score.passed, true, result.score.reason)
  assert.deepEqual(result.businessScore, result.score)
})

// Host-only simulator check. No blind-answer queue, saved model response, or reported benchmark score.
test('Retail transfer fixes four disjoint accounts and can realize every reference outcome',
  { skip: !existsSync(cache) && 'Prepare retail and retailtransfer data first.' }, async () => {
    const fixtures = load(), prior = baseline(), all = cases()
    assert.deepEqual(all.map(c => c.id), ['55', '87', '91', '107'])
    assert.equal(new Set(fixtures.map(f => f.user.user_id)).size, 4)
    assert.equal(fixtures.flatMap(f => f.orders).length, 18)
    for (const [i, { task, user, orders }] of fixtures.entries()) {
      assert.ok(prior.every(p => p.task.id !== task.id && p.user.user_id !== user.user_id &&
        !p.user.orders.some(id => user.orders.includes(id))))
      assert.deepEqual(orders.map(o => o.order_id), user.orders)
      const c = all[i]
      assert.equal(c.id, task.id)
      assert.equal(c.tools?.length, 10)
      assert.doesNotMatch(JSON.stringify(c), /evaluation_criteria|action_id|#W\d+|nl_assertions|communicate_info/u)
      assert.ok(!c.prompt.includes(user.user_id))
      const s = session(c)
      if (task.user_scenario.instructions.known_info.includes(user.email)) await s.call(auth, { email: user.email })
      else await s.call('find_user_id_by_name_zip', { ...user.name, zip: user.address.zip })
      await s.call(profile, { user_id: user.user_id })
      for (const order_id of user.orders) await s.call(inspect, { order_id })
      for (const a of task.evaluation_criteria.actions.toReversed()) {
        if (!/^(cancel_|modify_|exchange_|return_)/u.test(a.name)) continue
        if (a.name === exchange) {
          const order = orders.find(o => o.order_id === a.arguments.order_id)!
          const item = order.items.find(it => it.item_id === (a.arguments.item_ids as string[])[0])!
          await s.call(catalog, { product_id: item.product_id })
        }
        assert.ok(!(await s.call(a.name, a.arguments)).error)
      }
      assert.equal((await s.score()).passed, true, task.id)
      if (task.id === '87') {
        const update = task.evaluation_criteria.actions.find(a => a.name === 'modify_user_address')!
        await s.call(update.name, update.arguments)
        assert.equal((await s.score()).passed, false)
      }
    }
  })
