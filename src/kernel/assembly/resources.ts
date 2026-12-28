import type { Awaitable, Cleanup } from './types.ts'
import { AssemblyError, check } from './validation.ts'

export function active(signal: AbortSignal): void {
  if (signal.aborted) {
    if (signal.reason instanceof AssemblyError) throw signal.reason
    throw new AssemblyError('CANCELLED')
  }
}

/** Waiters are cancellable, the shared underlying activation/construction is not. */
export async function wait<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = () => {
    try { active(signal) } catch (error) { reject(error) }
  }
  let reject!: (reason: unknown) => void
  const cancellation = new Promise<never>((_, fail) => { reject = fail })
  signal.addEventListener('abort', aborted, {once: true})
  if (signal.aborted) aborted()
  try { return await Promise.race([cancellation, task]) }
  finally { signal.removeEventListener('abort', aborted) }
}

export function timer(ms: number, previous?: AbortSignal, code = 'DEADLINE_EXCEEDED') {
  const ctrl = new AbortController()
  const expire = () => ctrl.abort(new AssemblyError(code))
  const handle = setTimeout(expire, Math.max(1, ms))
  if (ms <= 0) expire()
  return {
    signal: previous ? AbortSignal.any([previous, ctrl.signal]) : ctrl.signal,
    clear() { clearTimeout(handle) }
  }
}

export async function bounded<T>(ms: number, fn: (signal: AbortSignal) => Awaitable<T>): Promise<T> {
  const t = timer(ms)
  try { return await wait(Promise.resolve().then(() => fn(t.signal)), t.signal) }
  finally { t.clear() }
}

/** Reverse order includes completion barriers. An error must not skip the rest of the stack. */
export class Resources {
  #stack: Cleanup[] = []
  #closed?: Promise<void>
  defer = (release: Cleanup): void => {
    check(typeof release === 'function', 'INVALID_ARGUMENT')
    if (this.#closed) {
      void Promise.resolve().then(release).catch(() => undefined)
      throw new AssemblyError('STALE_HANDLE')
    }
    this.#stack.push(release)
  }
  dispose(): Promise<void> {
    return this.#closed ??= Promise.resolve().then(async () => {
      let failed = false
      while (this.#stack.length) {
        try { await this.#stack.pop()!() } catch { failed = true }
      }
      check(!failed, 'CLEANUP_FAILED')
    })
  }
}

type Queued = { admit(): void, cancel(): void }
export interface QueueCapacity { count: number, limit: number }
/** A cancelled waiter never takes a slot. A caller timing out during execution
 * does not release the slot until the underlying work actually exits. */
export class Admission {
  #limit: number
  #active = 0
  #waiting = new Set<Queued>()
  constructor(limit: number) { this.#limit = limit }
  get busy(): number { return this.#active }
  async enter(signal: AbortSignal, queueMs: number, maximum: number | QueueCapacity): Promise<Cleanup> {
    active(signal)
    if (this.#active < this.#limit) this.#active++
    else {
      check(queueMs > 0 && (typeof maximum === 'number' ? this.#waiting.size < maximum : maximum.count < maximum.limit), 'BUSY')
      if (typeof maximum !== 'number') maximum.count++
      const t = timer(queueMs, signal, 'BUSY')
      try {
        await new Promise<void>((resolve, reject) => {
          const item = {
            admit: () => {
              t.signal.removeEventListener('abort', item.cancel)
              this.#waiting.delete(item)
              resolve()
            },
            cancel: () => {
              this.#waiting.delete(item)
              try { active(t.signal) } catch (error) { reject(error) }
            }
          }
          this.#waiting.add(item)
          t.signal.addEventListener('abort', item.cancel, {once: true})
          if (t.signal.aborted) item.cancel()
        })
      } finally {
        if (typeof maximum !== 'number') maximum.count--
        t.clear()
      }
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.#waiting.values().next().value
      if (next) next.admit()
      else this.#active--
    }
  }
}

export class Activity {
  #tasks = new Set<Promise<unknown>>()
  get count(): number { return this.#tasks.size }
  track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task)
    const remove = () => this.#tasks.delete(task)
    void task.then(remove, remove)
    return task
  }
  async drain(): Promise<void> {
    while (this.#tasks.size) await Promise.allSettled(this.#tasks)
  }
}
