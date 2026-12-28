import { randomUUID } from 'node:crypto'
import { active, Activity, Resources } from './resources.ts'
import { AssemblyError, check } from './validation.ts'
import type { ActivationContext, Contract, Provide, ScopeTemplate, Service, ServiceFactory } from './types.ts'

interface Instance {
  activationId: string
  plugin: string
  handle?: string
  value: Promise<Service>
  dispose: () => Promise<void>
}

export class Scope {
  readonly id: string
  readonly parent?: Scope
  readonly children = new Set<Scope>()
  readonly activity = new Activity()
  readonly abort = new AbortController()
  readonly denied: ReadonlySet<string>
  closing?: Promise<void>
  readonly #bindings: ScopeTemplate['bindings']
  #instances = new Map<string, Instance>()

  constructor(id: string, parent?: Scope, template?: ScopeTemplate) {
    this.id = id
    this.parent = parent
    this.#bindings = template?.bindings
    this.denied = new Set([...(parent?.denied ?? []), ...(template?.deny ?? [])])
    parent?.children.add(this)
  }
  binding(slot: string): string | undefined {
    // Select once, before checking visibility or availability. A refusal is terminal.
    return this.#bindings?.[slot] ?? this.parent?.binding(slot)
  }
  assertOpen(): void {
    check(!this.abort.signal.aborted && !this.closing, 'SCOPE_CLOSED', this.id)
    this.parent?.assertOpen()
  }
  get size(): number { return this.#instances.size }

  resolve(provider: Provide, context: ActivationContext, contract: Contract,
    factory: ServiceFactory, handle?: string): Promise<Service> {
    this.assertOpen()
    const transient = provider.lifetime === 'transient'
    const key = [context.activationId, provider.key, transient ? (handle ?? randomUUID()) : ''].join('/')
    const existing = this.#instances.get(key)
    if (existing) return existing.value

    const stack = new Resources()
    const stop = new AbortController()
    const signal = AbortSignal.any([this.abort.signal, context.signal, stop.signal])
    const value = Promise.resolve().then(async () => {
      active(signal)
      const object = await factory(Object.freeze({ ...context, scopeId: this.id, signal, defer: stack.defer }))
      active(signal)
      check(object && Object.keys(contract.methods).every(name =>
        Object.hasOwn(object, name) && typeof object[name] === 'function'), 'INCOMPATIBLE', provider.key)
      return Object.freeze({ ...object })
    })
    const instance = {
      activationId: context.activationId, plugin: context.plugin, value,
      handle: transient ? handle : undefined,
      dispose: async () => {
        stop.abort(new AssemblyError('STALE_HANDLE'))
        await value.catch(() => undefined)
        await stack.dispose()
      }
    }
    this.#instances.set(key, instance)
    void value.catch(async () => {
      if (this.#instances.get(key) === instance) this.#instances.delete(key)
      await stack.dispose().catch(() => undefined)
    })
    return value
  }

  async release(predicate: (instance: Instance) => boolean, order: readonly string[]): Promise<void> {
    const selected = [...this.#instances.entries()].filter(([, value]) => predicate(value))
    selected.sort(([, a], [, b]) => order.indexOf(b.plugin) - order.indexOf(a.plugin))
    let failed = false
    for (const [key, instance] of selected) {
      if (!this.#instances.delete(key)) continue
      try { await instance.dispose() } catch { failed = true }
    }
    check(!failed, 'CLEANUP_FAILED')
  }
}
