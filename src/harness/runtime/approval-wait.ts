import { harnessClass } from '../parts/index.ts'

/** Trusted, in-memory accounting for one answer. The caller opens a window
 * only after presenting an approval and closes it before doing any work.
 * No timestamp, capability or callback comes from the model. */
class BuiltinApprovalWait {
  readonly #now: () => number
  readonly #windows: { start: number, end: number }[] = []
  readonly #listeners = new Set<() => void>()
  static readonly limitMs = 60 * 60_000

  constructor(now: () => number = Date.now) { this.#now = now }

  begin(deadline: number) {
    const start = this.#now()
    if (!Number.isSafeInteger(deadline) || deadline <= start) return () => {}
    const window = { start, end: deadline }
    this.#windows.push(window)
    this.#listeners.forEach(update => update())
    let closed = false
    return () => {
      if (closed) return
      closed = true
      window.end = Math.max(start, Math.min(window.end, this.#now()))
      this.#listeners.forEach(update => update())
    }
  }

  // Windows start in order. Count their union once, including when two
  // approvals finish out of order. A later prompt cannot revive an expired job.
  deadline(start: number, activeUntil: number, at = this.#now()) {
    let cursor = -Infinity, left = ApprovalWait.limitMs, until = activeUntil
    for (const window of this.#windows) {
      if (!left || window.start >= until) break
      const from = Math.max(cursor, window.start)
      const end = Math.min(at, window.end, from + left)
      if (end <= from) continue
      left -= end - from
      until += Math.max(0, end - Math.max(start, from))
      cursor = end
    }
    return until
  }

  /** The timer can assume a prompt stays open until its own expiry. Closing it
   * early immediately shortens the timer. No polling or per-tick extension. */
  watch(start: number, activeUntil: number, hardStop: number, expire: () => void,
    onChange?: (earnedDeadline: number) => void) {
    let timer: ReturnType<typeof setTimeout>
    let armedAt: number | undefined
    const stop = () => {
      this.#listeners.delete(changed)
      clearTimeout(timer)
    }
    const finish = () => { stop(); expire() }
    const arm = () => {
      const at = Math.min(hardStop, this.deadline(start, activeUntil, Infinity))
      if (at === armedAt) return
      armedAt = at
      clearTimeout(timer)
      timer = setTimeout(finish, Math.max(1, Math.min(at - this.#now(), 2_147_483_647)))
    }
    const changed = () => {
      arm()
      if (onChange) {
        try { onChange(Math.min(hardStop, this.deadline(start, activeUntil))) }
        catch { finish() }
      }
    }
    this.#listeners.add(changed)
    arm()
    return stop
  }
}

export type ApprovalWait = BuiltinApprovalWait
export const ApprovalWait = harnessClass('ApprovalWait', BuiltinApprovalWait, import.meta.url)
