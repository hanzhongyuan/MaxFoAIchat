import { randomUUID } from 'node:crypto'
import type { Store } from '../store/index.ts'

export type Fault = 'INVALID_MANIFEST' | 'UNTRUSTED_PACKAGE' | 'INCOMPATIBLE' |
  'NOT_READY' | 'UNAVAILABLE' | 'SCOPE_CLOSED' | 'STALE_HANDLE' | 'CALL_CYCLE' |
  'DENIED' | 'SANDBOX_UNAVAILABLE' | 'BUSY' | 'DEADLINE_EXCEEDED' | 'CANCELLED' |
  'OUTCOME_UNKNOWN' | 'IDEMPOTENCY_CONFLICT' | 'STORE_UNAVAILABLE' | 'QUARANTINED' |
  'INVALID_ARGUMENT' | 'INVALID_RESULT' | 'PROTOCOL_VIOLATION' | 'REMOTE_ERROR'
export type Phase = 'admission' | 'startup' | 'transport' | 'invoke' | 'return' | 'shutdown'

/** Never propagate exception text, stderr or parameter values from a plugin to diagnostics. */
export class RpcError extends Error {
  readonly code: Fault
  readonly stage: Phase
  readonly retryable: boolean
  readonly outcome: 'not_started' | 'unknown'
  readonly traceId: string
  readonly safeMessage: string
  readonly category = 'ipc'
  constructor(code: Fault, stage: Phase = 'admission', sent = false, traceId: string = randomUUID()) {
    super(code)
    this.name = 'RpcError'
    this.code = code
    this.stage = stage
    this.traceId = traceId
    this.safeMessage = code
    this.outcome = sent ? 'unknown' : 'not_started'
    this.retryable = !sent && ['BUSY', 'UNAVAILABLE', 'NOT_READY'].includes(code)
  }
}

export interface RpcService {
  slot: string
  method: string
  version: string
  effect: 'pure' | 'read' | 'write' | 'external'
  input?: (value: unknown) => boolean
  output?: (value: unknown) => boolean
}

export interface RpcBinding {
  profileId: string
  pluginId: string
  partitionId: string
  activationId: string
  planDigest: string
  entry: string
  trust: 'trusted' | 'restricted'
  services: readonly RpcService[]
  /** Reverse calls are an explicit, separate allowlist of typed service methods. */
  callbacks?: readonly RpcCallback[]
  onFault?: (identity: BoundIdentity, reason: Fault) => unknown
}
export type BoundIdentity = Readonly<Pick<RpcBinding, 'profileId' | 'pluginId' |
  'partitionId' | 'activationId' | 'planDigest'> & { hostEpoch: string }>

export interface Access {
  identity: BoundIdentity
  direction: 'forward' | 'reverse'
  stage: 'invoke' | 'return'
  service: Readonly<RpcService>
  operationId: string
  attempt: number
  input: unknown
  deadline: number
}
export interface RpcCallback extends RpcService {
  /** Effectful capabilities must go through the host's own ledger and authority. */
  effect: 'pure' | 'read'
  handle: (input: unknown, context: Readonly<Access & { signal: AbortSignal }>) => unknown
}
export interface Invocation {
  operationId: string
  attempt?: number
  timeoutMs?: number
  signal?: AbortSignal
  onProgress?: (part: { streamId: string, seq: number, value: unknown }) => void | Promise<void>
}

export interface RpcSupervisorOptions {
  /** Entries are installed by the trusted host, never supplied from a plugin manifest. */
  allowed: readonly { entry: string, sha256: string }[]
  authorize?: (context: Readonly<Access>) => boolean
  /** Required for potentially non-idempotent IPC requests. */
  store?: Store
  budget?: ProcessBudget
  protocols?: readonly number[]
  slots?: number
  maxWaiters?: number
  queueMs?: number
  handshakeMs?: number
  initMs?: number
  probeMs?: number
  drainMs?: number
  killMs?: number
  circuitMs?: number
}

export function bounded(value: number, ceiling: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new RpcError('INVALID_MANIFEST')
  return value
}

/** A process is charged before spawn. The caller must hold the release closure until exit. */
export class ProcessBudget {
  #hosts = 0
  #tools = 0
  readonly #maxHosts: number
  readonly #maxTools: number

  constructor(maxHosts = 4, maxTools = 8) {
    this.#maxHosts = bounded(maxHosts, 4)
    this.#maxTools = bounded(maxTools, 8)
  }
  get usage() {
    return { hosts: this.#hosts, tools: this.#tools, total: this.#hosts + this.#tools }
  }
  preflight(resident: number, nested: number, toolTree: number): void {
    if (![resident, nested, toolTree].every(n => Number.isSafeInteger(n) && n >= 0) ||
      resident + nested > this.#maxHosts || toolTree > this.#maxTools) throw new RpcError('BUSY')
  }
  reserve(kind: 'host' | 'tool', count = 1): () => void {
    if (kind !== 'host' && kind !== 'tool') throw new RpcError('INVALID_ARGUMENT')
    bounded(count, kind === 'host' ? 1 : 8)
    if (kind === 'host') {
      if (this.#hosts === this.#maxHosts) throw new RpcError('BUSY')
      this.#hosts++
    } else {
      if (this.#tools + count > this.#maxTools) throw new RpcError('BUSY')
      this.#tools += count
    }
    let held = true
    return () => {
      if (!held) return
      if (kind === 'host') this.#hosts--
      else this.#tools -= count
      held = false
    }
  }
}

export const localProcessBudget = new ProcessBudget()

/**
 * Records transport evidence only. A returned frame is not a verified external receipt.
 * The effect ledger reconciles uncertain operations. Replays never run implicitly here.
 */
export interface TransportAttempt {
  identity: BoundIdentity
  operationId: string
  attempt: number
  slot: string
  method: string
  digest: string
  state: 'possible' | 'unknown' | 'replied'
}
const attempts = 'kernel.rpc.attempts'
function attemptKey(identity: BoundIdentity, id: string) {
  return JSON.stringify([identity.profileId, identity.partitionId, id])
}

export function transportAttempt(store: Store, identity: BoundIdentity, id: string) {
  return store.get<TransportAttempt>(attempts, attemptKey(identity, id))
}

function canCommitAttempt(store: Store): boolean {
  try {
    if (!('inspect' in store) || typeof store.inspect !== 'function') return false
    const info: unknown = store.inspect()
    return typeof info === 'object' && info !== null && 'durability' in info &&
      info.durability === 'disk' && store.inTransaction === false
  } catch {
    return false
  }
}

export function beforeWrite(store: Store | undefined, attempt: TransportAttempt): () => void {
  if (!store || !canCommitAttempt(store)) throw new RpcError('STORE_UNAVAILABLE')
  const key = attemptKey(attempt.identity, attempt.operationId)
  try {
    store.transaction(() => {
      if (store.get(attempts, key)) throw new RpcError('IDEMPOTENCY_CONFLICT')
      store.set(attempts, key, attempt)
    })
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('STORE_UNAVAILABLE')
  }
  return () => {
    try {
      store.set(attempts, key, attempt)
    } catch {
      // The original "possible" record still prevents accidental replay after a crash.
      throw new RpcError('OUTCOME_UNKNOWN', 'return', true)
    }
  }
}
