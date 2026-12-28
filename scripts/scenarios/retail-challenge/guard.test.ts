import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { store, type Change, type Round } from './dialogue.ts'
import { grade } from './grade.ts'
import { requestId } from './replay.ts'
import { load, read, root } from './source.ts'

const { examples } = load()
const entry = read(join(root, 'directory.json'))
assert.match(entry.name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
const saved = (n: number) => read(join(root, 'artifacts', 'evals', entry.name, 'results', String(n).padStart(4, '0') + '.json'))

test('every customer turn has an independent work identity in the corrected adapter', () => {
  const turns = examples.flatMap((_, i) => saved(i + 1).rounds.map((_: unknown, j: number) => requestId(i + 1, j + 1)))
  assert.equal(turns.length, 22)
  assert.equal(new Set(turns).size, turns.length)
})
test('unconfirmed and withdrawn cancellation cannot refund the order', async () => {
  const old = saved(5)
  const rounds: Round[] = old.rounds
  const shop = structuredClone(examples[4].shop)
  const next = store(shop)
  const first = next(rounds[0].stage)
  const offer = rounds[0].log.find(c => c.name === 'preview_changes')!
  const [cancel] = offer.args.changes as Change[]
  for (const call of rounds[0].log) await first.tools.find(t => t.name === call.name)!.execute(call.args)
  const blocked = { error: 'No unspent customer confirmation for that exact change.' }
  assert.deepEqual(await first.tools.find(t => t.name === cancel.name)!.execute(cancel.args), blocked)
  const revoked = next(rounds[1].stage)
  assert.deepEqual(await revoked.tools.find(t => t.name === cancel.name)!.execute(cancel.args), blocked)
  assert.deepEqual(shop, examples[4].shop)
})
test('a preview binds the exact arguments and can be consumed only once', async () => {
  const rounds: Round[] = saved(1).rounds
  const shop = structuredClone(examples[0].shop)
  const next = store(shop)
  const propose = next(rounds[0].stage)
  for (const call of rounds[0].log) await propose.tools.find(t => t.name === call.name)!.execute(call.args)
  const approved = next(rounds[1].stage)
  const { name, args } = rounds[1].log.find(c => c.name === 'exchange_delivered_order_items')!
  const tool = approved.tools.find(t => t.name === name)!
  const denied = { error: 'No unspent customer confirmation for that exact change.' }
  assert.deepEqual(await tool.execute({ ...args, new_item_ids: (args.new_item_ids as string[]).toReversed() }), denied)
  assert.deepEqual(shop, examples[0].shop)
  await tool.execute(args)
  assert.deepEqual(await tool.execute(args), denied)
  assert.deepEqual(shop, saved(1).current)
})
test('a final state alone cannot conceal the two opposing profile edits', () => {
  const old = saved(4)
  const rounds: Round[] = old.rounds
  for (const r of rounds) r.log = r.log.filter(c => c.name !== 'modify_user_address')
  const { checks } = grade(examples[3], rounds, old.current)
  assert.ok(checks.state && !checks.actions && !checks.confirmation && !checks.receipts)
})
