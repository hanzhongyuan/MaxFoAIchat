import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { load as baseline, revision, type RetailTask } from '../../evals/retail/source.ts'
import { load as transfer, type Shop, type Order } from '../../evals/retailtransfer/source.ts'

import { load as challenge } from '../retail-challenge/source.ts'
import { license } from '../../evals/retail/source.ts'

export const ids = ['28', '34', '38', '49', '59', '76', '80', '108']
export const pairs = [[1, 7], [2, 6], [3, 8], [4, 5]]
export const root = resolve(import.meta.dirname, '../../../artifacts/retail-fresh')
const upstream = resolve(import.meta.dirname, '../../evals/retailtransfer/.cache/upstream')
const hashes = {
  'tasks.json': '76e1fa649a359bef2d2fd30eae834b99d261d84e2e5d364856f6632fdf778dfd',
  'db.json': '413a65160adbdb5fde0ffc0015c49b6d70250b10c18128de169b597af7766765',
}
export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const read = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
function raw(name: keyof typeof hashes) {
  const data = readFileSync(join(upstream, name), 'utf8').replaceAll('\r\n', '\n').trimEnd()
  assert.equal(digest(data), hashes[name])
  return JSON.parse(data)
}

export type Task = RetailTask & { evaluation_criteria: { communicate_info: string[] } }
export type Example = { task: Task, shop: Shop }
export function load() {
  const previous = challenge()
  const prior = [...baseline(), ...transfer(), ...previous.examples.map(({ shop, task }) => ({ ...shop, task }))]
  assert.deepEqual(readFileSync(join(root, 'LICENSE')), readFileSync(license))
  const excluded = prior.map(p => p.task.id)
  const users = new Set(prior.map(p => p.user.user_id))
  const orders = new Set(prior.flatMap(p => p.user.orders))
  const history = join(root, '../evals')
  const seen = new Set<string>()
  for (const folder of readdirSync(history).filter(f => /^retail(transfer)?-/.test(f))) {
    const summary = join(history, folder, 'summary.json')
    if (!existsSync(summary)) continue
    for (const row of read(summary).cases) seen.add(row.id)
  }
  const oldChallenge = read(join(root, '../retail-challenge/audit.json'))
  const oldIds = oldChallenge.audit.map((row: {id: string}) => row.id)
  assert.deepEqual(oldIds, previous.plan.ids)
  for (const id of oldIds) seen.add(id)
  assert.deepEqual(seen, new Set(excluded))
  assert.equal(seen.size, 17)
  const tasks: Task[] = raw('tasks.json')
  const db: {users: Record<string, Shop['user']>, orders: Record<string, Order>, products: Shop['products']} = raw('db.json')
  assert.equal(new Set(tasks.map(t => t.id)).size, 114)
  const examples: Example[] = ids.map(id => {
    const task = tasks.find(t => t.id === id)!
    assert.ok(task && !seen.has(id))
    const info = task.user_scenario.instructions.known_info
    const matches = Object.values(db.users).filter(u => info.includes(u.email) ||
      (info.includes(u.name.first_name + ' ' + u.name.last_name) && info.includes(u.address.zip)))
    assert.equal(matches.length, 1)
    const [user] = matches
    assert.ok(!users.has(user.user_id))
    users.add(user.user_id)
    const own = user.orders.map(key => {
      assert.ok(!orders.has(key) && db.orders[key].user_id === user.user_id)
      orders.add(key)
      return db.orders[key]
    })
    const products = Object.fromEntries(own.flatMap(o => o.items.map(i => [i.product_id, db.products[i.product_id]])))
    return { task, shop: structuredClone({ user, orders: own, products }) }
  })
  const files = ['source.ts', 'dialogue.ts', 'grade.ts', 'run.ts', '../retail-challenge/source.ts', '../retail-challenge/dialogue.ts',
    '../../../src/harness/runtime/operations.ts', '../../../src/harness/runtime/identity.ts', '../../../src/harness/roles/common.ts',
    '../../evals/engine.ts',
    '../../evals/queue.ts', '../../evals/retailtransfer/shop.ts', '../../evals/retailtransfer/source.ts', '../../evals/retail/source.ts']
  const plan = { revision, hashes, total: tasks.length, excluded, ids, pairs, attempt: 1, deliveryMode: 'direct',
    selection: 'Targeted distinct users and orders. Cross-order returns, shipping, budget constraints, cancellations, variant matching, withdrawn proposal.',
    sources: Object.fromEntries(files.map(f => [f, digest(readFileSync(join(import.meta.dirname, f)))])),
    data: examples.map(({ task, shop }) => ({ id: task.id, orders: shop.orders.length, hash: digest(JSON.stringify({ task, shop })) })) }
  return { examples, plan }
}
