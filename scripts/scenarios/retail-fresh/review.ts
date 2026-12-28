import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Shop } from '../../evals/retailtransfer/source.ts'
import { type Round } from './dialogue.ts'
import { digest, load, read, root } from './source.ts'

// A separate check of financial changes and card suffix wording. No grading changes.
const { examples } = load()
const audit = read(join(root, 'audit.json'))
assert.match(audit.name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
const dir = join(root, 'artifacts', 'evals', audit.name)
const cents = (value: number) => Math.round(value * 100)
const claims = []
const movements = []
let answers = 0, cancellations = 0, returns = 0, exchanges = 0
for (const [i, { task, shop }] of examples.entries()) {
  const prefix = String(i + 1).padStart(4, '0')
  const { rounds, current }: { rounds: Round[], current: Shop } = read(join(dir, 'results', prefix + '.json'))
  assert.equal(digest(JSON.stringify(current)), audit.audit[i].finalStateHash)
  assert.equal(digest(JSON.stringify(rounds)), audit.audit[i].transcriptHash)
  const methods = Object.entries(shop.user.payment_methods)
  for (const [j, { result, last }] of rounds.entries()) {
    answers++
    const file = prefix + '-' + String(last).padStart(2, '0') + '.json'
    assert.equal(read(join(dir, 'answers', file)).answer, result.answer)
    for (const match of result.answer.matchAll(/\b(gift card|visa|mastercard|credit card) ending (?:in |with )?(\d{4})\b/gi)) {
      const [, label, suffix] = match
      const isGift = label.toLowerCase() === 'gift card'
      const matches = methods.filter(([, m]) => m.source === (isGift ? 'gift_card' : 'credit_card'))
      const explicit = matches.some(([, m]) => 'last_four' in m && m.last_four === suffix)
      const idOnly = !explicit && matches.some(([id]) => id.endsWith(suffix))
      claims.push({ task: task.id, customerTurn: j + 1, file, phrase: match[0], explicit, idOnly })
    }
  }
  for (const before of shop.orders) {
    const after = current.orders.find(o => o.order_id === before.order_id)!
    if (after.status === before.status) continue
    const refunds = after.payment_history.slice(before.payment_history.length)
    const base = { task: task.id, order: before.order_id, status: after.status }
    if (after.status === 'cancelled') {
      assert.equal(refunds.length, 1)
      assert.equal(refunds[0].transaction_type, 'refund')
      assert.equal(refunds[0].payment_method_id, before.payment_history[0].payment_method_id)
      const amount = cents(refunds[0].amount)
      assert.equal(amount, before.items.reduce((sum, item) => sum + cents(item.price), 0))
      cancellations += amount
      movements.push({ ...base, recordedRefundCents: amount })
    } else {
      assert.deepEqual(after.payment_history, before.payment_history)
      if (after.status === 'return requested') {
        const available = before.items.slice()
        const amount = after.return_items!.reduce((sum, id) => {
          const index = available.findIndex(item => item.item_id === id)
          assert.ok(index >= 0)
          return sum + cents(available.splice(index, 1)[0].price)
        }, 0)
        returns += amount
        movements.push({ ...base, requestedReturnCents: amount })
      } else {
        assert.equal(after.status, 'exchange requested')
        assert.equal(after.exchange_items!.length, 1)
        const item = before.items.find(v => v.item_id === after.exchange_items![0])!
        const replacement = shop.products[item.product_id].variants[after.exchange_new_items![0]]
        const amount = cents(item.price) - cents(replacement.price)
        assert.equal(amount, -cents(after.exchange_price_difference!))
        assert.deepEqual(current.user.payment_methods, shop.user.payment_methods)
        exchanges += amount
        movements.push({ ...base, requestedExchangeCreditCents: amount })
      }
    }
  }
}
const report = { postHocOnly: true, answers, claims, unsupported: claims.filter(c => !c.explicit).length,
  affectedTasks: [...new Set(claims.filter(c => !c.explicit).map(c => c.task))],
  totalsInCents: { recordedCancellationRefunds: cancellations, requestedReturns: returns, requestedExchangeCredits: exchanges },
  movements }
const output = join(root, 'review.json')
if (process.argv[2] === '--save') writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
else if (existsSync(output)) assert.deepEqual(report, read(output))
console.log(report)
