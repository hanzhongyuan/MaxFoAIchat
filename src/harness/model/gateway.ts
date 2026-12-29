import { harnessClass } from '../parts/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import type { ToolCall, ToolResult } from '../tools/types.ts'
import { fingerprint, nonempty, object } from './codec.ts'

/** This trusted entry point is used only by adapters with a pre-effect callback.
 * HTTP chat/completions has no such contract and always stays in proposal mode. */
export type GatewayPolicy =
  | { mode: 'suggest' }
  | { mode: 'fixed'; call: ToolCall }
  | { mode: 'dynamic'; intercept: boolean; maxCalls: number }

export interface ProviderAction {
  call: ToolCall
  operationId: string
  result?: ToolResult
}

export interface ProviderLedger {
  parentId: string
  mode: GatewayPolicy['mode']
  sealed: boolean
  actions: ProviderAction[]
}

interface StoredLedger extends ProviderLedger {
  policy: GatewayPolicy
}

export interface GatewayOptions {
  /** Synchronous final check against the exact approved identity, versions and parameters. */
  authorize: (parentId: string, call: ToolCall) => boolean
  /** Delegate to the ordinary tool manager, with a host-assigned operation id. */
  execute: (parentId: string, call: ToolCall) => Promise<ToolResult>
  /** Query the original operation after a lost callback. Never invokes the tool. */
  inspect?: (parentId: string, operationId: string) => ToolResult | undefined
}

const bucket = 'harness.model.actions'
export function mayHaveProviderEffects(store: Store, parentId: string): boolean {
  const ledger = store.get<StoredLedger>(bucket, parentId)
  return Boolean(ledger && ledger.mode !== 'suggest')
}
const pending = (result?: ToolResult) =>
  !result || ['approval', 'pending', 'unknown'].includes(result.status) ||
    (result.status === 'cancelled' && result.attempts > 0 && !result.receipt)

function validate(call: ToolCall) {
  if (!nonempty(call.id) || !nonempty(call.ref) || !object(call.args)) {
    throw new Error('A stable provider call id and complete action are required')
  }
  if (call.dependsOn && (!Array.isArray(call.dependsOn) || !call.dependsOn.every(nonempty) ||
      call.dependsOn.length !== new Set(call.dependsOn).size)) throw new Error('Invalid provider dependencies')
}

/** One durable list for each authenticated provider request, not each callback delivery. */
class BuiltinProviderActionGateway {
  readonly #store: Store
  readonly #options: GatewayOptions

  constructor(store: Store, options: GatewayOptions) {
    this.#store = store
    this.#options = options
  }

  open(parentId: string, policy: GatewayPolicy): ProviderLedger {
    if (!nonempty(parentId)) throw new Error('Missing parent request')
    if (policy.mode === 'fixed') validate(policy.call)
    else if (policy.mode === 'dynamic') {
      if (policy.intercept !== true || !Number.isSafeInteger(policy.maxCalls) || policy.maxCalls < 1) {
        throw new Error('Dynamic execution requires per-action interception and a finite limit')
      }
    } else if (policy.mode !== 'suggest') throw new Error('Invalid provider action mode')
    return this.#store.transaction(() => {
      const old = this.#store.get<StoredLedger>(bucket, parentId)
      if (old && fingerprint(old.policy) !== fingerprint(policy)) {
        throw new Error('Cannot change policy on an existing model request')
      }
      if (!old) {
        this.#store.set<StoredLedger>(bucket, parentId, {
          parentId, policy, mode: policy.mode, sealed: false, actions: [],
        })
      }
      return this.inspect(parentId)
    })
  }

  #get(parentId: string): StoredLedger {
    const ledger = this.#store.get<StoredLedger>(bucket, parentId)
    if (!ledger) throw new Error('Unknown parent request')
    return ledger
  }

  public find(parentId: string): ProviderLedger | undefined {
    const ledger = this.#store.get<StoredLedger>(bucket, parentId)
    if (!ledger) return undefined
    const { actions, mode, sealed } = ledger
    return { parentId, actions, mode, sealed }
  }

  inspect(parentId: string): ProviderLedger {
    const { actions, mode, sealed } = this.#get(parentId)
    return { parentId, actions, mode, sealed }
  }

  /** Sealing prevents more releases. It never turns a missing result into a negative receipt. */
  seal(parentId: string): ProviderLedger {
    return this.#store.transaction(() => {
      const log = this.#get(parentId)
      log.sealed = true
      this.#store.set(bucket, parentId, log)
      return this.inspect(parentId)
    })
  }

  #record(parentId: string, operationId: string, result: ToolResult): ToolResult {
    return this.#store.transaction(() => {
      const log = this.#get(parentId)
      const action = log.actions.find(a => a.operationId === operationId)
      if (!action || result.id !== operationId || result.ref !== action.call.ref) {
        throw new Error('Mismatched tool receipt')
      }
      if (action.result && !pending(action.result)) return action.result
      action.result = result
      this.#store.set(bucket, parentId, log)
      return result
    })
  }

  reconcile(parentId: string): ProviderLedger {
    for (const action of this.inspect(parentId).actions) {
      if (!pending(action.result)) continue
      const evidence = this.#options.inspect?.(parentId, action.operationId)
      if (evidence) this.#record(parentId, action.operationId, evidence)
    }
    return this.inspect(parentId)
  }

  async propose(parentId: string, proposal: ToolCall): Promise<ToolResult> {
    validate(proposal)
    const call = structuredClone(proposal)
    const operationId = 'provider-' + fingerprint([parentId, call.id])
    const base = { id: operationId, ref: call.ref, attempts: 0 }
    const unresolved: ToolResult = { ...base, status: 'unknown', reason: '等待核实原操作' }
    const deny = (reason: string): ToolResult => ({ ...base, status: 'blocked', reason })
    if (this.#store.inTransaction === true) return deny('外层事务尚未提交，禁止派出工具调用')
    const dependencies: string[] = []
    const previous = this.#store.transaction(() => {
      const ledger = this.#get(parentId)
      const { actions, policy } = ledger
      const existing = actions.find(a => a.call.id === call.id)
      if (existing) {
        if (fingerprint(existing.call) !== fingerprint(call)) return deny('子调用编号冲突')
        if (this.#options.authorize(parentId, structuredClone(call)) !== true) return deny('无权查看原动作结果')
        return existing.result ?? unresolved
      }
      if (ledger.sealed || policy.mode === 'suggest') return deny('不允许服务端执行')
      if (policy.mode === 'fixed') {
        if (actions.length || fingerprint(policy.call) !== fingerprint(call)) return deny('与固定动作不符')
      } else if (actions.length >= policy.maxCalls) return deny('超过获准次数')
      if (actions.some(a => pending(a.result))) return deny('前序操作待核实')
      for (const id of call.dependsOn ?? []) {
        const previous = actions.find(a => a.call.id === id)
        if (previous?.result?.status !== 'succeeded') return deny('缺少本次请求的前序回执')
        dependencies.push(previous.operationId)
      }
      if (this.#options.authorize(parentId, structuredClone(call)) !== true) return deny('当前动作未经批准')
      // Commit the claim before invoking any adapter. Replays can only observe this operation.
      actions.push({ call, operationId })
      this.#store.set(bucket, parentId, ledger)
      return undefined
    })
    if (previous) return previous
    try {
      const result = await this.#options.execute(parentId, {
        ...call, id: operationId, ...(dependencies.length ? { dependsOn: dependencies } : {}),
      })
      return this.#record(parentId, operationId, result)
    } catch {
      return this.#record(parentId, operationId, unresolved)
    }
  }
}

export type ProviderActionGateway = BuiltinProviderActionGateway
export const ProviderActionGateway = harnessClass('ProviderActionGateway', BuiltinProviderActionGateway, import.meta.url)
