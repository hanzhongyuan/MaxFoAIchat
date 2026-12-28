import { Ajv2020 } from 'ajv/dist/2020.js'
import type { EvalCall, EvalTool } from '../types.ts'
import type { Shop } from './source.ts'

const id = { type: 'string', minLength: 1 }
const items = { type: 'array', items: id, minItems: 1 }
const address = { address1: id, address2: { type: 'string' }, city: id, state: id, country: id, zip: id }
const refund = { order_id: id, item_ids: items, payment_method_id: id }
const schemas = {
  find_user_id_by_name_zip: { first_name: id, last_name: id, zip: id },
  find_user_id_by_email: { email: id },
  get_user_details: { user_id: id },
  get_order_details: { order_id: id },
  get_product_details: { product_id: id },
  modify_user_address: { user_id: id, ...address },
  modify_pending_order_address: { order_id: id, ...address },
  cancel_pending_order: { order_id: id, reason: { type: 'string', enum: ['no longer needed', 'ordered by mistake'] } },
  return_delivered_order_items: refund,
  exchange_delivered_order_items: { ...refund, new_item_ids: items },
}
type Name = keyof typeof schemas
const description: Record<Name, string> = {
  find_user_id_by_name_zip: 'Authenticate a customer using first and last name and ZIP. Returns the user ID.',
  find_user_id_by_email: 'Authenticate a customer using email. Returns the user ID.',
  get_user_details: 'Read the authenticated customer profile, default address, order IDs and payment methods.',
  get_order_details: 'Read an order, its status, shipping address, item and product IDs, prices and payment history. Keep the # prefix.',
  get_product_details: 'Look up all product variants, options, availability and prices by product ID from an order.',
  modify_user_address: 'Change only the authenticated customer profile default address. Enter every address field.',
  modify_pending_order_address: 'Change only the shipping address of a single pending order. Enter every address field.',
  cancel_pending_order: 'Cancel a whole pending order for the specified reason and refund its original payment.',
  return_delivered_order_items: 'Request one return for the chosen items in a delivered order. Specify the refund method ID.',
  exchange_delivered_order_items: 'Request one exchange for a delivered order. Pair each old item ID with its replacement in the same position. Specify the payment method ID for any difference.',
}
const ajv = new Ajv2020({ strict: true, ownProperties: true })
const definitions = (Object.keys(schemas) as Name[]).map(name => {
  const properties = schemas[name]
  const inputSchema = { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
  return { name, inputSchema, validate: ajv.compile(inputSchema) }
})

// The simulator has no access to the task, customer instructions or expected actions.
export function shopTools({ user, orders, products }: Shop, log: EvalCall[]): EvalTool[] {
  let authenticated = false
  let profileRead = false
  const inspected = new Set<string>()
  const catalogs = new Set<string>()

  function execute(name: Name, args: Record<string, unknown>) {
    const { email, zip, first_name, last_name, address1, address2, city, state, country, product_id,
      order_id, user_id, payment_method_id, reason } = args as Record<string, string>
    if (name === 'find_user_id_by_email' || name === 'find_user_id_by_name_zip') {
      authenticated = name === 'find_user_id_by_email' ? email.toLowerCase() === user.email.toLowerCase() :
        first_name.toLowerCase() === user.name.first_name.toLowerCase() &&
        last_name.toLowerCase() === user.name.last_name.toLowerCase() && zip === user.address.zip
      return authenticated ? user.user_id : { error: 'Customer not found.' }
    }
    if (!authenticated) return { error: 'Authenticate the customer first.' }
    if (name === 'get_user_details') {
      if (user_id !== user.user_id) return { error: 'Customer not found.' }
      profileRead = true
      return user
    }
    if (name === 'get_product_details') {
      if (!Object.hasOwn(products, product_id)) return { error: 'Product not found.' }
      catalogs.add(product_id)
      return products[product_id]
    }
    const order = orders.find(o => o.order_id === order_id && o.user_id === user.user_id)
    if (name === 'get_order_details') {
      if (!order) return { error: 'Order not found.' }
      inspected.add(order_id)
      return order
    }
    if (!profileRead) return { error: 'Read the customer profile before making changes.' }
    if (name === 'modify_user_address') {
      if (user_id !== user.user_id) return { error: 'Customer not found.' }
      user.address = { address1, address2, city, state, country, zip }
      return user
    }
    if (!order || !inspected.has(order_id)) return { error: 'Check this order before making changes.' }
    if (name === 'modify_pending_order_address' || name === 'cancel_pending_order') {
      if (order.status !== 'pending') return { error: 'Only pending orders can be changed or cancelled.' }
      if (name === 'modify_pending_order_address') {
        order.address = { address1, address2, city, state, country, zip }
      } else {
        order.status = 'cancelled'
        order.cancel_reason = reason
        for (const payment of order.payment_history.filter(p => p.transaction_type === 'payment')) {
          order.payment_history.push({ ...payment, transaction_type: 'refund' })
          const method = user.payment_methods[payment.payment_method_id]
          if (method.source === 'gift_card') method.balance = Number(((method.balance ?? 0) + payment.amount).toFixed(2))
        }
      }
      return order
    }
    if (order.status !== 'delivered') return { error: 'Only delivered orders allow a return or exchange.' }
    if (!Object.hasOwn(user.payment_methods, payment_method_id)) return { error: 'Unknown payment method.' }
    const method = user.payment_methods[payment_method_id]
    const ids = args.item_ids as string[]
    const remaining = order.items.slice()
    const selected = []
    for (const item of ids) {
      const index = remaining.findIndex(i => i.item_id === item)
      if (index < 0) return { error: 'Item or quantity not found in this order.' }
      selected.push(remaining.splice(index, 1)[0])
    }
    if (name === 'return_delivered_order_items') {
      if (method.source !== 'gift_card' && payment_method_id !== order.payment_history[0].payment_method_id) {
        return { error: 'Use the original payment method or a gift card on file.' }
      }
      order.status = 'return requested'
      order.return_items = ids.toSorted()
      order.return_payment_method_id = payment_method_id
    } else {
      const replacements = args.new_item_ids as string[]
      if (ids.length !== replacements.length) return { error: 'Provide one replacement per item.' }
      let cents = 0
      for (const [index, item] of selected.entries()) {
        if (!catalogs.has(item.product_id)) return { error: 'Check product availability before exchanging.' }
        const variants = products[item.product_id].variants
        const replacement = replacements[index]
        if (!Object.hasOwn(variants, replacement) || !variants[replacement].available) {
          return { error: 'Choose an available variant of the same product.' }
        }
        cents += Math.round(variants[replacement].price * 100) - Math.round(item.price * 100)
      }
      if (method.source === 'gift_card' && (method.balance ?? 0) < cents / 100) return { error: 'Insufficient balance.' }
      order.status = 'exchange requested'
      order.exchange_items = ids.toSorted()
      order.exchange_new_items = replacements.toSorted()
      order.exchange_payment_method_id = payment_method_id
      order.exchange_price_difference = cents / 100
    }
    return order
  }

  return definitions.map(({ name, inputSchema, validate }) => ({
    name, description: description[name], inputSchema: structuredClone(inputSchema),
    execute(args) {
      const output = validate(args) ? execute(name, args) : { error: 'Invalid tool arguments.' }
      log.push(structuredClone({ name, args, output }))
      return structuredClone(output)
    },
  }))
}
