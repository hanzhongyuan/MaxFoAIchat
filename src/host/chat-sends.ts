/** A delivery ticket exists only for a fresh online click. Unsent records are
 * durable in SyncClient, but restarting a window never reconstructs tickets. */
export class ChatSends {
  readonly #tails = new Map<string, Promise<void>>()
  readonly #pending = new Set<string>()
  readonly #listeners = new Set<() => void>()
  readonly #stop = new AbortController()
  get ids() { return [...this.#pending] }
  has(id: string) { return this.#pending.has(id) }

  submit(room: string, id: string, deliver: (signal: AbortSignal) => Promise<void>, failed: (err: unknown) => void) {
    if (this.#stop.signal.aborted || this.has(id)) return
    this.#pending.add(id)
    const previous = this.#tails.get(room) ?? Promise.resolve()
    const work = previous.then(async () => {
      if (!this.#stop.signal.aborted) await deliver(this.#stop.signal)
    }).catch(failed).finally(() => {
      if (this.#tails.get(room) === work) this.#tails.delete(room)
      this.#pending.delete(id)
      for (const wake of this.#listeners) wake()
    })
    this.#tails.set(room, work)
  }

  /** At most one short local long-poll per renderer, independent of server sync. */
  wait(ids: string[], signal?: AbortSignal) {
    if (signal?.aborted || !ids.length || this.#stop.signal.aborted || ids.some(id => !this.has(id))) return
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        this.#listeners.delete(changed)
        resolve()
      }
      const changed = () => {
        if (this.#stop.signal.aborted || ids.some(id => !this.has(id))) finish()
      }
      const timer = setTimeout(finish, 8000)
      timer.unref()
      this.#listeners.add(changed)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }
  stop() {
    this.#stop.abort()
    for (const wake of this.#listeners) wake()
  }
  async drain() { await Promise.allSettled(this.#tails.values()) }
}
