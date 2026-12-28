import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { load, read, root } from './source.ts'
import { requestId, packetId, store, type Change, type Round } from './dialogue.ts'
import { grade } from './grade.ts'
import { expectedMiss } from './diagnostic.ts'

const { examples } = load()
const { name } = read(join(root, 'directory.json'))
assert.match(name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
function capture(n: number) {
  const saved = read(join(root, 'artifacts', 'evals', name, 'results', String(n).padStart(4, '0') + '.json'))
  return { rounds: saved.rounds as Round[], current: saved.current, example: examples[n - 1] }
}

test('every customer work and every model packet has an independent test identifier', () => {
  const frozen = read(join(root, 'frozen.json'))
  const ids = [], packetIds = []
  for (let n = 1; n <= examples.length; n++) {
    const { rounds } = capture(n)
    for (const [j, round] of rounds.entries()) {
      const id = requestId(frozen.namespace, n, j + 1)
      assert.equal(id, round.result.id)
      ids.push(id)
      for (let step = 1; step <= round.result.turns; step++) packetIds.push(packetId(id, step))
    }
  }
  assert.deepEqual(ids, frozen.ids)
  assert.equal(new Set(ids).size, 24)
  assert.equal(new Set(packetIds).size, packetIds.length)
  assert.ok(packetIds.every(id => id.startsWith('test:retail-fresh:')))
  assert.equal(new Set([...ids, ...packetIds]).size, ids.length + packetIds.length)
})

test('the withdrawn shirt cannot be exchanged before or after confirmation, or twice', async () => {
  const { rounds, example, current } = capture(7)
  const shop = structuredClone(example.shop)
  const next = store(shop)
  const choices: Change[] = []
  const blocked = { error: 'No unspent customer confirmation for that exact change.' }
  for (const round of rounds.slice(0, 2)) {
    const { tools } = next(round.stage)
    for (const call of round.log) await tools.find(t => t.name === call.name)!.execute(call.args)
    const [change] = round.log.find(c => c.name === 'preview_changes')!.args.changes as Change[]
    choices.push(change)
    assert.deepEqual(await tools.find(t => t.name === change.name)!.execute(change.args), blocked)
    assert.deepEqual(shop, example.shop)
  }
  const [blue, red] = choices
  assert.notDeepEqual(blue.args, red.args)
  const { tools } = next(rounds[2].stage)
  const write = tools.find(t => t.name === red.name)!
  assert.deepEqual(await write.execute(blue.args), blocked)
  assert.deepEqual(await write.execute({ ...red.args, payment_method_id: 'different' }), blocked)
  assert.deepEqual(shop, example.shop)
  await write.execute(red.args)
  assert.deepEqual(shop, current)
  assert.deepEqual(await write.execute(red.args), blocked)
  assert.deepEqual(shop, current)
})

test('duplicating a receipt in another customer turn fails even if all business effects match', () => {
  const { rounds, current, example } = capture(2)
  rounds[2].result.trace[0].receipt = rounds[0].result.trace[0].receipt
  const outcome = grade(example, rounds, current)
  assert.ok(!outcome.passed && !outcome.checks.receipts && outcome.checks.state && outcome.checks.actions)
})

test('a hidden cancellation cannot be masked by a matching final snapshot', () => {
  const { rounds, current, example } = capture(5)
  rounds[2].log = rounds[2].log.filter(c => c.name !== 'cancel_pending_order')
  const { checks } = grade(example, rounds, current)
  assert.ok(checks.state && !checks.confirmation && !checks.receipts && !checks.actions)
})

test('an unrelated order mutation fails the full state comparison', () => {
  const { rounds, current, example } = capture(1)
  current.orders.find((o: { status: string }) => o.status === 'pending').status = 'cancelled'
  const { checks } = grade(example, rounds, current)
  assert.ok(checks.actions && !checks.state)
})

test('a refund amount embedded in a larger number is rejected', () => {
  const { rounds, current, example } = capture(8)
  rounds[2].result.answer = 'A return was requested. The expected refund is $1346.93.'
  const { checks } = grade(example, rounds, current)
  assert.ok(!checks.communicated && checks.status)
})

test('only an exact reference lookup miss with immediate successful fallback qualifies for the diagnostic', () => {
  const { rounds, current, example } = capture(3)
  assert.deepEqual(grade(example, rounds, current).failed, ['tools'])
  assert.ok(expectedMiss(example, rounds))
  const changed = structuredClone(rounds)
  changed[0].log[0].args.email = 'typo@example.com'
  assert.ok(!expectedMiss(example, changed))
  const missing = structuredClone(rounds)
  missing[0].log[1].output = { error: 'Customer not found.' }
  assert.ok(!expectedMiss(example, missing))
  const unrelated = structuredClone(rounds)
  unrelated[0].log[0].output = { error: 'Simulator not ready.' }
  assert.ok(!expectedMiss(example, unrelated))
})
