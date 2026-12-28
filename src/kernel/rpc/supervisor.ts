import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { Connection } from './connection.ts'
import { exact, FrameError, jsonText } from './framing.ts'
import { ApprovedEntries, launchTrusted, SHA256 } from './launcher.ts'
import { beforeWrite, bounded, localProcessBudget, RpcError } from './policy.ts'
import type { Access, BoundIdentity, Fault, Invocation, RpcBinding, RpcCallback, RpcService,
  RpcSupervisorOptions, TransportAttempt } from './policy.ts'

const NORMAL_MS = 30_000
const chain = new AsyncLocalStorage<{ hosts: string[], deadline: number, signal: AbortSignal }>()
type State = 'IDLE' | 'STARTING' | 'READY' | 'PAUSED' | 'OPEN' | 'QUARANTINED' | 'CLOSING' | 'CLOSED'
interface ActiveCall {
  access: Access
  signal: AbortSignal
  hosts: string[]
  streamId?: string
  sequence: number
  unacked: number
  onProgress: Invocation['onProgress']
  stream: Promise<void>
}

function label(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.length > 0 && !/[\x00-\x1f]/.test(value)
}

function validProtocols(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 32 &&
    value.every(n => Number.isSafeInteger(n) && n > 0) && new Set(value).size === value.length
}

function wire(service: RpcService) {
  const { slot, method, version, effect } = service
  return { slot, method, version, effect }
}

function index<T extends RpcService>(items: readonly T[]): Map<string, T> {
  const result = new Map<string, T>()
  for (const item of items) {
    const key = JSON.stringify([item.slot, item.method])
    if (!label(item.slot) || !label(item.method) || !label(item.version) ||
        !['pure', 'read', 'write', 'external'].includes(item.effect) || result.has(key)) {
      throw new RpcError('INVALID_MANIFEST')
    }
    result.set(key, Object.freeze({ ...item }))
  }
  return result
}

function verify(value: unknown, services: Map<string, RpcService>): boolean {
  if (!Array.isArray(value) || value.length !== services.size) return false
  const seen = new Set<string>()
  return value.every(item => {
    if (!exact(item, ['slot', 'method', 'version', 'effect'])) return false
    const key = JSON.stringify([item.slot, item.method])
    const declared = services.get(key)
    if (!declared || declared.version !== item.version || declared.effect !== item.effect ||
        seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function validate(predicate: RpcService['input'], value: unknown, stage: 'invoke' | 'return'): void {
  try {
    if (!predicate || predicate(value) === true) return
  } catch { /* a throwing validator is a failed check */ }
  throw new RpcError(stage === 'invoke' ? 'INVALID_ARGUMENT' : 'INVALID_RESULT', stage, stage === 'return')
}

function limit<T>(work: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  let cancel: () => void
  const result = new Promise<T>((resolve, reject) => {
    const expire = () => reject(new RpcError('DEADLINE_EXCEEDED'))
    cancel = () => reject(new RpcError('CANCELLED'))
    timer = setTimeout(expire, Math.max(1, deadline - Date.now()))
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    else if (Date.now() >= deadline) expire()
    work.then(resolve, reject)
  })
  return result.finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  })
}

function configure(options: RpcSupervisorOptions) {
  const protocols = [...(options.protocols ?? [1])]
  if (!validProtocols(protocols)) throw new RpcError('INVALID_MANIFEST')
  return {
    approved: new ApprovedEntries(options.allowed),
    authorize: options.authorize, store: options.store,
    budget: options.budget ?? localProcessBudget,
    protocols: protocols.sort((a, b) => b - a),
    slots: bounded(options.slots ?? 16, 16), waiters: bounded(options.maxWaiters ?? 256, 256),
    queueMs: bounded(options.queueMs ?? 5000, 5000),
    handshakeMs: bounded(options.handshakeMs ?? 5000, 30_000),
    initMs: bounded(options.initMs ?? 15_000, 120_000),
    probeMs: bounded(options.probeMs ?? 10_000, 60_000),
    drainMs: bounded(options.drainMs ?? 20_000, 20_000),
    killMs: bounded(options.killMs ?? 5000, 5000),
    circuitMs: bounded(options.circuitMs ?? 30_000, 300_000)
  }
}
type Options = ReturnType<typeof configure>

export class RpcSupervisor {
  readonly #options: Options
  #hosts = new Map<string, RpcHost>()
  #closed = false
  #waiting = new Map<string, number>()
  constructor(options: RpcSupervisorOptions) {
    this.#options = configure(options)
  }
  get usage() { return this.#options.budget.usage }
  bind(binding: RpcBinding): RpcHost {
    if (this.#closed) throw new RpcError('SCOPE_CLOSED')
    const { profileId, pluginId, partitionId, activationId, planDigest } = binding
    if (![profileId, pluginId, partitionId, activationId].every(label) || !SHA256.test(planDigest)) {
      throw new RpcError('INVALID_MANIFEST')
    }
    const key = JSON.stringify([profileId, pluginId, partitionId, activationId])
    const pinned = this.#options.approved.pin(binding)
    if (this.#hosts.has(key)) throw new RpcError('IDEMPOTENCY_CONFLICT')
    const reserveWaiter = () => {
      const total = this.#waiting.get(profileId) ?? 0
      if (total >= this.#options.waiters) throw new RpcError('BUSY')
      this.#waiting.set(profileId, total + 1)
      return () => {
        const remaining = this.#waiting.get(profileId)! - 1
        if (remaining === 0) this.#waiting.delete(profileId)
        else this.#waiting.set(profileId, remaining)
      }
    }
    const host = new RpcHost(binding, this.#options, key, pinned, reserveWaiter, () => this.#hosts.delete(key))
    this.#hosts.set(key, host)
    return host
  }
  async close(): Promise<void> {
    this.#closed = true
    const results = await Promise.allSettled([...this.#hosts.values()].map(host => host.close()))
    if (results.some(item => item.status === 'rejected')) throw new RpcError('UNAVAILABLE', 'shutdown')
  }
}

class RpcHost {
  readonly #options: Options
  readonly #pinned: { entry: string, digest: string }
  readonly #binding: Omit<BoundIdentity, 'hostEpoch'>
  readonly #key: string
  readonly #reserveWaiter: () => () => void
  readonly #remove: () => void
  readonly #onFault: RpcBinding['onFault']
  readonly #services: Map<string, RpcService>
  readonly #callbacks: Map<string, RpcCallback>
  #identity?: BoundIdentity
  #state: State = 'IDLE'
  #wire?: Connection
  #worker?: ReturnType<typeof launchTrusted>
  #starting?: Promise<void>
  #closing?: Promise<void>
  #retired: Promise<boolean> = Promise.resolve(true)
  #probe?: NodeJS.Timeout
  #lastFailure?: Fault
  #openedAt = 0
  #restarts: number[] = []
  #protocol?: number
  #calls = new Map<string, ActiveCall>()
  #busy = 0
  #queue = new Map<symbol, (reason?: Fault) => void>()
  #drained?: () => void

  constructor(binding: RpcBinding, options: Options, key: string, pinned: { entry: string, digest: string },
              reserveWaiter: () => () => void, remove: () => void) {
    const { profileId, pluginId, partitionId, activationId, planDigest } = binding
    this.#binding = Object.freeze({ profileId, pluginId, partitionId, activationId, planDigest })
    this.#options = options
    this.#pinned = pinned
    this.#key = key
    this.#reserveWaiter = reserveWaiter
    this.#remove = remove
    this.#onFault = binding.onFault
    this.#services = index(binding.services)
    this.#callbacks = index(binding.callbacks ?? [])
    if (!this.#services.size || [...this.#callbacks.values()].some(callback =>
      !['read', 'pure'].includes(callback.effect) || typeof callback.handle !== 'function')) {
      throw new RpcError('INVALID_MANIFEST')
    }
  }

  get identity() { return this.#identity }
  get status() {
    return {
      state: this.#state, live: Boolean(this.#wire?.live), protocol: this.#protocol,
      ready: this.#state === 'READY', accepting: this.#state === 'READY' && this.#busy < this.#options.slots,
      inFlight: this.#busy, queued: this.#queue.size, lastFailure: this.#lastFailure
    }
  }

  async start(timeoutMs = NORMAL_MS, signal?: AbortSignal): Promise<void> {
    if (this.#state === 'CLOSING' || this.#state === 'CLOSED') throw new RpcError('SCOPE_CLOSED')
    if (this.#state === 'QUARANTINED') throw new RpcError('QUARANTINED')
    if (this.#state === 'PAUSED') throw new RpcError('NOT_READY')
    if (signal?.aborted) throw new RpcError('CANCELLED')
    if (timeoutMs <= 0) throw new RpcError('DEADLINE_EXCEEDED')
    if (this.#state === 'READY') return
    if (this.#state === 'OPEN' && Date.now() - this.#openedAt < this.#options.circuitMs) {
      throw new RpcError('UNAVAILABLE')
    }
    const deadline = Date.now() + bounded(timeoutMs, NORMAL_MS)
    const leave = this.#reserveWaiter()
    try {
      if (!this.#starting) {
        const restarting = this.#state === 'OPEN'
        this.#state = 'STARTING'
        this.#starting = this.#launch(restarting).finally(() => { this.#starting = undefined })
      }
      await limit(this.#starting, deadline, signal)
    } finally { leave() }
  }

  async #launch(restarting: boolean) {
    const clean = await this.#retired
    if (this.#state !== 'STARTING') throw new RpcError('SCOPE_CLOSED')
    if (!clean) {
      this.#state = 'QUARANTINED'
      throw new RpcError('QUARANTINED')
    }
    let release: () => void
    try { release = this.#options.budget.reserve('host') }
    catch (error) { this.#state = restarting ? 'OPEN' : 'IDLE'; throw error }
    if (restarting) this.#restarts.push(Date.now())
    this.#identity = Object.freeze({ ...this.#binding, hostEpoch: randomUUID() })
    try {
      const worker = launchTrusted(this.#pinned)
      this.#worker = worker
      this.#retired = worker.closed.then(clean => { release(); return clean })
      const rpc = new Connection(worker.child, {
        closed: reason => this.#lost(reason),
        invoke: params => this.#reverse(params),
        progress: params => this.#progress(params)
      })
      this.#wire = rpc
      const challenge = randomUUID()
      const planDigest = this.#binding.planDigest
      const versions = this.#options.protocols
      const hello = await rpc.request('host.hello', { challenge, planDigest, versions },
        Date.now() + this.#options.handshakeMs)
      if (!exact(hello, ['challenge', 'planDigest', 'versions']) ||
          hello.challenge !== challenge || hello.planDigest !== planDigest || !validProtocols(hello.versions)) {
        throw new RpcError('INCOMPATIBLE', 'startup')
      }
      const offered = hello.versions
      const protocol = versions.find(version => offered.includes(version))
      if (!protocol) throw new RpcError('INCOMPATIBLE', 'startup')
      const deadline = Date.now() + this.#options.initMs
      const initialized = await rpc.request('plugin.initialize', {
        protocol, planDigest, hostEpoch: this.#identity.hostEpoch,
        callbacks: [...this.#callbacks.values()].map(wire)
      }, deadline)
      if (!exact(initialized, ['protocol']) || initialized.protocol !== protocol ||
          await rpc.request('plugin.start', {}, deadline) !== true) throw new RpcError('INCOMPATIBLE', 'startup')
      const ready = await rpc.request('plugin.ready', {}, deadline)
      if (!exact(ready, ['services']) || !verify(ready.services, this.#services)) {
        throw new RpcError('INCOMPATIBLE', 'startup')
      }
      if (restarting && await rpc.request('host.ping', {}, deadline) !== true) {
        throw new RpcError('UNAVAILABLE', 'startup')
      }
      if (this.#state !== 'STARTING' || !rpc.live) throw new RpcError('SCOPE_CLOSED')
      this.#protocol = protocol
      this.#state = 'READY'
      this.#lastFailure = undefined
      this.#scheduleProbe(rpc, 0)
    } catch (error) {
      if (!this.#worker) release()
      const reason = error instanceof RpcError ? error.code : 'UNAVAILABLE'
      if (this.#wire) this.#wire.destroy(reason)
      else if (this.#state === 'STARTING') this.#lost(reason)
      await this.#retired
      throw new RpcError(reason, 'startup')
    }
  }

  #scheduleProbe(rpc: Connection, missed: number) {
    if (!rpc.live || this.#state === 'CLOSING' || this.#state === 'CLOSED') return
    const period = this.#options.probeMs
    this.#probe = setTimeout(async () => {
      try {
        if (await rpc.request('host.ping', {}, Date.now() + Math.min(period, 5000)) === true) {
          return this.#scheduleProbe(rpc, 0)
        }
      } catch { /* counted below */ }
      if (missed >= 2) rpc.destroy('UNAVAILABLE')
      else this.#scheduleProbe(rpc, missed + 1)
    }, period)
    this.#probe.unref()
  }

  #lost(reason: Fault) {
    const published = this.#state === 'READY' || this.#state === 'PAUSED'
    clearTimeout(this.#probe)
    this.#protocol = undefined
    this.#wire = undefined
    const worker = this.#worker
    this.#worker = undefined
    if (worker && worker.child.exitCode === null && worker.child.signalCode === null) {
      worker.child.kill('SIGKILL')
    }
    for (const wake of this.#queue.values()) wake('UNAVAILABLE')
    if (this.#state === 'CLOSING' || this.#state === 'CLOSED') return
    this.#lastFailure = reason
    this.#openedAt = Date.now()
    this.#restarts = this.#restarts.filter(at => this.#openedAt - at <= 300_000)
    this.#state = this.#restarts.length >= 3 ||
      ['UNTRUSTED_PACKAGE', 'SANDBOX_UNAVAILABLE', 'INCOMPATIBLE'].includes(reason) ? 'QUARANTINED' : 'OPEN'
    if (published && this.#onFault) {
      const identity = this.#identity!
      void Promise.resolve().then(() => this.#onFault!(identity, reason)).catch(() => {
        if (this.#identity === identity && this.#state === 'OPEN') this.#state = 'QUARANTINED'
      })
    }
  }
  reset(): void {
    if (this.#state !== 'QUARANTINED' && this.#state !== 'OPEN') throw new RpcError('NOT_READY')
    this.#restarts = []
    this.#state = 'IDLE'
  }

  async #acquire(deadline: number, signal: AbortSignal) {
    if (this.#state !== 'READY') throw new RpcError('NOT_READY')
    if (signal.aborted) throw new RpcError('CANCELLED')
    if (deadline <= Date.now()) throw new RpcError('DEADLINE_EXCEEDED')
    if (this.#busy < this.#options.slots) { this.#busy++; return }
    const leave = this.#reserveWaiter()
    const until = Math.min(deadline, Date.now() + this.#options.queueMs)
    await new Promise<void>((resolve, reject) => {
      const key = Symbol()
      const cancel = () => wake('CANCELLED')
      const wake = (reason?: Fault) => {
        if (!this.#queue.delete(key)) return
        leave()
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        if (reason) reject(new RpcError(reason))
        else { this.#busy++; resolve() }
      }
      this.#queue.set(key, wake)
      const timer = setTimeout(() => wake(until === deadline ? 'DEADLINE_EXCEEDED' : 'BUSY'),
        Math.max(1, until - Date.now()))
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
  #release() {
    this.#busy--
    if (this.#state === 'READY') this.#queue.values().next().value?.()
    if (this.#busy === 0) this.#drained?.()
  }
  #check(access: Access) {
    if (access.deadline <= Date.now()) throw new RpcError('DEADLINE_EXCEEDED')
    if (this.#identity !== access.identity) throw new RpcError('STALE_HANDLE')
    try {
      if (this.#options.authorize?.(Object.freeze({ ...access, input: structuredClone(access.input) })) === true) return
    } catch { /* policy failures are denials */ }
    throw new RpcError('DENIED')
  }

  async invoke(slot: string, method: string, input: unknown, options: Invocation): Promise<unknown> {
    const parent = chain.getStore()
    if (parent && (parent.hosts.length >= 16 || parent.hosts.includes(this.#key))) throw new RpcError('CALL_CYCLE')
    const deadline = Math.min(Date.now() + bounded(options.timeoutMs ?? NORMAL_MS, NORMAL_MS),
      parent?.deadline ?? Infinity)
    const attempt = options.attempt ?? 1
    if (!label(options.operationId) || !Number.isSafeInteger(attempt) || attempt < 1) {
      throw new RpcError('INVALID_ARGUMENT')
    }
    const service = this.#services.get(JSON.stringify([slot, method]))
    if (!service) throw new RpcError('DENIED')
    let serialized: string
    try { serialized = jsonText(input) } catch { throw new RpcError('INVALID_ARGUMENT') }
    const snapshot: unknown = JSON.parse(serialized)
    validate(service.input, snapshot, 'invoke')
    const local = new AbortController()
    const signal = AbortSignal.any([local.signal, ...[options.signal, parent?.signal]
      .filter((s): s is AbortSignal => Boolean(s))])
    await this.start(deadline - Date.now(), signal)
    const rpc = this.#wire
    if (!rpc) throw new RpcError('UNAVAILABLE')
    await this.#acquire(deadline, signal)
    const callRef = randomUUID()
    let record: TransportAttempt | undefined
    let persist: (() => void) | undefined
    let sent = false
    try {
      if (this.#wire !== rpc || this.#state !== 'READY') throw new RpcError('STALE_HANDLE')
      const identity = this.#identity!
      const access: Access = { identity, direction: 'forward', stage: 'invoke', service,
        operationId: options.operationId, attempt, input: snapshot, deadline }
      this.#check(access)
      const active: ActiveCall = {
        access, signal, hosts: [...(parent?.hosts ?? []), this.#key], sequence: 0,
        unacked: 0, onProgress: options.onProgress, stream: Promise.resolve()
      }
      this.#calls.set(callRef, active)
      const result = await rpc.request('service.invoke', {
        callRef, slot, method, operationId: access.operationId, attempt, input: snapshot,
        remainingMs: Math.max(1, deadline - Date.now())
      }, deadline, signal, () => {
        if (service.effect === 'write' || service.effect === 'external') {
          record = {
            identity, operationId: access.operationId, attempt, slot, method,
            digest: createHash('sha256').update(serialized).digest('hex'), state: 'possible'
          }
          persist = beforeWrite(this.#options.store, record)
        }
        sent = true
      })
      if (active.unacked) await limit(active.stream, deadline, signal)
      if (!rpc.live || signal.aborted) throw new RpcError(signal.aborted ? 'CANCELLED' : 'UNAVAILABLE')
      this.#check({ ...access, stage: 'return' })
      validate(service.output, result, 'return')
      if (record && persist) { record.state = 'replied'; persist() }
      return result
    } catch (error) {
      if (record && persist) {
        record.state = 'unknown'
        persist()
        throw new RpcError('OUTCOME_UNKNOWN', 'invoke', true)
      }
      if (error instanceof RpcError) {
        if (sent && error.outcome !== 'unknown') throw new RpcError(error.code, 'return', true)
        throw error
      }
      throw new RpcError('UNAVAILABLE', 'transport', sent)
    } finally {
      local.abort()
      this.#calls.delete(callRef)
      this.#release()
    }
  }

  async #reverse(params: unknown) {
    if (!exact(params, ['callRef', 'slot', 'method', 'input']) || !label(params.callRef) ||
        this.#state !== 'READY') throw new RpcError('DENIED')
    const active = this.#calls.get(params.callRef)
    const service = this.#callbacks.get(JSON.stringify([params.slot, params.method]))
    if (!active || active.signal.aborted || !service) throw new RpcError('DENIED')
    const access: Access = { ...active.access, input: params.input, direction: 'reverse', service }
    this.#check(access)
    validate(service.input, params.input, 'invoke')
    const { deadline } = access
    const { signal, hosts } = active
    const result = await limit(chain.run({ hosts, signal, deadline }, async () =>
      service.handle(structuredClone(params.input), Object.freeze({ ...access, signal }))), deadline, signal)
    if (active.signal.aborted || this.#calls.get(params.callRef) !== active) throw new RpcError('STALE_HANDLE')
    this.#check({ ...access, stage: 'return' })
    validate(service.output, result, 'return')
    return result
  }

  #progress(params: unknown) {
    if (!exact(params, ['callRef', 'streamId', 'seq', 'value']) ||
        !label(params.callRef) || !label(params.streamId) || !Number.isSafeInteger(params.seq)) {
      throw new FrameError('INVALID_FRAME')
    }
    const call = this.#calls.get(params.callRef)
    if (!call || call.signal.aborted) return
    if (!call.onProgress || call.unacked >= 16 || (call.streamId && call.streamId !== params.streamId) ||
        params.seq !== call.sequence + 1) throw new FrameError('INVALID_FRAME')
    call.unacked++
    const streamId = call.streamId = params.streamId
    const seq = ++call.sequence
    const rpc = this.#wire!
    call.stream = call.stream.then(async () => {
      if (call.signal.aborted || !rpc.live) return
      this.#check({ ...call.access, stage: 'return' })
      await call.onProgress!({ streamId, seq, value: params.value })
      call.unacked--
      if (!call.signal.aborted && rpc.live) rpc.notify('$/progressAck', { callRef: params.callRef, streamId, seq })
    })
    void call.stream.catch(() => rpc.destroy('PROTOCOL_VIOLATION'))
  }

  async #control(method: string) {
    if (!this.#wire) throw new RpcError('NOT_READY')
    return this.#wire.request(method, {}, Date.now() + this.#options.handshakeMs)
  }
  async pause() {
    if (this.#state !== 'READY') throw new RpcError('NOT_READY')
    this.#state = 'PAUSED'
    for (const wake of this.#queue.values()) wake('NOT_READY')
    if (await this.#control('plugin.pause') !== true) throw new RpcError('NOT_READY')
  }
  async checkpoint() {
    if (this.#state !== 'PAUSED' || this.#busy) throw new RpcError('BUSY')
    return this.#control('plugin.checkpoint')
  }
  async resume() {
    if (this.#state !== 'PAUSED' || await this.#control('plugin.resume') !== true ||
        !this.#wire?.live || this.#state !== 'PAUSED') throw new RpcError('NOT_READY')
    this.#state = 'READY'
  }
  close(): Promise<void> {
    this.#closing ??= this.#shutdown()
    return this.#closing
  }
  async #shutdown() {
    const wasReady = this.#state === 'READY' || this.#state === 'PAUSED'
    this.#state = 'CLOSING'
    clearTimeout(this.#probe)
    for (const wake of this.#queue.values()) wake('SCOPE_CLOSED')
    if (this.#busy) {
      const drained = new Promise<void>(resolve => { this.#drained = resolve })
      await limit(drained, Date.now() + this.#options.drainMs).catch(() => undefined)
    }
    const rpc = this.#wire
    if (wasReady && rpc?.live && !this.#busy) {
      try { await rpc.request('plugin.stop', {}, Date.now() + this.#options.killMs) }
      catch { /* reclaim the worker even if cooperative stop failed */ }
    }
    rpc?.destroy('SCOPE_CLOSED')
    const clean = await limit(this.#retired, Date.now() + this.#options.killMs)
    this.#state = 'CLOSED'
    this.#remove()
    if (!clean) throw new RpcError('UNAVAILABLE', 'shutdown')
  }
}

export type { RpcHost }
