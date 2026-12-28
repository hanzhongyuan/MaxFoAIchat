import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { load as baseline, revision, type RetailScenario, type RetailTask } from '../retail/source.ts'

export { revision }
export const ids = ['55', '87', '91', '107']
export const cache = new URL('.cache/retail-v0.2.0.json', import.meta.url)
const digest = '2ba59bfc735785a4ebf99860fa84ea39bda7e97339dc30e0fba54e1a22bada0a'

type Customer = RetailScenario['user']
type OriginalOrder = RetailScenario['orders'][number]
export interface Order extends OriginalOrder {
  items: (OriginalOrder['items'][number] & { product_id: string })[]
  exchange_items?: string[]
  exchange_new_items?: string[]
  exchange_payment_method_id?: string
  exchange_price_difference?: number
}
interface Product {
  product_id: string
  name: string
  variants: Record<string, { item_id: string, available: boolean, price: number, options: Record<string, string> }>
}
export interface Shop { user: Customer, orders: Order[], products: Record<string, Product> }
export interface Scenario extends Shop { task: RetailTask }
interface Database { users: Record<string, Customer>, orders: Record<string, Order>, products: Shop['products'] }

// Include every order and all variants of every related product, without consulting the grading key.
export function project(tasks: RetailTask[], db: Database): Scenario[] {
  return tasks.filter(t => ids.includes(t.id)).map(task => {
    const facts = task.user_scenario.instructions.known_info
    const matches = Object.values(db.users).filter(u => facts.includes(u.email) ||
      (facts.includes(u.name.first_name + ' ' + u.name.last_name) && facts.includes(u.address.zip)))
    if (matches.length !== 1) throw new Error('零售迁移题无法唯一确定顾客')
    const user = matches[0]
    const orders = user.orders.map(id => db.orders[id])
    const productIds = new Set(orders.flatMap(o => o.items.map(i => i.product_id)))
    const products = Object.fromEntries([...productIds].map(id => [id, db.products[id]]))
    return { task, user, orders, products }
  })
}

export function verify(data: Uint8Array): Scenario[] {
  if (createHash('sha256').update(data).digest('hex') !== digest) throw new Error('零售迁移快照校验失败')
  const scenarios: Scenario[] = JSON.parse(Buffer.from(data).toString('utf8'))
  // Loading the existing pinned cache also verifies its MIT notice and baseline digest.
  const prior = baseline()
  for (const s of scenarios) {
    if (prior.some(p => p.task.id === s.task.id || p.user.user_id === s.user.user_id ||
      p.user.orders.some(id => s.user.orders.includes(id)))) throw new Error('零售迁移题与基线重复')
  }
  return scenarios
}

export function load(): Scenario[] {
  if (!existsSync(cache)) throw new Error('请先准备 retail 基线，再运行 node scripts/evals/retailtransfer/download.ts')
  return verify(readFileSync(cache))
}
