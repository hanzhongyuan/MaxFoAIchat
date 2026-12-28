interface Position {
  membershipId: string
  visibleSeq: number
  cursor: number
  readSeq?: number
}

interface Options {
  /** null revokes this seat. undefined means the snapshot is temporarily unavailable. */
  current: (conversationId: string) => Position | null | undefined
  send: (conversationId: string, seq: number, membershipId: string) => Promise<unknown>
  parallelism?: number
}

const valid = (seq: number) => Number.isSafeInteger(seq) && seq >= 0

/** Per-window read watermarks only. A sync event wakes work blocked on a missing page or transport. */
export class ReadReceipts {
  readonly #options: Options
  readonly #limit: number
  readonly #pending = new Map<string, Map<string, number>>()
  readonly #sent = new Map<string, { membershipId: string, seq: number }>()
  readonly #ready = new Set<string>()
  readonly #active = new Set<string>()
  #queued = false
  #closed = false
  #idle?: PromiseWithResolvers<void>

  constructor(options: Options) {
    this.#options = options
    this.#limit = options.parallelism ?? 3
    if (!Number.isSafeInteger(this.#limit) || this.#limit < 1) throw new RangeError('Invalid read receipt concurrency')
  }

  push(id: string, membershipId: string, seq: number): void {
    if (this.#closed || !id || !membershipId || !valid(seq) || !seq) return
    const sent = this.#sent.get(id)
    if (sent?.membershipId === membershipId && seq <= sent.seq) return
    const seats = this.#pending.get(id) ?? new Map<string, number>()
    if (seq <= (seats.get(membershipId) ?? 0)) return
    seats.set(membershipId, seq)
    this.#pending.set(id, seats)
    this.#ready.add(id)
    this.#schedule()
  }

  wake(id?: string): void {
    if (this.#closed) return
    // A send can itself notify the sync layer. Only idle work needs a wake.
    // A higher seq received during an active send is already queued by push().
    if (id === undefined) {
      for (const room of this.#pending.keys()) if (!this.#active.has(room)) this.#ready.add(room)
    } else if (this.#pending.has(id) && !this.#active.has(id)) this.#ready.add(id)
    this.#schedule()
  }

  /** Wait for runnable work only. Missing history and failed sends need a later wake. */
  drain(): Promise<void> {
    if (this.#closed || (!this.#ready.size && !this.#active.size)) return Promise.resolve()
    return (this.#idle ??= Promise.withResolvers<void>()).promise
  }

  close(): void {
    this.#closed = true
    this.#pending.clear()
    this.#sent.clear()
    this.#ready.clear()
    this.#idle?.resolve()
    this.#idle = undefined
  }

  #schedule() {
    if (this.#closed || this.#queued || this.#active.size >= this.#limit) return
    // Coalesce a burst before the first send, without blocking the command queue.
    this.#queued = true
    queueMicrotask(() => {
      for (const id of this.#ready) {
        if (this.#active.size >= this.#limit) break
        if (this.#active.has(id)) continue
        this.#ready.delete(id)
        this.#active.add(id)
        void this.#flush(id)
      }
      this.#queued = false
      if (!this.#active.size && !this.#ready.size) {
        this.#idle?.resolve()
        this.#idle = undefined
      }
    })
  }

  async #flush(id: string) {
    try {
      const seats = this.#pending.get(id)
      if (!seats) return
      const state = this.#options.current(id)
      if (this.#closed || state === undefined) return
      if (!state || !seats.has(state.membershipId)) {
        this.#pending.delete(id)
        if (!state) this.#sent.delete(id)
        return
      }
      const { membershipId, visibleSeq, cursor, readSeq = 0 } = state
      const seq = Math.min(seats.get(membershipId)!, visibleSeq)
      const sent = this.#sent.get(id)
      seats.clear()
      if (!valid(visibleSeq) || !valid(cursor) || !valid(readSeq) || seq <= readSeq ||
          (sent?.membershipId === membershipId && seq <= sent.seq)) {
        this.#pending.delete(id)
        return
      }
      seats.set(membershipId, seq)
      if (cursor < seq) return
      await this.#options.send(id, seq, membershipId)
      if (this.#closed) return
      this.#sent.set(id, { membershipId, seq })
      if (seats.get(membershipId) === seq) seats.delete(membershipId)
      if (!seats.size) this.#pending.delete(id)
    } catch {
      // A fresh sync or a higher visible watermark can retry. Never spin on an unavailable room.
    } finally {
      this.#active.delete(id)
      this.#schedule()
    }
  }
}
