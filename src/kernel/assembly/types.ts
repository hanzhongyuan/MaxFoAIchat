/** All references in an AssemblySpec are data, including the exact contract versions.
 * A host supplies executable loaders separately, after preflight. */
export type JsonSchema = boolean | Record<string, unknown>
export type Awaitable<T> = T | Promise<T>
export type Cleanup = () => Awaitable<void>
export type Mode = 'A' | 'B'
export type Lifetime = 'singleton' | 'scoped' | 'transient'
export type Combination = 'single' | 'multiple' | 'pipeline'
export type HostState = 'BARE' | 'PLANNING' | 'FOUNDATION' | 'RESTORING' | 'ACTIVATING'
  | 'SERVING' | 'DEGRADED' | 'SAFE' | 'STOPPING' | 'STOPPED'
export type PluginState = 'RESOLVED' | 'STARTING' | 'RUNNING' | 'BLOCKED' | 'PAUSED'
  | 'FAULTED' | 'QUARANTINED' | 'DRAINING' | 'STOPPED'

export interface Method {
  input: JsonSchema
  output: JsonSchema
  effect?: 'pure' | 'read' | 'write' | 'external'
  permission?: string
  timeoutMs?: number
  idempotent?: boolean
  cancel?: 'cooperative' | 'unsupported'
  errors?: readonly string[]
  examples?: readonly { input: unknown, output: unknown }[]
}
export interface Contract {
  id: string
  version: string
  kind: Combination
  methods: Readonly<Record<string, Method>>
}
export interface Provision {
  name: string
  /** Exact id@x.y.z, independent of the version of the provider. */
  contract: string
  lifetime?: Lifetime
  exportToChildren?: boolean
  optional?: boolean
  securityCritical?: boolean
  maxConcurrent?: number
}
export interface Requirement {
  alias: string
  contract: string
  range: string
  required: boolean
  minCount?: number
  requiredKeys?: readonly string[]
  /** Resolving a factory per invocation is different from retaining a constructor argument. */
  access?: 'capture' | 'call'
}
export interface Manifest {
  id: string
  version: string
  modes: readonly Mode[]
  engines?: string
  platforms?: readonly string[]
  permissions?: readonly string[]
  provides?: readonly Provision[]
  requires?: readonly Requirement[]
}
export interface Bundle {
  bundle: string
  version: string
  digest: string
  publisher: string
  engines?: string
  plugins: readonly Manifest[]
}
export interface Selection {
  enabled: boolean
  mode: Mode
  start: 'auto' | 'lazy' | 'manual'
  phase: 1 | 2
  critical?: boolean
  config?: Readonly<Record<string, unknown>>
}
export interface ScopeTemplate {
  /** Only single slots may select an explicitly exported local provider. */
  readonly bindings?: Readonly<Record<string, string>>
  /** Denied slots and provider keys remain denied in every descendant. */
  readonly deny?: readonly string[]
}
export interface AssemblySpec {
  profileId: string
  planRev: number
  contracts: readonly Contract[]
  bundles: readonly Bundle[]
  plugins: Readonly<Record<string, Selection>>
  /** Slot -> actual provider key (or list). List order is significant for pipelines. */
  bindings?: Readonly<Record<string, string | readonly string[]>>
  aliases?: Readonly<Record<string, string>>
  scopes?: Readonly<Record<string, ScopeTemplate>>
}
export interface Provide extends Provision {
  key: string
  plugin: string
  slot: string
  lifetime: Lifetime
}
export interface Group extends Requirement {
  slot: string
  candidates: readonly string[]
  /** Local alternatives are valid only at call time, never as root startup witnesses. */
  scopedCandidates?: readonly string[]
  requiredKeys: readonly string[]
  minCount: number
}
export interface NodePlan extends Selection {
  manifest: Manifest
  bundle: string
  digest: string
  dependencies: readonly Group[]
}
export interface Plan {
  profileId: string
  planRev: number
  digest: string
  contracts: Readonly<Record<string, Contract>>
  nodes: Readonly<Record<string, NodePlan>>
  providers: Readonly<Record<string, Provide>>
  bindings: Readonly<Record<string, readonly string[]>>
  scopes: NonNullable<AssemblySpec['scopes']>
  batches: readonly (readonly string[])[]
  /** For every consumer, the actual startup providers proving that its thresholds are met. */
  witnesses: Readonly<Record<string, readonly string[]>>
  blocked: Readonly<Record<string, string>>
  notes: readonly string[]
}
export interface PlanOptions {
  /** Previously published keys stay pinned unless explicitly rebound. */
  locked?: Plan['bindings']
  kernelVersion?: string
  platform?: string
  /** The verified catalog is a separate source of trust from the manifest. */
  trust?: (bundle: Bundle, plugin: Manifest, mode: Mode) => boolean
  allowIsolated?: boolean
  maxIsolated?: number
}

export interface ActivationContext {
  readonly profileId: string
  readonly planDigest: string
  readonly partitionId: string
  readonly planRev: number
  readonly activationId: string
  readonly plugin: string
  readonly signal: AbortSignal
  readonly config: Readonly<Record<string, unknown>>
  readonly trial: boolean
  ready(alias: string): boolean
  defer(release: Cleanup): void
}
export interface InstanceContext extends ActivationContext {
  readonly scopeId: string
}
export interface CallContext {
  readonly callId: string
  readonly operationId: string
  readonly attempt: number
  readonly activationId: string
  readonly scopeId: string
  readonly partitionId: string
  readonly planRev: number
  readonly deadline: number
  readonly signal: AbortSignal
  /** Track a long job before launching it. Its lifetime outlives this short admission call.
   * The returned promise must remain pending until completion or a recorded safe point. */
  trackJob(workRef: string, launch: (signal: AbortSignal) => Promise<unknown>): void
  invoke(alias: string, method: string, input: unknown, key?: string, operation?: Operation): Promise<unknown>
}
export type Handler = (input: unknown, context: CallContext) => Awaitable<unknown>
export type Service = Readonly<Record<string, Handler>>
export type ServiceFactory = (context: InstanceContext) => Awaitable<Service>
export interface Plugin {
  services: Readonly<Record<string, ServiceFactory>>
  initialize?(): Awaitable<void>
  start?(): Awaitable<void>
  ready?(): Awaitable<boolean>
  pause?(): Awaitable<void>
  resume?(): Awaitable<void>
  stop?(): Awaitable<void>
  dispose?(): Awaitable<void>
}
export type Loader = (context: ActivationContext) => Awaitable<Plugin>
export type Loaders = Readonly<Record<string, Loader>>
export interface Access {
  partitionId: string
  scopeId: string
  planRev: number
  source: string
  provider: string
  method: string
  permission?: string
  effect: NonNullable<Method['effect']>
  operationId?: string
  attempt?: number
}
/** A verified active pointer or a plan rebuilt from the authoritative configuration. */
export type ConfigReadback = Readonly<Pick<Plan, 'profileId' | 'planRev' | 'digest'>>
export interface HostOptions extends Omit<PlanOptions, 'allowIsolated'> {
  partitionId?: string
  /** Trusted transport adapter, never the in-process loader map. */
  isolated?: (node: NodePlan, context: ActivationContext, plan: Plan) => Awaitable<Plugin>
  authorize?: (access: Readonly<Access>) => boolean
  /** Reliable effects must pass through the host's operation journal. */
  external?: (access: Access, input: unknown, context: CallContext, run: () => Promise<unknown>) => Promise<unknown>
  /** Read the active record from storage. Legacy digest-only adapters cannot report a revision. */
  restore?: (plan: Plan) => Awaitable<ConfigReadback | string>
  onUnclean?: (scopeOrPlugin: string) => Awaitable<void>
  now?: () => number
  initMs?: number
  drainMs?: number
  cleanupMs?: number
  queueMs?: number
  maxWaiters?: number
  maxStarts?: number
}
export interface Operation {
  /** The coordinator owns this identity across retries. Required for every external effect. */
  operationId: string
  attempt?: number
}
export interface CallOptions extends Partial<Operation> {
  key?: string
  scope?: string
  timeoutMs?: number
  signal?: AbortSignal
}
export interface BuiltinMethod extends Method {
  handle: Handler
}
export interface Builtin {
  id: string
  version?: string
  methods: Readonly<Record<string, BuiltinMethod>>
  start?: Selection['start']
  requires?: readonly Requirement[]
  permissions?: readonly string[]
  lifetime?: Lifetime
  initialize?: (context: ActivationContext) => Awaitable<void>
  ready?: () => Awaitable<boolean>
  dispose?: Cleanup
}
