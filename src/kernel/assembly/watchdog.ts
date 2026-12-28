import { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isMainThread } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'

const ping = 'maxfo.assembly.ping'
const pong = 'maxfo.assembly.pong'
interface Pulse { type: string, epoch: string, nonce: string }
function pulse(value: unknown, type: string): value is Pulse {
  if (!value || typeof value !== 'object') return false
  const packet = value as Partial<Pulse>
  return packet.type === type && typeof packet.epoch === 'string' && packet.epoch.length === 36 &&
    typeof packet.nonce === 'string' && packet.nonce.length === 36
}

/** Install on the Node host's main event loop, never on an independent worker.
 * An unresponsive main thread must not be able to generate liveness replies. */
export function answerHostHeartbeat(): () => void {
  if (!isMainThread || !process.send || !process.connected) throw new Error('Host IPC unavailable')
  const receive = (value: unknown) => {
    if (!pulse(value, ping) || !process.connected) return
    try {
      process.send?.({type:pong, epoch:value.epoch, nonce:value.nonce}, () => {})
    } catch { /* parent lost during shutdown */ }
  }
  function detach() {
    process.off('message', receive)
    process.off('disconnect', detach)
  }
  process.on('message', receive)
  process.once('disconnect', detach)
  return detach
}

export type HostFence = 'unresponsive' | 'disconnected' | 'exited'
export interface WatchOptions {
  intervalMs?: number
  timeoutMs?: number
  misses?: number
  /** Invoked once after local fencing. No payload or user text crosses this boundary. */
  onFence?: (reason: HostFence) => void
}
export interface HostWatch {
  readonly epoch: string
  readonly closed: boolean
  readonly reason?: HostFence
  /** An explicit fresh proof, never an old observation. This callback grants no lease itself. */
  probe(): Promise<boolean>
  /** Stop observation before requesting a deliberate shutdown. Does not kill the child. */
  close(): void
}

/** This adapter is owned by the outer process. It never renews on a child's
 * behalf or acts on an externally supplied PID. */
export function watchHost(child: ChildProcess, options: WatchOptions = {}): HostWatch {
  if (!(child instanceof ChildProcess) || !child.pid || child.pid === process.pid ||
    !child.connected || !child.send || child.exitCode !== null || child.signalCode !== null) {
    throw new Error('Expected a live owned child process with IPC')
  }
  const interval = options.intervalMs ?? 10_000
  const timeout = options.timeoutMs ?? 10_000
  const limit = options.misses ?? 3
  for (const n of [interval, timeout, limit]) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) throw new Error('Invalid supervision limit')
  }
  const epoch = randomUUID()
  let closed = false
  let reason: HostFence | undefined
  let misses = 0
  let timer: NodeJS.Timeout | undefined
  const pending = new Map<string, (ok: boolean) => void>()
  function receive(message: unknown) {
    if (pulse(message, pong) && message.epoch === epoch) pending.get(message.nonce)?.(true)
  }
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    child.off('message', receive)
    child.off('exit', exited)
    child.off('disconnect', disconnected)
    for (const finish of pending.values()) finish(false)
  }
  function fence(cause: HostFence) {
    if (closed) return
    reason = cause
    close()
    try { void Promise.resolve(options.onFence?.(cause)).catch(() => undefined) }
    catch { /* supervision cannot depend on diagnostics */ }
    if (cause !== 'exited' && child.exitCode === null && child.signalCode === null && !child.killed) {
      try { child.kill('SIGKILL') } catch { /* stay fenced even if the OS has already reaped it */ }
    }
  }
  function exited() { fence('exited') }
  function disconnected() { fence('disconnected') }

  function request(monitor: boolean): Promise<boolean> {
    if (closed || !child.connected || (!monitor && pending.size >= 64)) return Promise.resolve(false)
    return new Promise(resolve => {
      const nonce = randomUUID()
      const expires = performance.now() + timeout
      const deadline = setTimeout(() => finish(false), timeout)
      function finish(ok: boolean) {
        if (!pending.delete(nonce)) return
        clearTimeout(deadline)
        resolve(ok && !closed && child.connected && performance.now() < expires)
      }
      pending.set(nonce, finish)
      try {
        child.send({type:ping, epoch, nonce}, (error: Error | null) => { if (error) finish(false) })
      } catch { finish(false) }
    })
  }
  async function check() {
    const ok = await request(true)
    if (closed) return
    misses = ok ? 0 : misses + 1
    if (misses >= limit) return fence('unresponsive')
    timer = setTimeout(check, ok ? interval : 1)
    timer.unref()
  }
  child.on('message', receive)
  child.once('exit', exited)
  child.once('disconnect', disconnected)
  timer = setTimeout(check, interval)
  timer.unref()
  return Object.freeze({
    epoch, get closed() { return closed }, get reason() { return reason },
    probe: () => request(false), close
  })
}
