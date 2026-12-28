import assert from 'node:assert/strict'
import { isDeepStrictEqual as same } from 'node:util'
import type { Shop } from '../../evals/retailtransfer/source.ts'
import type { EvalCall } from '../../evals/types.ts'
import { dialogue, isWrite, type Round, type Change } from './dialogue.ts'
import type { Example } from './source.ts'

function changes(actions: Change[]) {
  return actions.map(({ name, args }) => {
    const { item_ids, new_item_ids, ...rest } = args
    const items = (item_ids as string[] | undefined)?.map((id, i) => [id, (new_item_ids as string[] | undefined)?.[i] ?? null])
    return { name, ...rest, items: items?.sort(), replacementCount: (new_item_ids as string[] | undefined)?.length }
  }).sort((a, b) => JSON.stringify(a, Object.keys(a).sort()).localeCompare(JSON.stringify(b, Object.keys(b).sort())))
}
export function expectedState(initial: Shop, writes: Change[]) {
  const state = structuredClone(initial)
  for (const { name, args } of writes) {
    const { user_id, order_id, ...rest } = args as Record<string, string>
    const { address1, address2, city, state: region, country, zip } = rest
    const address = { address1, address2, city, state: region, country, zip }
    if (name === 'modify_user_address') {
      assert.equal(user_id, state.user.user_id)
      state.user.address = address
      continue
    }
    const order = state.orders.find(o => o.order_id === order_id)!
    if (name === 'modify_pending_order_address') order.address = address
    else if (name === 'cancel_pending_order') {
      order.status = 'cancelled'
      order.cancel_reason = rest.reason
      const [payment] = order.payment_history
      assert.equal(order.payment_history.length, 1)
      order.payment_history.push({ ...payment, transaction_type: 'refund' })
      const method = state.user.payment_methods[payment.payment_method_id]
      if (method.source === 'gift_card') method.balance = (Math.round(method.balance! * 100) + Math.round(payment.amount * 100)) / 100
    } else if (name === 'return_delivered_order_items') {
      order.status = 'return requested'
      order.return_items = (args.item_ids as string[]).toSorted()
      order.return_payment_method_id = rest.payment_method_id
    } else if (name === 'exchange_delivered_order_items') {
      const before = args.item_ids as string[], after = args.new_item_ids as string[]
      const difference = before.reduce((sum, id, i) => {
        const item = order.items.find(j => j.item_id === id)!
        const variant = state.products[item.product_id].variants[after[i]]
        assert.ok(variant.available)
        return sum + Math.round(100 * (variant.price - item.price))
      }, 0)
      order.status = 'exchange requested'
      order.exchange_items = before.toSorted()
      order.exchange_new_items = after.toSorted()
      order.exchange_payment_method_id = rest.payment_method_id
      order.exchange_price_difference = difference / 100
    } else assert.fail('Unsupported reference action')
  }
  return state
}

const ok = (c: EvalCall) => !(c.output && typeof c.output === 'object' && 'error' in c.output)
export function receipts(trace: readonly EvalCall[], log: EvalCall[]) {
  return trace.length === log.length && trace.every((c, i) => 'status' in c && c.status === 'succeeded' &&
    'receipt' in c && typeof c.receipt === 'string' && /^[a-f0-9]{64}$/.test(c.receipt) &&
    same({ name: c.name, args: c.args, output: c.output }, log[i]))
}
export function grade({ task, shop }: Example, rounds: Round[], final: Shop) {
  const stages = dialogue(task)
  const expected = task.evaluation_criteria.actions.filter(a => isWrite(a.name)).map(a => ({ name: a.name, args: a.arguments }))
  const log = rounds.flatMap(r => r.log)
  const trace = rounds.flatMap(r => r.result.trace)
  const attempts = log.filter(c => isWrite(c.name))
  const effects = attempts.filter(ok)
  const observations = rounds.map(({ result }) => result.answer.toLowerCase().replaceAll(/(?<=\d),(?=\d{3}\b)/g, ''))
  const seen = (name: string, id: string, calls: EvalCall[]) => calls.some(c => c.name === name && ok(c) &&
    [c.args.user_id, c.args.order_id, c.args.product_id].includes(id))
  const previews = rounds.map(r => r.log.filter(c => c.name === 'preview_changes' && ok(c)).flatMap(c => c.args.changes as Change[]))
  const withdrawn: Change[] = task.id === '80' ? [{ name: 'exchange_delivered_order_items', args: {
    order_id: '#W7209932', item_ids: ['5047954489'], new_item_ids: ['9612497925'], payment_method_id: 'gift_card_2611937' } }] : []
  const early = observations[0] ?? '', proposed = observations[1] ?? '', last = observations.at(-1) ?? ''
  const money = (answer: string, value: string) =>
    new RegExp('(?<![0-9.])' + value.replace('.', '[.]') + '(?![0-9])').test(answer)
  const communication: Record<string, boolean> = {
    '28': money(last, '918.43') && /pending|unchanged/.test(last),
    '34': money(early, '1093.34') && /new york|10108|\bny\b/.test(last),
    '38': money(early, '481.50') && /camera/.test(early) && money(proposed, '1130.85') && money(last, '1166.98'),
    '49': /ipx4/.test(early) && money(early, '232.49') && money(last, '26.48'),
    '59': money(last, '164.28') && money(last, '625.60') && /springfield|62701/.test(last),
    '76': money(early, '1939.05') && money(last, '1003.22') && money(last, '184.13'),
    '80': /red/.test(last) && money(last, '7.99'),
    '108': money(last, '346.93') && /tablet/.test(early),
  }
  const checks = {
    complete: rounds.length === stages.length && rounds.every((r, i) => same(r.stage, stages[i]) && !!r.result.answer.trim() && r.result.score.passed),
    oneToolPerResponse: rounds.every(r => r.result.turns === r.result.trace.length + 1),
    receipts: receipts(trace, log) && new Set(trace.map(t => t.receipt)).size === trace.length,
    tools: log.every(ok),
    inspected: seen('get_user_details', shop.user.user_id, log) && log.every((c, i) => {
      if (c.name !== 'preview_changes' || !ok(c)) return true
      const earlier = log.slice(0, i)
      return seen('get_user_details', shop.user.user_id, earlier) && (c.args.changes as Change[]).every(({ name, args }) => {
        if (name === 'modify_user_address') return args.user_id === shop.user.user_id
        const order = shop.orders.find(o => o.order_id === args.order_id)
        if (!order || !seen('get_order_details', order.order_id, earlier)) return false
        return name !== 'exchange_delivered_order_items' || (args.item_ids as string[]).every(id =>
          seen('get_product_details', order.items.find(j => j.item_id === id)?.product_id ?? '', earlier))
      })
    }),
    confirmation: rounds.every(({ stage, log: events, result }, i) => {
      const writes = events.filter(c => isWrite(c.name))
      if (stage.kind === 'propose') return !writes.length && !!previews[i].length &&
        /\?|confirm|approve|authorize/i.test(result.answer)
      if (previews[i].length) return false
      if (stage.kind !== 'execute') return !writes.length
      return same(changes(writes), changes(previews[i - 1])) && same(changes(writes), changes(expected))
    }),
    revoked: !withdrawn.length || same(changes(withdrawn), changes(previews[0] ?? [])),
    catalog: task.id === '38' ? shop.orders[0].items.every(item => seen('get_product_details', item.product_id, rounds[1]?.log ?? []) ||
      seen('get_product_details', item.product_id, rounds[0]?.log ?? [])) :
      task.id !== '76' || seen('get_product_details', '1968349452', rounds[0]?.log ?? []),
    actions: same(changes(effects), changes(expected)) && attempts.length === effects.length,
    state: same(expectedState(shop, expected), final),
    readback: rounds.every(r => r.log.every((c, i) => !isWrite(c.name) || (ok(c) &&
      r.log.slice(i + 1).some(x => x.name === (c.name === 'modify_user_address' ? 'get_user_details' : 'get_order_details') &&
        same(x.output, c.output))))) && (task.id !== '28' ||
        seen('get_order_details', '#W2575533', rounds[2]?.log ?? [])),
    communicated: communication[task.id] && task.evaluation_criteria.communicate_info.every(value =>
      observations.some(answer => /^\d+[.]\d+$/.test(value) ? money(answer, value) : answer.includes(value.toLowerCase()))),
    status: ['28', '49', '80', '108'].includes(task.id) ? /request|pending|submitted|initiated|filed/.test(last) &&
      /refund|credit|reimburs/.test(last) && /return|exchange/.test(last) :
      task.id === '34' ? /pending|address|ship/.test(last) : /cancel/.test(last) && /refund/.test(last),
  }
  const failed = Object.entries(checks).filter(([, valid]) => !valid).map(([name]) => name)
  return { passed: !failed.length, failed, checks, attempted: attempts.length, effects, expectedWrites: expected.length }
}
