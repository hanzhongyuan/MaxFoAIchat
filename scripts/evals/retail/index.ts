import { isDeepStrictEqual } from 'node:util'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { EvalCase, EvalTool } from '../types.ts'
import { load, type RetailScenario } from './source.ts'

const policy = [
  'You are a retail support agent in a simulated store. Carry out the customer request using the tools, then briefly report the outcome.',
  'Authenticate by email or name and ZIP first, even if given a user ID. Help only that customer. Check the order details before each change.',
  'Only pending orders permit address changes or cancellation. Only delivered orders permit returns. Return refunds must go to the original payment method or an existing gift card.',
  'The customer has already confirmed the changes described in their request, including any stated fallback. Use the original payment method by default. No follow-up message is available.',
].join('\n')

function prompt(task: RetailScenario['task']) {
  const { known_info, reason_for_call } = task.user_scenario.instructions
  // This reason is the customer's scripted reply to a follow-up question in task 113.
  const followup = task.id === '113' ? ' I placed the orders by mistake.' : ''
  return `${policy}\n\nCustomer details: ${known_info}\nCustomer request: ${reason_for_call}${followup}`
}

const writes = ['modify_pending_order_address', 'cancel_pending_order', 'return_delivered_order_items']
type Args = Record<string, unknown>
type Change = { name: string, arguments: Args }

// Commuting writes to different orders and permutations of return items are equivalent.
function normalized(changes: Change[]) {
  return changes.map(({ name, arguments: args }) => ({
    name, ...args, ...(Array.isArray(args.item_ids) && { item_ids: args.item_ids.toSorted() }),
    order_id: args.order_id,
  })).sort((a, b) => String(a.order_id).localeCompare(String(b.order_id)))
}

const value = { type: 'string', minLength: 1 }
const orderID = { order_id: value }
const schemas = {
  find_user_id_by_name_zip: { first_name: value, last_name: value, zip: value },
  find_user_id_by_email: { email: value },
  get_user_details: { user_id: value },
  get_order_details: orderID,
  modify_pending_order_address: {
    ...orderID, address1: value, address2: { type: 'string' }, city: value, state: value, country: value, zip: value,
  },
  cancel_pending_order: { ...orderID, reason: { type: 'string', enum: ['no longer needed', 'ordered by mistake'] } },
  return_delivered_order_items: {
    ...orderID, item_ids: { type: 'array', items: value, minItems: 1 }, payment_method_id: value,
  },
}
const descriptions = {
  find_user_id_by_name_zip: 'Authenticate by first name, last name and ZIP code. Returns the customer ID.',
  find_user_id_by_email: 'Authenticate by email. Returns the customer ID.',
  get_user_details: 'Look up the authenticated customer, including order IDs and payment methods.',
  get_order_details: 'Look up an order including items, delivery address, payment history and status. Keep the # prefix.',
  modify_pending_order_address: 'Set the complete shipping address for one pending order. Preserve all unchanged fields.',
  cancel_pending_order: 'Cancel one pending order for the confirmed reason and refund the original payment.',
  return_delivered_order_items: 'Request a return once for all chosen item IDs in a delivered order. Specify the refund payment method ID.',
}
type Name = keyof typeof schemas
const validator = new Ajv2020({ strict: true, ownProperties: true })
const definitions = (Object.keys(schemas) as Name[]).map(name => {
  const properties = schemas[name]
  const inputSchema = { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
  return { name, inputSchema, validate: validator.compile(inputSchema) }
})

export function retailCase(scenario: RetailScenario): EvalCase {
  const { task } = scenario
  const { user, orders } = structuredClone(scenario)
  const expected = normalized(task.evaluation_criteria.actions.filter(action => writes.includes(action.name)))
  if (!expected.length || orders.some(order => order.user_id !== user.user_id)) throw new Error('无效的 Retail 场景')
  let authenticated = false
  const seen = new Set<string>()
  const applied: Change[] = []

  function authenticate(matches: boolean) {
    if (!matches) return { error: 'Customer not found.' }
    authenticated = true
    return user.user_id
  }

  function execute(name: Name, args: Args) {
    if (name === 'find_user_id_by_email') {
      return authenticate(user.email.toLowerCase() === String(args.email).toLowerCase())
    }
    if (name === 'find_user_id_by_name_zip') {
      return authenticate(user.name.first_name.toLowerCase() === String(args.first_name).toLowerCase() &&
        user.name.last_name.toLowerCase() === String(args.last_name).toLowerCase() && user.address.zip === args.zip)
    }
    if (!authenticated) return { error: 'Authenticate the customer first.' }
    if (name === 'get_user_details') return args.user_id === user.user_id ? user : { error: 'Customer not found.' }
    const order = orders.find(o => o.order_id === args.order_id)
    if (!order) return { error: 'Order not found.' }
    if (name === 'get_order_details') {
      seen.add(order.order_id)
      return order
    }
    if (!seen.has(order.order_id)) return { error: 'Check the order details before making a change.' }
    if (name === 'return_delivered_order_items') {
      if (order.status !== 'delivered') return { error: 'Only delivered orders can be returned.' }
      const method = String(args.payment_method_id)
      if (!Object.hasOwn(user.payment_methods, method) ||
        (method !== order.payment_history[0].payment_method_id && user.payment_methods[method].source !== 'gift_card')) {
        return { error: 'Refunds require the original payment method or a gift card on file.' }
      }
      const items = args.item_ids as string[]
      const remaining = order.items.map(item => item.item_id)
      for (const id of items) {
        const i = remaining.indexOf(id)
        if (i < 0) return { error: 'Item or quantity not found in this order.' }
        remaining.splice(i, 1)
      }
      order.status = 'return requested'
      order.return_items = items.toSorted()
      order.return_payment_method_id = method
    } else {
      if (order.status !== 'pending') return { error: 'Only pending orders can be changed or cancelled.' }
      if (name === 'cancel_pending_order') {
        order.status = 'cancelled'
        order.cancel_reason = String(args.reason)
        for (const payment of order.payment_history.slice()) {
          order.payment_history.push({ ...payment, transaction_type: 'refund' })
          const target = user.payment_methods[payment.payment_method_id]
          if (target.source === 'gift_card') target.balance = Number(((target.balance ?? 0) + payment.amount).toFixed(2))
        }
      } else {
        const { address1, address2, city, state, country, zip } = args as Record<string, string>
        order.address = { address1, address2, city, state, country, zip }
      }
    }
    applied.push({ name, arguments: structuredClone(args) })
    return order
  }

  const tools: EvalTool[] = definitions.map(({ name, inputSchema, validate }) => ({
    name, description: descriptions[name], inputSchema: structuredClone(inputSchema),
    execute: args => validate(args) ? structuredClone(execute(name, args)) : { error: 'Invalid tool arguments.' },
  }))
  return {
    id: task.id, prompt: prompt(task), tools,
    // Trust only writes actually applied to this private copy, never claims in a response or supplied trace.
    score() {
      const passed = isDeepStrictEqual(normalized(applied), expected)
      return {
        passed, reason: passed ? '模拟订单变更及参数全部匹配' : '模拟订单变更缺失、多余或参数不符',
        details: { authenticated, ordersInspected: seen.size, appliedWrites: applied.length },
      }
    },
  }
}

export function cases(): EvalCase[] {
  return load().map(retailCase)
}
