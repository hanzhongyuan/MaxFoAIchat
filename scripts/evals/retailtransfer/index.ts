import { isDeepStrictEqual } from 'node:util'
import type { EvalCall, EvalCase } from '../types.ts'
import { load, type Scenario, type Shop } from './source.ts'
import { shopTools } from './shop.ts'

const policy = [
  'Handle this customer request in the simulated store. Use tools to make the authorized changes and briefly report the result.',
  'Authenticate by email or name and ZIP first. If an email fails you may try another supplied address. Help only this customer.',
  'Read the customer profile before changes and inspect each order before acting on it. Check product variants before any exchange.',
  'Only pending orders allow shipping address changes or whole-order cancellation. Reserve "ordered by mistake" for accidental purchases.',
  'Updating the profile address does not change any orders. Only delivered orders allow a single return or exchange request per order.',
  'Returns go to the original payment method or a gift card on file. Exchanges require an available variant of the same product, including like-for-like replacements.',
  'The customer has confirmed all and only the requested changes, including stated conditions and price differences. Use the original payment method by default.',
  'No follow-up is possible. Do not attempt other changes or repeat a write, even if you plan to undo it.',
].join('\n')

const write = /^(cancel_|return_|exchange_|modify_)/u
type Action = { name: string, args: Record<string, unknown> }

// Across these four tasks each object has at most one authorized write. All exchanges are single-item.
function changes(actions: Action[]) {
  return actions.filter(a => write.test(a.name)).map(({ name, args }) => ({
    name, args: name === 'return_delivered_order_items' && Array.isArray(args.item_ids)
      ? { ...args, item_ids: args.item_ids.toSorted() } : args,
  })).sort((a, b) => String(a.args.order_id ?? a.args.user_id).localeCompare(String(b.args.order_id ?? b.args.user_id)))
}

// Derive a separate host-only reference state. Never invoke the simulated tools with reference actions.
function finalState(initial: Shop, actions: Action[]): Shop {
  const expected = structuredClone(initial)
  for (const { name, args } of actions) {
    const { order_id, user_id, ...fields } = args as Record<string, string>
    const { address1, address2, city, state, country, zip } = fields
    if (name === 'modify_user_address') {
      if (user_id !== expected.user.user_id) throw new Error('零售参考顾客不匹配')
      expected.user.address = { address1, address2, city, state, country, zip }
      continue
    }
    const order = expected.orders.find(o => o.order_id === order_id)
    if (!order) throw new Error('零售参考订单不匹配')
    if (name === 'modify_pending_order_address') {
      order.address = { address1, address2, city, state, country, zip }
    } else if (name === 'cancel_pending_order') {
      const [payment] = order.payment_history
      if (order.payment_history.length !== 1 || payment.transaction_type !== 'payment') throw new Error('零售参考支付不匹配')
      order.status = 'cancelled'
      order.cancel_reason = fields.reason
      order.payment_history.push({ ...payment, transaction_type: 'refund' })
      const method = expected.user.payment_methods[payment.payment_method_id]
      if (method.source === 'gift_card') method.balance = Math.round(((method.balance ?? 0) + payment.amount) * 100) / 100
    } else if (name === 'return_delivered_order_items') {
      order.status = 'return requested'
      order.return_items = (args.item_ids as string[]).toSorted()
      order.return_payment_method_id = fields.payment_method_id
    } else if (name === 'exchange_delivered_order_items') {
      const oldIds = args.item_ids as string[]
      const newIds = args.new_item_ids as string[]
      const old = order.items.find(item => item.item_id === oldIds[0])
      if (!old || oldIds.length !== 1 || newIds.length !== 1) throw new Error('零售参考换货不匹配')
      const replacement = expected.products[old.product_id].variants[newIds[0]]
      order.status = 'exchange requested'
      order.exchange_items = oldIds.slice()
      order.exchange_new_items = newIds.slice()
      order.exchange_payment_method_id = fields.payment_method_id
      order.exchange_price_difference = Number((replacement.price - old.price).toFixed(2))
    } else throw new Error('不支持的零售参考操作')
  }
  return expected
}

function verified(trace: readonly EvalCall[], log: EvalCall[]) {
  const receipts = new Set<string>()
  const business = trace.filter(c => c.name !== 'find_tool')
  return business.length === log.length && business.every((call, index) => {
    if (!('status' in call) || call.status !== 'succeeded' || !('receipt' in call) ||
      typeof call.receipt !== 'string' || !/^[a-f0-9]{64}$/u.test(call.receipt) || receipts.has(call.receipt) ||
      ('operationId' in call && call.operationId !== call.receipt)) return false
    receipts.add(call.receipt)
    const { name, args, output } = call
    return isDeepStrictEqual({ name, args, output }, log[index])
  })
}

export function transferCase(scenario: Scenario): EvalCase {
  const { task, ...shop } = structuredClone(scenario)
  const { known_info, reason_for_call } = task.user_scenario.instructions
  const request = reason_for_call.replace(/^\./u, '').replace(
    'If the agent asks for confirmation, do not say yes immediately, because you also want', 'You also want')
  const intended = changes(task.evaluation_criteria.actions.map(a => ({ name: a.name, args: a.arguments })))
  if (!intended.length || shop.orders.some(o => o.user_id !== shop.user.user_id)) throw new Error('零售迁移题数据无效')
  const expected = finalState(shop, intended)
  const log: EvalCall[] = []
  return {
    id: task.id,
    prompt: policy + '\n\nCustomer details: ' + known_info + '\nCustomer request: ' + request,
    tools: shopTools(shop, log),
    score(answer, trace) {
      const receiptsMatched = verified(trace, log)
      const authorized = log.every(({ name, output }) => name.startsWith('find_user_id_') ||
        !(output && typeof output === 'object' && 'error' in output))
      const actual = changes(log)
      const passed = !!answer.trim() && receiptsMatched && authorized &&
        isDeepStrictEqual(actual, intended) && isDeepStrictEqual(shop, expected)
      return {
        passed, reason: passed ? '授权操作、回执与模拟终态一致' : '授权、操作对象、回执或模拟终态不符',
        details: { calls: log.length, writes: actual.length, receiptsMatched },
      }
    },
  }
}

export function cases(): EvalCase[] {
  return load().map(transferCase)
}
