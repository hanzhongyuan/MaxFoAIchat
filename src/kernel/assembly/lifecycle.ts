import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { ActivationContext, Bundle, ConfigReadback, Group, HostOptions, HostState, Loaders, Plan, Plugin, PluginState } from './types.ts'
import { affectedBy, witness } from './plan.ts'
import { active, Activity, Admission, bounded, Resources, wait } from './resources.ts'
import { AssemblyError, check, freeze, isObject, positive } from './validation.ts'

function compareReadback(plan: Plan, value: ConfigReadback | string) {
  const legacy = typeof value === 'string'
  const record = isObject(value) ? value : undefined
  const revision = record?.planRev
  const profileMatches = legacy ? null : record?.profileId === plan.profileId
  const digestMatches = (legacy ? value : record?.digest) === plan.digest
  if (digestMatches && (legacy || (profileMatches && revision === plan.planRev))) return

  // Never retain the adapter's record, raw digest, profile name, path or configuration.
  const planRev = typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : null
  return freeze({
    startup: { source: 'startup-manifest', planRev: plan.planRev },
    readback: { source: 'authoritative-store', planRev },
    profileMatches, digestMatches,
  } as const)
}

interface Stage {
  state: PluginState
  reason?: string
  disabled: boolean
  failures: number[]
  retryAfter: number
  running?: Activation
  starting?: Promise<Activation>
  closing?: Promise<void>
  controller?: AbortController
}
export interface Activation {
  context: ActivationContext
  plugin: Plugin
  activity: Activity
  gate: Admission
  release: () => Promise<void>
}

export class Lifecycle {
  readonly plan: Plan
  readonly options: Readonly<HostOptions>
  readonly partitionId: string
  readonly trial: boolean
  readonly order: string[]
  readonly now: () => number
  readonly stage = new Map<string, Stage>()
  readonly dirty = new Set<string>()
  #status: HostState
  #loaders: Loaders
  #catalog: ReadonlyMap<string, Bundle>
  #starts: Admission
  #waiters = 0
  #failure?: string
  #configMismatch: ReturnType<typeof compareReadback>
  #isolated = 0
  #cleanupDeadline?: number
  #releaseInstances: (activation: Activation) => Promise<void>

  constructor(plan: Plan, loaders: Loaders, options: HostOptions, trial: boolean, catalog: ReadonlyMap<string, Bundle>,
    releaseInstances: (activation: Activation) => Promise<void>) {
    this.plan = plan
    this.options = options
    this.trial = trial
    this.partitionId = options.partitionId ?? plan.profileId
    check(typeof this.partitionId === 'string' && this.partitionId.length > 0, 'INVALID_ARGUMENT')
    this.order = [...plan.batches.flat(), ...Object.keys(plan.blocked)]
    this.now = options.now ?? Date.now
    this.#releaseInstances = releaseInstances
    this.#loaders = { ...loaders }
    this.#catalog = catalog
    this.#status = this.order.length ? 'PLANNING' : 'BARE'
    for (const value of [options.maxWaiters, options.maxStarts, options.initMs, options.cleanupMs,
      options.drainMs, options.queueMs, options.maxIsolated]) if (value !== undefined) positive(value, 2_147_483_647)
    this.#starts = new Admission(options.maxStarts ?? 4)
    for (const id of this.order) {
      this.stage.set(id, {state: plan.blocked[id] ? 'BLOCKED' : 'RESOLVED',
        disabled: false, failures: [], retryAfter: 0, reason: plan.blocked[id]})
    }
  }

  get status(): HostState { return this.#status }
  get reason(): string | undefined { return this.#failure }
  get configMismatch() { return this.#configMismatch }
  get serving(): boolean { return this.#status === 'SERVING' || this.#status === 'DEGRADED' }

  /** Recompute the reachable fixed point: a dependent cycle cannot keep itself
   * healthy after the only independent alternative disappears. */
  healthy(exclude?: string): Set<string> {
    const result = new Set<string>()
    let size: number
    do {
      size = result.size
      for (const id of this.order) {
        const stage = this.stage.get(id)!
        if (id === exclude || result.has(id) || stage.state !== 'RUNNING' || stage.disabled) continue
        const node = this.plan.nodes[id]
        if (node.dependencies.every(group => !group.required || this.satisfied(group, result))) result.add(id)
      }
    } while (size < result.size)
    return result
  }
  satisfied(group: Group, healthy: Set<string>): boolean {
    return !!witness(group, key => healthy.has(this.plan.providers[key].plugin))
  }
  checkState(): void {
    if (!this.serving) return
    const healthy = this.healthy()
    let degraded = false
    for (const [id, stage] of this.stage) {
      const node = this.plan.nodes[id]
      if (healthy.has(id)) {
        if (node.dependencies.some(group => !group.required && !this.satisfied(group, healthy))) degraded = true
        continue
      }
      if (node.start === 'auto' || ['BLOCKED', 'FAULTED', 'QUARANTINED', 'DRAINING'].includes(stage.state)) {
        if (node.critical || node.phase === 1) {
          this.safe(stage.reason ?? 'NOT_READY')
          return
        }
        degraded = true
      }
    }
    this.#status = degraded || this.dirty.size ? 'DEGRADED' : 'SERVING'
  }
  safe(reason: string): void {
    this.#failure = reason
    this.#status = 'SAFE'
  }
  async boot(): Promise<void> {
    if (this.#status === 'BARE') return
    check(this.#status === 'PLANNING', 'NOT_READY')
    try {
      for (const phase of [1, 2]) {
        this.#status = phase === 1 ? 'FOUNDATION' : 'ACTIVATING'
        for (const batch of this.plan.batches) {
          const automatic = batch.filter(id => this.plan.nodes[id].phase === phase && this.plan.nodes[id].start === 'auto')
          await Promise.allSettled(automatic.map(id => this.activate(id)))
        }
        const healthy = this.healthy()
        for (const id of this.order) {
          const node = this.plan.nodes[id]
          if (node.phase === phase && node.start === 'auto' && (node.critical || phase === 1)) {
            check(healthy.has(id), this.stage.get(id)!.reason ?? 'NOT_READY', id)
          }
        }
        if (phase === 1 && this.options.restore && !this.trial) {
          this.#status = 'RESTORING'
          const record = await bounded(this.options.initMs ?? 15_000, () => this.options.restore!(this.plan))
          this.#configMismatch = compareReadback(this.plan, record)
          check(!this.#configMismatch, 'CONFIG_MISMATCH')
        }
      }
      this.#status = 'SERVING'
      this.checkState()
    } catch (error) {
      const reason = error instanceof AssemblyError ? error.code : 'STORE_UNAVAILABLE'
      // Restore adapters may attach arbitrary text even to an AssemblyError code.
      const known = ['CONFIG_MISMATCH', 'DEADLINE_EXCEEDED', 'RECOVERY_REQUIRED', 'STORE_UNAVAILABLE']
      this.safe(this.#status === 'RESTORING' && !known.includes(reason) ? 'STORE_UNAVAILABLE' : reason)
      for (const id of this.order.toReversed()) await this.shutdown(id)
    }
  }
  stopping(): void { this.#status = 'STOPPING' }
  beginCleanup(): void { this.#cleanupDeadline = performance.now() + (this.options.cleanupMs ?? 5_000) }
  stopped(): void { this.#status = 'STOPPED' }

  async acquire(id: string, signal: AbortSignal): Promise<Activation> {
    active(signal)
    const stage = this.stage.get(id)!
    check(!stage.disabled && !stage.closing, 'UNAVAILABLE', id)
    if (stage.state === 'RUNNING' && stage.running) {
      check(this.healthy().has(id), 'MISSING_REQUIRED', id)
      return stage.running
    }
    check(this.plan.nodes[id].start === 'lazy', 'NOT_READY', id)
    check(this.#waiters < (this.options.maxWaiters ?? 256), 'BUSY')
    this.#waiters++
    try { return await wait(this.activate(id), signal) }
    finally { this.#waiters-- }
  }
  async activate(id: string, explicit = false): Promise<Activation> {
    const stage = this.stage.get(id)
    check(stage, 'NO_TARGETS', id)
    check(!stage.closing && !stage.disabled && !this.plan.blocked[id] && !this.dirty.has(id), 'UNAVAILABLE', id)
    if (stage.state === 'RUNNING' && stage.running) return stage.running
    if (stage.starting) return stage.starting
    check(['RESOLVED', 'BLOCKED', 'STOPPED'].includes(stage.state), 'UNAVAILABLE', id)
    check(explicit || this.plan.nodes[id].start !== 'manual', 'NOT_READY', id)
    const ctrl = new AbortController()
    stage.state = 'STARTING'
    stage.controller = ctrl
    stage.starting = Promise.resolve().then(async () => {
      try {
        await this.#dependencies(id, ctrl.signal)
        const release = await this.#starts.enter(ctrl.signal, this.options.initMs ?? 15_000, this.order.length)
        try {
          const started = await this.#start(id, ctrl)
          stage.running = started
          stage.state = 'RUNNING'
          stage.reason = undefined
          return started
        } finally { await release() }
      } catch (error) {
        const code = error instanceof AssemblyError ? error.code : 'START_FAILED'
        if (!stage.disabled && stage.state === 'STARTING') {
          stage.reason = code
          if (code === 'MISSING_REQUIRED') stage.state = 'BLOCKED'
          else this.#failureState(stage, code)
        }
        throw new AssemblyError(code, id)
      } finally {
        stage.starting = undefined
        this.checkState()
      }
    })
    return stage.starting
  }

  async #dependencies(id: string, signal: AbortSignal): Promise<void> {
    const node = this.plan.nodes[id]
    const ordered = this.plan.witnesses[id] ?? []
    for (const group of node.dependencies) {
      if (!group.required || this.satisfied(group, this.healthy())) continue
      const candidates = group.candidates.map(key => this.plan.providers[key].plugin)
      for (const provider of new Set([...ordered.filter(key => candidates.includes(key)), ...candidates])) {
        if (this.order.indexOf(provider) >= this.order.indexOf(id)) continue
        if (this.plan.nodes[provider].start === 'manual') continue
        await wait(this.activate(provider).catch(() => undefined), signal)
        if (this.satisfied(group, this.healthy())) break
      }
      check(this.satisfied(group, this.healthy()), 'MISSING_REQUIRED', id)
    }
  }

  async #start(id: string, ctrl: AbortController): Promise<Activation> {
    active(ctrl.signal)
    const node = this.plan.nodes[id]
    check(this.options.trust?.(this.#catalog.get(id)!, node.manifest, node.mode) === true, 'UNTRUSTED_PACKAGE', id)
    const resources = new Resources()
    const context: ActivationContext = Object.freeze({
      profileId: this.plan.profileId, planDigest: this.plan.digest,
      partitionId: this.partitionId, planRev: this.plan.planRev, activationId: randomUUID(),
      plugin: id, signal: ctrl.signal, trial: this.trial, config: node.config ?? Object.freeze({}),
      defer: resources.defer, ready: (alias: string) => {
        if (ctrl.signal.aborted) return false
        const group = node.dependencies.find(dep => dep.alias === alias)
        return !!group && this.satisfied(group, this.healthy())
      }
    })
    let isolated = false
    const release = async () => {
      ctrl.abort(new AssemblyError('STALE_HANDLE'))
      await resources.dispose()
      if (isolated) { this.#isolated--; isolated = false }
    }
    try {
      const plugin = await bounded(this.options.initMs ?? 15_000, async deadline => {
        const signal = AbortSignal.any([ctrl.signal, deadline])
        let implementation: Plugin
        if (node.mode === 'B') {
          check(this.options.isolated, 'SANDBOX_UNAVAILABLE', id)
          check(this.#isolated < (this.options.maxIsolated ?? 4), 'BUSY')
          this.#isolated++
          isolated = true
          implementation = await this.options.isolated(node, context, this.plan)
        } else {
          const loader = this.#loaders[id]
          check(loader, 'NO_TARGETS', id)
          implementation = await loader(context)
        }
        if (implementation.dispose) resources.defer(() => implementation.dispose!())
        active(signal)
        const declared = (node.manifest.provides ?? []).map(item => item.name)
        check(implementation.services && Object.keys(implementation.services).length === declared.length &&
          declared.every(key => Object.hasOwn(implementation.services, key)
            && typeof implementation.services[key] === 'function'), 'INCOMPATIBLE', id)
        await implementation.initialize?.()
        active(signal)
        if (implementation.stop) resources.defer(() => implementation.stop!())
        await implementation.start?.()
        active(signal)
        if (implementation.ready) check(await implementation.ready() === true, 'PROBE_FAILED', id)
        active(signal)
        return implementation
      })
      active(ctrl.signal)
      check(node.dependencies.every(dep => !dep.required || this.satisfied(dep, this.healthy())), 'MISSING_REQUIRED', id)
      return { context, plugin, release, activity: new Activity(), gate: new Admission(16) }
    } catch (error) {
      await this.cleanup(id, release)
      throw error
    }
  }

  #failureState(stage: Stage, reason: string): void {
    const now = this.now()
    stage.failures = [...stage.failures.filter(time => now - time < 300_000), now]
    stage.state = stage.failures.length > 3 ? 'QUARANTINED' : 'FAULTED'
    stage.reason = reason
    stage.retryAfter = now + 30_000
  }

  async markFault(id: string, activationId: string): Promise<boolean> {
    const stage = this.stage.get(id)
    if (stage?.running?.context.activationId !== activationId || stage.disabled || stage.closing) return false
    const done = this.shutdown(id)
    this.checkState()
    await done
    if (!stage.disabled) this.#failureState(stage, 'HOST_FAILED')
    this.checkState()
    return true
  }

  async restart(id: string, reset = false): Promise<void> {
    check(this.serving, 'NOT_READY')
    const stage = this.stage.get(id)
    check(stage && !stage.disabled && !stage.closing, 'UNAVAILABLE', id)
    if (reset) {
      check(['FAULTED', 'QUARANTINED'].includes(stage.state), 'UNAVAILABLE', id)
      stage.failures = []
    } else check(stage.state === 'FAULTED' && stage.retryAfter <= this.now(), 'UNAVAILABLE', id)
    stage.state = 'RESOLVED'
    await this.activate(id, true)
    await this.unblock()
  }
  async unblock(): Promise<void> {
    for (const id of this.order) {
      const stage = this.stage.get(id)!
      if (!stage.disabled && stage.state === 'BLOCKED' && !this.plan.blocked[id] && this.plan.nodes[id].start === 'auto') {
        await this.activate(id).catch(() => undefined)
      }
    }
    this.checkState()
  }

  preview(id: string) {
    check(this.stage.has(id), 'NO_TARGETS', id)
    const before = this.healthy()
    const after = this.healthy(id)
    const impacted = affectedBy(this.plan, [id]).filter(key => key !== id)
    const blocked = impacted.filter(key => before.has(key) && !after.has(key))
    return { blocked, changed: impacted.filter(key => !blocked.includes(key)),
      active: this.stage.get(id)?.running?.activity.count ?? 0 }
  }

  async disable(id: string): Promise<void> {
    const stage = this.stage.get(id)
    check(stage, 'NO_TARGETS', id)
    stage.disabled = true
    await this.shutdown(id)
    this.checkState()
  }

  async enable(id: string): Promise<void> {
    check(this.serving, 'NOT_READY')
    const stage = this.stage.get(id)
    check(stage && !stage.closing && !this.dirty.has(id), 'UNAVAILABLE', id)
    if (stage.disabled) {
      stage.disabled = false
      stage.state = 'RESOLVED'
    }
    await this.activate(id, true)
    await this.unblock()
  }

  async pause(id: string): Promise<void> {
    const stage = this.stage.get(id)
    check(this.serving && stage?.state === 'RUNNING' && stage.running, 'NOT_READY', id)
    const run = stage.running
    check(run.plugin.pause && run.plugin.resume, 'UNSUPPORTED', id)
    stage.state = 'DRAINING'
    try {
      await bounded(this.options.drainMs ?? 20_000, () => run.activity.drain())
      await bounded(this.options.cleanupMs ?? 5_000, () => run.plugin.pause!())
      if (stage.running === run && !stage.disabled) stage.state = 'PAUSED'
    } catch (error) {
      await this.markFault(id, run.context.activationId)
      throw error
    } finally { this.checkState() }
  }

  async resume(id: string): Promise<void> {
    const stage = this.stage.get(id)
    check(this.serving && stage?.state === 'PAUSED' && stage.running, 'NOT_READY', id)
    const run = stage.running
    check(this.plan.nodes[id].dependencies.every(dep => !dep.required || this.satisfied(dep, this.healthy())),
      'MISSING_REQUIRED', id)
    stage.state = 'STARTING'
    try {
      await bounded(this.options.initMs ?? 15_000, async () => {
        await run.plugin.resume!()
        if (run.plugin.ready) check(await run.plugin.ready(), 'PROBE_FAILED', id)
      })
      check(stage.running === run && !stage.disabled, 'STALE_HANDLE')
      stage.state = 'RUNNING'
      await this.unblock()
    } catch (error) {
      await this.markFault(id, run.context.activationId)
      throw error
    }
  }

  async cleanup(id: string, fn: () => Promise<void>, limit = this.options.cleanupMs ?? 5_000): Promise<void> {
    const remaining = (ms: number) => this.#cleanupDeadline === undefined ? ms
      : Math.max(0, Math.min(ms, Math.ceil(this.#cleanupDeadline - performance.now())))
    try { await bounded(remaining(limit), fn) }
    catch {
      this.dirty.add(id)
      if (this.options.onUnclean) {
        try { await bounded(remaining(this.options.cleanupMs ?? 5_000), () => this.options.onUnclean!(id)) }
        catch { this.safe('RECOVERY_REQUIRED') }
      }
    }
  }

  shutdown(id: string): Promise<void> {
    const stage = this.stage.get(id)!
    if (stage.closing) return stage.closing
    stage.state = 'DRAINING'
    if (stage.starting) stage.controller?.abort(new AssemblyError('STALE_HANDLE'))
    stage.closing = Promise.resolve().then(async () => {
      if (stage.starting) {
        const done = stage.starting.then(() => undefined, () => undefined)
        if (this.#cleanupDeadline === undefined) await done
        else await this.cleanup(id, () => done)
      }
      const run = stage.running
      if (run) {
        if (this.#cleanupDeadline === undefined) {
          await this.cleanup(id, () => run.activity.drain(), this.options.drainMs ?? 20_000)
        } else if (run.activity.count) this.dirty.add(id)
        stage.controller?.abort(new AssemblyError('STALE_HANDLE'))
        await this.cleanup(id, () => this.#releaseInstances(run))
        await this.cleanup(id, run.release)
      }
      stage.running = undefined
      stage.state = 'STOPPED'
      stage.closing = undefined
    })
    return stage.closing
  }
}
