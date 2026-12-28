import { randomUUID } from 'node:crypto'
import { preflight } from './plan.ts'
import { Lifecycle } from './lifecycle.ts'
import type { Activation } from './lifecycle.ts'
import { active, Activity, Admission, timer, wait } from './resources.ts'
import type { QueueCapacity } from './resources.ts'
import { Scope } from './instances.ts'
import { AssemblyError, check, checked, freeze, positive } from './validation.ts'
import type { Access, AssemblySpec, Bundle, CallContext, CallOptions, Group, HostOptions, HostState,
  Loaders, Method, Operation, Plan, Provide } from './types.ts'

interface Route {
  provider: Provide
  activation: Activation
  method: Method
}
interface Frame extends Partial<Operation> {
  source: string
  chain: string[]
  deadline: number
  parent?: AbortSignal
  scope: Scope
  handle: string
  expected?: Map<string, string>
}

export interface ServiceHandle {
  invoke(method: string, input: unknown, options?: Omit<CallOptions, 'key' | 'scope'>): Promise<unknown>
  release(): Promise<void>
}

export class AssemblyHost {
  readonly plan: Plan
  readonly partitionId: string
  #life: Lifecycle
  #root = new Scope('root')
  #scopes = new Map<string, Scope>([['root', this.#root]])
  #used = new Set<string>(['root'])
  #gates = new Map<string, Admission>()
  #queue: QueueCapacity
  #boot?: Promise<void>
  #stop?: Promise<void>
  #trial: boolean
  #activity = new Activity()
  #jobs = new Set<string>()
  #jobActivity = new Activity()
  #preparing = false
  #frozen = false
  #frozenPlugins?: Set<string>

  constructor(spec: AssemblySpec, loaders: Loaders, options: HostOptions = {}, trial = false) {
    // Loading an in-process implementation requires the catalog owner to vouch for it.
    // Nothing in a plugin's own manifest grants that right.
    const catalog = new Map<string, Bundle>()
    const trust = options.trust
    this.plan = preflight(spec, { ...options, allowIsolated: !!options.isolated,
      trust(bundle, manifest, mode) {
        if (trust?.(bundle, manifest, mode) !== true) return false
        catalog.set(manifest.id, bundle)
        return true
      }
    })
    this.#trial = trial
    this.#queue = {count: 0, limit: options.maxWaiters ?? 256}
    this.#life = new Lifecycle(this.plan, loaders, Object.freeze({ ...options }), trial, catalog,
      async activation => {
        for (const scope of [...this.#scopes.values()].reverse()) {
          await scope.release(instance => instance.activationId === activation.context.activationId, this.#life.order)
        }
      })
    this.partitionId = this.#life.partitionId
  }
  get status(): HostState { return this.#life.status }
  get activeCalls(): number { return this.#activity.count }
  get activeJobs(): number { return this.#jobs.size }
  get preparing(): boolean { return this.#preparing }
  get trial(): boolean { return this.#trial }
  get frozen(): boolean { return this.#frozen || this.#frozenPlugins !== undefined }
  start(): Promise<void> {
    if (this.#stop) return Promise.reject(new AssemblyError('STALE_HANDLE'))
    return this.#boot ??= this.#life.boot()
  }
  inspect() {
    const healthy = this.#life.healthy()
    const plugins = this.#life.order.map(id => {
      const stage = this.#life.stage.get(id)!
      const node = this.plan.nodes[id]
      const missing = node.dependencies.filter(dep => !this.#life.satisfied(dep, healthy))
      return {
        id, state: stage.state, ready: healthy.has(id), reason: stage.reason,
        disabled: stage.disabled, attemptsFailed: stage.failures.length, active: stage.running?.activity.count ?? 0,
        activationId: stage.running?.context.activationId,
        blocked: missing.filter(dep => dep.required).map(dep => dep.alias),
        degraded: missing.filter(dep => !dep.required).map(dep => dep.alias)
      }
    })
    return {
      status: this.status, reason: this.#life.reason, planRev: this.plan.planRev, digest: this.plan.digest,
      configMismatch: this.#life.configMismatch,
      scopes: this.#scopes.size, instances: [...this.#scopes.values()].reduce((sum, scope) => sum + scope.size, 0),
      activeCalls: this.activeCalls, activeJobs: this.activeJobs, queued: this.#queue.count,
      preparing: this.preparing, frozen: this.frozen, unclean: [...this.#life.dirty], plugins
    }
  }

  /** Host administration surface. These objects are never passed to a plugin. */
  previewDisable(id: string) { return this.#life.preview(id) }
  disable(id: string): Promise<void> { return this.#life.disable(id) }
  enable(id: string): Promise<void> { return this.#life.enable(id) }
  pause(id: string): Promise<void> { return this.#life.pause(id) }
  resume(id: string): Promise<void> { return this.#life.resume(id) }
  fault(id: string, activationId: string): Promise<boolean> { return this.#life.markFault(id, activationId) }
  restart(id: string, reset = false): Promise<void> { return this.#life.restart(id, reset) }
  /** Close long-work admissions for every branch, including independent plugins. */
  prepareRestart(): void {
    check(!this.#preparing && !this.frozen && !this.#stop && this.#life.serving, 'BUSY')
    this.#preparing = true
  }
  /** Wait outside the shutdown budget. Timing out here postpones the switch
   * without cancelling any already admitted work. */
  async waitForJobs(prepareMs: number, signal?: AbortSignal): Promise<void> {
    check(this.#preparing && !this.#stop, 'NOT_READY')
    positive(prepareMs, 2_147_483_647)
    const deadline = timer(prepareMs, signal, 'BUSY')
    try {
      active(deadline.signal)
      await wait(this.#jobActivity.drain(), deadline.signal)
      check(this.#preparing && !this.#stop && !this.activeJobs, 'BUSY')
    } finally { deadline.clear() }
  }
  freeze(affected?: readonly string[]): void {
    check(!this.frozen && !this.#stop && this.#life.serving, 'BUSY')
    if (affected) this.#frozenPlugins = new Set(affected)
    else this.#frozen = true
  }
  seal(): void {
    check(this.frozen && !this.#stop && this.#life.serving && !this.activeCalls && !this.activeJobs, 'BUSY')
    this.#frozen = true
  }
  thaw(): void {
    check(!this.#stop && this.#life.serving, 'NOT_READY')
    this.#frozen = false
    this.#frozenPlugins = undefined
    this.#preparing = false
  }

  #admit(): void {
    check(!this.#stop && !this.#frozen && this.#life.serving,
      this.status === 'BARE' ? 'STORE_UNAVAILABLE' : 'NOT_READY')
  }
  #scope(id = 'root'): Scope {
    const scope = this.#scopes.get(id)
    check(scope, 'SCOPE_CLOSED')
    scope.assertOpen()
    return scope
  }
  openScope(id: string, template: string, parentId = 'root'): void {
    this.#admit()
    check(typeof id === 'string' && id.length > 0 && id.length <= 256 && !this.#used.has(id), 'SCOPE_CONFLICT')
    check(Object.hasOwn(this.plan.scopes, template), 'DENIED')
    const parent = this.#scope(parentId)
    let depth = 0
    for (let s: Scope | undefined = parent; s; s = s.parent) depth++
    check(depth < 64, 'SCOPE_CONFLICT')
    this.#scopes.set(id, new Scope(id, parent, this.plan.scopes[template]))
    this.#used.add(id)
  }
  closeScope(id: string): Promise<void> {
    if (id === 'root') return this.stop()
    const scope = this.#scopes.get(id)
    return scope ? this.#close(scope) : Promise.resolve()
  }
  #close(scope: Scope): Promise<void> {
    return scope.closing ??= Promise.resolve().then(async () => {
      scope.abort.abort(new AssemblyError('SCOPE_CLOSED'))
      for (const child of scope.children) await this.#close(child)
      if (!this.#stop) await this.#life.cleanup(scope.id, () => scope.activity.drain(), this.#life.options.drainMs ?? 20_000)
      await this.#life.cleanup(scope.id, () => scope.release(() => true, this.#life.order))
      this.#scopes.delete(scope.id)
      scope.parent?.children.delete(scope)
    })
  }
  stop(): Promise<void> {
    return this.#stop ??= Promise.resolve().then(async () => {
      this.#frozen = true
      await this.#boot
      this.#life.stopping()
      await this.#life.cleanup('host', async () => {
        await Promise.all([this.#activity.drain(),this.#jobActivity.drain()])
      }, this.#life.options.drainMs ?? 20_000)
      this.#life.beginCleanup()
      await this.#close(this.#root)
      for (const id of this.#life.order.toReversed()) await this.#life.shutdown(id)
      this.#life.stopped()
    })
  }

  #slot(id: string): string {
    if (Object.hasOwn(this.plan.bindings, id)) return id
    const matches = Object.keys(this.plan.bindings).filter(slot => slot.startsWith(id + '@'))
    check(matches.length === 1, matches.length ? 'AMBIGUOUS' : 'NO_TARGETS', id)
    return matches[0]
  }
  #keys(slot: string, scope: Scope, key?: string, group?: Group): string[] {
    const local = scope.binding(slot)
    const keys = local === undefined ? this.plan.bindings[slot] : [local]
    check(keys?.length, 'NO_TARGETS')
    const kind = this.plan.contracts[this.plan.providers[keys[0]].contract].kind
    if (kind === 'multiple') check(key, 'AMBIGUOUS', slot)
    if (kind === 'pipeline') check(key === undefined, 'DENIED')
    if (key !== undefined) check(keys.includes(key), 'NO_TARGETS')
    const selected = key !== undefined ? [key] : [...keys]
    for (const name of selected) {
      const provider = this.plan.providers[name]
      check(!this.#frozenPlugins?.has(provider.plugin), 'NOT_READY')
      check(!group || group.candidates.includes(name) || group.scopedCandidates?.includes(name), 'INCOMPATIBLE', name)
      check(scope === this.#root || provider.exportToChildren === true, 'DENIED')
      check(!scope.denied.has(slot) && !scope.denied.has(name), 'DENIED')
    }
    return selected
  }

  /** Resolve a named handle explicitly to retain a transient instance over several calls.
   * Its activation IDs never change, even when the same plugin is restarted. */
  async resolve(id: string, options: CallOptions = {}): Promise<ServiceHandle> {
    this.#admit()
    const {key, timeoutMs, signal} = options
    if (timeoutMs !== undefined) positive(timeoutMs, 30_000)
    const scope = this.#scope(options.scope)
    const slot = this.#slot(id)
    const keys = this.#keys(slot, scope, key)
    const expected = new Map<string, string>()
    const handle = randomUUID()
    const lease = new Activity()
    let released: Promise<void> | undefined
    const t = timer(timeoutMs ?? 30_000, signal ? AbortSignal.any([signal, scope.abort.signal]) : scope.abort.signal)
    try {
      for (const targetKey of keys) {
        const target = this.plan.providers[targetKey]
        const methods = this.plan.contracts[target.contract].methods
        check(Object.entries(methods).some(([name, method]) => {
          try {
            this.#access({source:'host', scope}, target, name, method)
            return true
          } catch (error) {
            if (error instanceof AssemblyError && error.code === 'DENIED') return false
            throw error
          }
        }), 'DENIED')
        const run = await this.#life.acquire(target.plugin, t.signal)
        expected.set(targetKey, run.context.activationId)
      }
      this.#admit()
      scope.assertOpen()
    } finally { t.clear() }
    return {
      invoke: async (method, input, call = {}) => {
        check(!released && !this.#stop, 'STALE_HANDLE')
        this.#admit()
        const tied = signal && call.signal ? AbortSignal.any([signal, call.signal]) : signal ?? call.signal
        return this.#request(slot, method, input, {key, scope: scope.id, signal: tied,
          operationId: call.operationId, attempt: call.attempt, timeoutMs: call.timeoutMs ?? timeoutMs}, handle, expected, lease)
      },
      release: () => released ??= Promise.resolve().then(async () => {
        await lease.drain()
        await scope.release(item => item.handle === handle, this.#life.order)
      })
    }
  }
  async invoke(id: string, method: string, input: unknown, options: CallOptions = {}): Promise<unknown> {
    this.#admit()
    return this.#request(this.#slot(id), method, input, options, randomUUID())
  }
  async #request(slot: string, method: string, input: unknown, options: CallOptions, handle: string,
    expected?: Map<string, string>, lease?: Activity): Promise<unknown> {
    const scope = this.#scope(options.scope)
    const frame: Frame = { source: 'host', chain: [], deadline: this.#life.now() + 30_000,
      parent: options.signal, scope, handle, expected }
    return this.#dispatch(slot, method, input, options, frame, undefined, lease)
  }

  async #dispatch(slot: string, method: string, input: unknown, options: CallOptions, frame: Frame,
    group?: Group, lease?: Activity): Promise<unknown> {
    const { scope } = frame
    scope.assertOpen()
    check(frame.chain.length < 16, 'CALL_CYCLE')
    if (options.timeoutMs !== undefined) positive(options.timeoutMs, 30_000)
    const targets = this.#keys(slot, scope, options.key, group).map(key => {
      const provider = this.plan.providers[key]
      check(!frame.chain.includes(provider.plugin), 'CALL_CYCLE', provider.plugin)
      const methods = this.plan.contracts[provider.contract].methods
      check(Object.hasOwn(methods, method), 'NO_TARGETS')
      return {provider, method: methods[method]}
    })
    if (this.#preparing) check(targets.every(target => !['write','external'].includes(target.method.effect ?? 'pure')),
      'NOT_READY', 'restart pending')
    if (options.operationId !== undefined || options.attempt !== undefined ||
      targets.some(t => t.method.effect === 'external' || (t.method.effect === 'write' && !t.method.idempotent))) {
      check(typeof options.operationId === 'string' && options.operationId.trim().length &&
        options.operationId.length <= 1024 && (options.attempt === undefined ||
          (Number.isSafeInteger(options.attempt) && options.attempt > 0)), 'INVALID_ARGUMENT', 'operation')
    }
    frame.operationId = options.operationId ?? randomUUID()
    frame.attempt = options.attempt ?? 1
    let startedEffect = false
    const now = this.#life.now()
    const deadline = Math.min(frame.deadline, now + (options.timeoutMs ?? 30_000),
      ...targets.map(target => now + (target.method.timeoutMs ?? 30_000)))
    const outer = frame.parent ? AbortSignal.any([scope.abort.signal, frame.parent]) : scope.abort.signal
    const t = timer(deadline - now, outer)
    const run = async () => {
      const routes: Route[] = []
      active(t.signal)
      let value = checked(targets[0].method, 'input', input)
      for (const target of targets) {
        const key = target.provider.key
        const id = target.provider.plugin
        this.#access(frame, target.provider, method, target.method)
        const expected = frame.expected?.get(key)
        if (frame.expected) check(expected && this.#life.stage.get(id)?.running?.context.activationId === expected, 'STALE_HANDLE')
        try {
          const activation = await this.#life.acquire(id, t.signal)
          if (expected) check(activation.context.activationId === expected, 'STALE_HANDLE')
          routes.push({...target, activation})
        } catch (error) {
          if (!target.provider.optional || expected || !(error instanceof AssemblyError) ||
            !['UNAVAILABLE', 'NOT_READY', 'MISSING_REQUIRED', 'START_FAILED', 'PROBE_FAILED'].includes(error.code)) throw error
        }
      }
      for (const route of routes) {
        active(t.signal)
        const work = this.#execute(route, method, value, {...frame, deadline}, t.signal, () => { startedEffect = true })
        value = await route.activation.activity.track(work)
      }
      return value
    }
    const task = run().finally(async () => {
      try {
        if (!lease) await scope.release(instance => instance.handle === frame.handle, this.#life.order)
      } finally { t.clear() }
    })
    scope.activity.track(task)
    this.#activity.track(task)
    lease?.track(task)
    try { return await wait(task, t.signal) }
    catch (error) {
      if (startedEffect) {
        const reason = error instanceof AssemblyError ? error.code : 'SERVICE_FAILED'
        throw new AssemblyError(reason, '', 'unknown')
      }
      throw error
    }
  }

  #access(frame: Pick<Frame, 'source' | 'scope' | 'operationId' | 'attempt'>, provider: Provide, name: string, method: Method): Access {
    const permission = method.permission
    if (permission && frame.source !== 'host') {
      check(this.plan.nodes[frame.source].manifest.permissions?.includes(permission), 'DENIED')
    }
    const access: Access = {partitionId: this.partitionId, scopeId: frame.scope.id, planRev: this.plan.planRev,
      operationId: frame.operationId, attempt: frame.attempt,
      source: frame.source, provider: provider.key, method: name, permission, effect: method.effect ?? 'pure'}
    const authorize = this.#life.options.authorize
    check(authorize ? authorize(freeze(access)) === true : !permission, 'DENIED')
    if (this.#trial) check(access.effect === 'pure', 'DENIED')
    if (access.effect === 'external') check(this.#life.options.external, 'STORE_UNAVAILABLE')
    return access
  }

  async #execute(route: Route, method: string, input: unknown, frame: Frame, parent: AbortSignal,
    markEffect: () => void): Promise<unknown> {
    const { provider, activation } = route
    const { scope } = frame
    const signal = AbortSignal.any([parent, activation.context.signal])
    const current = () => {
      active(signal)
      scope.assertOpen()
      check(this.#life.now() < frame.deadline, 'DEADLINE_EXCEEDED')
      check(this.#life.stage.get(provider.plugin)?.running === activation && this.#life.healthy().has(provider.plugin),
        'STALE_HANDLE')
      return this.#access(frame, provider, method, route.method)
    }
    const args = checked(route.method, 'input', input)
    current()
    const queue = this.#life.options.queueMs ?? 5_000
    const gate = this.#gates.get(provider.key) ?? new Admission(provider.maxConcurrent ?? 16)
    this.#gates.set(provider.key, gate)
    const queued = this.#life.now()
    const release = await gate.enter(signal, queue, this.#queue)
    let releaseHost: (() => void | Promise<void>) | undefined
    const span = new AbortController()
    try {
      releaseHost = await activation.gate.enter(signal, queue - (this.#life.now() - queued), this.#queue)
      current()
      const owner = provider.lifetime === 'singleton' ? this.#root : scope
      const instance = await owner.resolve(provider, activation.context, this.plan.contracts[provider.contract],
        activation.plugin.services[provider.name], frame.handle)
      const context: CallContext = Object.freeze({
        callId: randomUUID(), activationId: activation.context.activationId, scopeId: scope.id,
        operationId: frame.operationId!, attempt: frame.attempt!,
        partitionId: this.partitionId, planRev: this.plan.planRev, deadline: frame.deadline,
        signal: AbortSignal.any([signal, span.signal]),
        trackJob: (workRef: string, launch: (signal: AbortSignal) => Promise<unknown>) => {
          check(!span.signal.aborted && !this.#stop && !this.frozen && !this.#preparing && this.#life.serving,
            'FENCE_LOST')
          check(route.method.effect === 'write' && !this.#trial, 'DENIED')
          check(typeof workRef === 'string' && workRef.trim().length && workRef.length <= 1024, 'INVALID_ARGUMENT')
          current()
          const key = JSON.stringify([provider.plugin, scope.id, workRef])
          check(!this.#jobs.has(key), 'BUSY', 'job already active')
          // Claim before launching. Do not tie job cancellation to the short method's deadline.
          const job = Promise.withResolvers<unknown>()
          this.#jobs.add(key)
          const release = () => { this.#jobs.delete(key) }
          void job.promise.then(release, release)
          this.#jobActivity.track(job.promise)
          scope.activity.track(job.promise)
          activation.activity.track(job.promise)
          try {
            const work = launch(AbortSignal.any([scope.abort.signal,activation.context.signal]))
            check(work && typeof work.then === 'function', 'INVALID_RESULT')
            job.resolve(work)
          } catch (error) {
            job.reject(error)
            throw error
          }
        },
        invoke: async (alias: string, childMethod: string, data: unknown, key?: string, operation?: Operation) => {
          check(!span.signal.aborted && !this.#stop && !this.#frozen, 'STALE_HANDLE')
          current()
          const group = this.plan.nodes[provider.plugin].dependencies.find(dep => dep.alias === alias)
          check(group, 'DENIED')
          check(group.slot, 'UNAVAILABLE')
          return this.#dispatch(group.slot, childMethod, data, { ...operation, key }, {
            source: provider.plugin, chain: [...frame.chain, provider.plugin], deadline: frame.deadline,
            parent: context.signal, scope, handle: randomUUID()
          }, group)
        }
      })
      const access = current()
      if (access.effect === 'write' || access.effect === 'external') check(!this.#preparing, 'NOT_READY')
      let started = false
      const call = async () => {
        check(!started && !span.signal.aborted, 'STALE_HANDLE')
        if (access.effect === 'external' || access.effect === 'write') {
          check(!this.#stop && !this.frozen && !this.#preparing
            && this.#life.serving, 'FENCE_LOST')
        }
        started = true
        current()
        if (access.effect === 'external' || access.effect === 'write') markEffect()
        try { return await instance[method](args, context) }
        catch (error) {
          if (error instanceof AssemblyError) throw error
          throw new AssemblyError('SERVICE_FAILED', provider.key)
        }
      }
      const output = access.effect === 'external'
        ? await this.#life.options.external!(access, checked(route.method, 'input', args), context, call)
        : await call()
      current()
      return checked(route.method, 'output', output)
    } finally {
      span.abort(new AssemblyError('STALE_HANDLE'))
      await releaseHost?.()
      await release()
    }
  }
}
