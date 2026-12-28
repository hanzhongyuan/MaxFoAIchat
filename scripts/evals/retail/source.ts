import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const revision = 'f8de30c298689cbe0117d76a378e7315a17e5bd8' // Sierra Research τ²-bench v0.2.0
export const ids = ['17', '51', '73', '82', '113']
export const cache = new URL('../../../.cache/evals/retail/retail-v0.2.0.json', import.meta.url)
export const license = new URL('LICENSE', cache)
const snapshotSHA256 = '1695e075a9e35ccb0a9a46629b52fbad555bb2205c23b78b0b41b75db06f01c1'
const licenseSHA256 = 'e67c5aa0074dfcaefd3c3a1aedb94cb539234aecd15d5a972574e3200e6252fe'

export interface RetailTask {
  id: string
  user_scenario: { instructions: { known_info: string, reason_for_call: string } }
  evaluation_criteria: { actions: { name: string, arguments: Record<string, unknown> }[] }
}
interface Address {
  address1: string
  address2: string
  city: string
  state: string
  country: string
  zip: string
}
interface Customer {
  user_id: string
  name: { first_name: string, last_name: string }
  address: Address
  email: string
  orders: string[]
  payment_methods: Record<string, { source: string, balance?: number }>
}
interface Order {
  user_id: string
  order_id: string
  status: string
  address: Address
  items: { name: string, item_id: string, price: number }[]
  payment_history: { transaction_type: string, amount: number, payment_method_id: string }[]
  cancel_reason?: string
  return_items?: string[]
  return_payment_method_id?: string
}
export interface RetailScenario { task: RetailTask, user: Customer, orders: Order[] }

// Match the customer's own facts and keep every order of that customer, including distractors.
// Reference actions play no part in selecting the records exposed to an agent.
export function project(tasks: RetailTask[], db: { users: Record<string, Customer>, orders: Record<string, Order> }) {
  return tasks.filter(task => ids.includes(task.id)).map(task => {
    const facts = task.user_scenario.instructions.known_info
    const matches = Object.values(db.users).filter(u => facts.includes(u.email) ||
      (facts.includes(`${u.name.first_name} ${u.name.last_name}`) && facts.includes(u.address.zip)))
    if (matches.length !== 1) throw new Error(`Retail ${task.id} 无法唯一确定模拟账号`)
    const user = matches[0]
    return { task, user, orders: user.orders.map(id => db.orders[id]) }
  })
}

export function verify(data: Uint8Array, notice: Uint8Array) {
  if (createHash('sha256').update(data).digest('hex') !== snapshotSHA256 ||
      createHash('sha256').update(notice).digest('hex') !== licenseSHA256) {
    throw new Error('Retail 任务快照或许可校验失败，请重新运行 node scripts/evals/retail/download.ts')
  }
}

export function load(): RetailScenario[] {
  if (!existsSync(cache) || !existsSync(license)) {
    throw new Error('Retail 数据尚未缓存，请运行 node scripts/evals/retail/download.ts')
  }
  const data = readFileSync(cache)
  verify(data, readFileSync(license))
  return JSON.parse(data.toString('utf8'))
}
