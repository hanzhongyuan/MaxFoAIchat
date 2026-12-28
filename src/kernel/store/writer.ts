import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Store } from './index.ts'

export type WritePriority = 'control' | 'business' | 'background'
export type StoreChange = {
  bucket: string
  id: string
  expected?: 'missing' | { value: unknown }
} & ({ kind: 'set', value: unknown } | { kind: 'delete' })

export interface WriteReceipt {
  operationId: string
  digest: string
  changes: number
}

export interface WriterLimits {
  capacity: number
  reserveControl: number
  maxRows: number
  maxBytes: number
  maxHoldMs: number
}

interface Item {
  receipt: WriteReceipt
  changes: StoreChange[]
  bytes: number
  queuedAt: number
  resolve: (r: WriteReceipt) => void
  reject: (e: unknown) => void
}

const receipts = 'kernel.store.write-receipts'

class Conflict extends Error {}

function write(store: Store, item: Item): void {
  const stored = store.get<WriteReceipt>(receipts, item.receipt.operationId)
  if (stored) {
    if (stored.digest !== item.receipt.digest) throw new Conflict('Operation content changed')
    return
  }
  for (const change of item.changes) {
    const { bucket, id, expected } = change
    if (expected !== undefined) {
      const current = store.get(bucket, id)
      if (!isDeepStrictEqual(current, expected === 'missing' ? undefined : expected.value)) {
        throw new Conflict('Write precondition failed')
      }
    }
    if (change.kind === 'delete') store.delete(bucket, id)
    else store.set(bucket, id, change.value)
  }
  store.set(receipts, item.receipt.operationId, item.receipt)
}

/**
 * One queue per trusted transaction domain. The host supplies authorized, independent
 * changes only. Enqueue is volatile, a resolved receipt proves database commit.
 */
export class WriteQueue {
  readonly #store: Store
  readonly #limits: WriterLimits
  readonly #pending: Record<WritePriority, Item[]> = { control: [], business: [], background: [] }
  readonly #stats = {
    transactions: 0, resolved: 0, failed: 0, conflicts: 0, highWater: 0,
    maxQueueMs: 0, maxLockWaitMs: 0, maxTransactionMs: 0,
  }
  readonly #drained: (() => void)[] = []
  #running = false
  #closed = false
  #businessBatches = 0

  constructor(store: Store, limits: Partial<WriterLimits> = {}) {
    this.#store = store
    this.#limits = {
      capacity: 256, reserveControl: 16, maxRows: 128, maxBytes: 512 * 1024, maxHoldMs: 8, ...limits,
    }
    const { capacity, reserveControl, maxRows, maxBytes, maxHoldMs } = this.#limits
    if (![capacity, reserveControl, maxRows, maxBytes, maxHoldMs].every(n => Number.isSafeInteger(n) && n > 0)
      || reserveControl >= capacity || maxRows < 2) throw new RangeError('Invalid writer limits')
  }

  metrics() {
    const { control, business, background } = this.#pending
    return { ...this.#stats, pending: control.length + business.length + background.length }
  }

  async submit(priority: WritePriority, operationId: string, changes: StoreChange[]): Promise<WriteReceipt> {
    if (this.#closed) throw new Error('Writer closed')
    if (this.#store.inTransaction) throw new Error('Cannot enqueue inside a transaction')
    if (!Object.hasOwn(this.#pending, priority) || typeof operationId !== 'string' ||
        !operationId || operationId.length > 512 || !Array.isArray(changes) || !changes.length) {
      throw new TypeError('Invalid write request')
    }
    const { capacity, reserveControl, maxRows, maxBytes } = this.#limits
    const { pending } = this.metrics()
    if (pending >= capacity - (priority === 'control' ? 0 : reserveControl)) throw new Error('Writer full')
    if (changes.length + 1 > maxRows) throw new Error('Write too large')
    const body = JSON.stringify(changes)
    const bytes = Buffer.byteLength(body) + Buffer.byteLength(operationId) + 128
    if (bytes > maxBytes) throw new Error('Write too large')
    const copy = JSON.parse(body) as StoreChange[]
    for (const c of copy) {
      if (!c || typeof c.bucket !== 'string' || c.bucket === receipts || typeof c.id !== 'string' ||
        !(c.kind === 'delete' || (c.kind === 'set' && c.value !== undefined)) ||
        !(c.expected === undefined || c.expected === 'missing' || c.expected?.value !== undefined)) {
        throw new TypeError('Invalid change')
      }
    }
    const receipt = { operationId, digest: createHash('sha256').update(body).digest('hex'), changes: copy.length }
    return new Promise((resolve, reject) => {
      this.#pending[priority].push({ receipt, changes: copy, bytes, queuedAt: performance.now(), resolve, reject })
      this.#stats.highWater = Math.max(this.#stats.highWater, pending + 1)
      if (!this.#running) {
        this.#running = true
        setImmediate(() => this.#drain())
      }
    })
  }

  receipt(operationId: string): WriteReceipt | undefined {
    return this.#store.get(receipts, operationId)
  }

  #lane(): Item[] {
    const { control, business, background } = this.#pending
    if (control.length) return control
    if (business.length && (!background.length || this.#businessBatches < 8)) {
      this.#businessBatches++
      return business
    }
    this.#businessBatches = 0
    return background
  }

  #drain(): void {
    const lane = this.#lane()
    const { maxRows, maxBytes, maxHoldMs } = this.#limits
    const started = performance.now()
    let count = 0
    let rows = 0
    let bytes = 0
    try {
      this.#stats.transactions++
      this.#store.transaction(() => {
        const locked = performance.now()
        this.#stats.maxLockWaitMs = Math.max(this.#stats.maxLockWaitMs, locked - started)
        while (count < lane.length) {
          const item = lane[count]
          rows += 1 + item.changes.length
          bytes += item.bytes
          if (count > 0 && (rows > maxRows || bytes > maxBytes || performance.now() - locked >= maxHoldMs)) break
          this.#stats.maxQueueMs = Math.max(this.#stats.maxQueueMs, locked - item.queuedAt)
          write(this.#store, item)
          count++
        }
      })
      this.#stats.resolved += count
      for (const item of lane.splice(0, count)) item.resolve(item.receipt)
    } catch (error) {
      // Roll back the entire group. Keep the original order and ids of requests
      // that did not conflict. Unexpected I/O failures get no implicit retry.
      if (error instanceof Conflict) {
        this.#stats.conflicts++
        this.#stats.failed++
        lane.splice(count, 1)[0].reject(error)
      } else {
        const failed = lane.splice(0, count + 1)
        this.#stats.failed += failed.length
        for (const item of failed) item.reject(error)
      }
    }
    this.#stats.maxTransactionMs = Math.max(this.#stats.maxTransactionMs, performance.now() - started)
    if (this.metrics().pending) setImmediate(() => this.#drain())
    else {
      this.#running = false
      for (const done of this.#drained.splice(0)) done()
    }
  }

  async flush(): Promise<void> {
    if (this.#running) await new Promise<void>(resolve => this.#drained.push(resolve))
  }

  async close(): Promise<void> {
    this.#closed = true
    await this.flush()
  }
}
