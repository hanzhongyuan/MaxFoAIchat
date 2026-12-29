import { createHash } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ValidateFunction } from 'ajv'
import type { Store } from '../../kernel/store/index.ts'
import { harnessClass } from '../parts/index.ts'
import { rankTools } from './retrieval.ts'
import type {
  SearchOptions, Tool, ToolAction, ToolArgs, ToolContext, ToolDefinition,
  ToolExecutionContext, ToolLookupInput, ToolManagerOptions, ToolResponse, ToolSummary,
} from './types.ts'

type SearchInput = { query: string; service?: string }
type ExactInput = { name: string; service: string }
type DiscoveryInput = SearchInput | { ref: string }
type DiscoveryHook = (ctx: ToolExecutionContext, input: ToolLookupInput) => Promise<void>

function hookContext({ signal, ...scope }: ToolExecutionContext): ToolExecutionContext {
  return { ...structuredClone(scope), signal }
}

function notice(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

const CHOICES = 'harness.tools.selected.v1'
const DEFINITIONS = 'harness.tools.definitions.v1'
const PAGE_SIZE = 8
const schemas = new Ajv2020({ strict: true, ownProperties: true, addUsedSchema: false })
const validators = new WeakMap<Store, Map<string, ValidateFunction>>()

interface ArchivedDefinition {
  fingerprint: string
  definition: ToolDefinition
}

export class ToolError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = 'ToolError'
    this.code = code
  }
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1024
}

export function validContext(ctx: ToolContext): boolean {
  return validId(ctx.taskId) && validId(ctx.actorId) && validId(ctx.runId) &&
    typeof ctx.main === 'boolean' && (ctx.deadline === undefined || Number.isFinite(ctx.deadline))
}

export function isRecord(value: unknown): value is ToolArgs {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// Use the exact JSON representation persisted by the Store. In particular,
// nonfinite numbers, holes, getters and omitted functions cannot become null on replay.
function canonical(value: unknown, depth = 0): string {
  if (depth > 64) throw new ToolError('INVALID_JSON')
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new ToolError('INVALID_JSON')
    return '[' + value.map(item => canonical(item, depth + 1)).join(',') + ']'
  }
  if (!isRecord(value)) throw new ToolError('INVALID_JSON')
  const entries = Object.keys(value).sort().map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) throw new ToolError('INVALID_JSON')
    return JSON.stringify(key) + ':' + canonical(descriptor.value, depth + 1)
  })
  return '{' + entries.join(',') + '}'
}

export function jsonCopy<T>(value: T): T {
  return JSON.parse(canonical(value)) as T
}

export function digestOf(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

// Hosts may build a new manager per turn. Bound compiled schemas to this account
// and remove Ajv's object-identity cache entry rather than retaining every clone.
function validator(store: Store, schema: ToolArgs): ValidateFunction {
  let cache = validators.get(store)
  if (!cache) validators.set(store, cache = new Map())
  const key = digestOf(schema)
  const known = cache.get(key)
  if (known) return known
  try {
    const validate = schemas.compile(schema)
    if (cache.size >= 128) cache.delete(cache.keys().next().value!)
    cache.set(key, validate)
    return validate
  } finally {
    schemas.removeSchema(schema)
  }
}

export function toolRef(tool: Pick<Tool, 'service' | 'bindingRef' | 'name' | 'version'>): string {
  const identity = [tool.service, tool.bindingRef, tool.name, tool.version]
  if (!identity.every(validId)) throw new ToolError('INVALID_IDENTITY')
  return 'tool.' + digestOf(identity)
}

interface Entry {
  definition: ToolDefinition
  validate: ValidateFunction
  execute: Tool['execute']
  available?: () => boolean
  recoverable: boolean
}

function ready(entry: Entry): boolean {
  try {
    return !entry.available || entry.available() === true
  } catch {
    return false
  }
}

export const lookupDefinition = {
  name: 'find_tool',
  description: '查找有权使用的工具。选择 ref 时只加载定义，不执行操作。',
  inputSchema: {
    type: 'object',
    oneOf: [{
      properties: { query: { type: 'string' }, service: { type: 'string' } },
      required: ['query'], additionalProperties: false,
    }, {
      properties: { ref: { type: 'string' } },
      required: ['ref'], additionalProperties: false,
    }],
  },
}

// Keep the v1 definition and its archived fingerprint stable for existing callers and replays.
const identifier = { type: 'string', pattern: '\\S', maxLength: 1024 }
const exactLookupDefinition = {
  name: lookupDefinition.name,
  description: '用 query 搜索工具简介。用 ref 或准确的 name 和 service 加载唯一工具的定义。名称和服务区分大小写。加载不会执行操作。',
  inputSchema: {
    type: 'object',
    oneOf: [...lookupDefinition.inputSchema.oneOf, {
      properties: { name: identifier, service: identifier },
      required: ['name', 'service'], additionalProperties: false,
    }],
  },
}

/** Catalogue visibility, loading a schema and invoking a handler are distinct permissions. */
class BuiltinToolCatalog {
  protected readonly store: Store
  protected readonly options: ToolManagerOptions
  readonly #tools = new Map<string, Entry>()
  readonly #exactNameLookup: boolean
  readonly #checkLookup: ToolManagerOptions['checkLookup']
  #lookup?: string
  #discover?: DiscoveryHook

  constructor(store: Store, options: ToolManagerOptions = {}) {
    this.store = store
    this.options = options
    this.#exactNameLookup = options.exactNameLookup === true
    this.#checkLookup = options.checkLookup
  }

  /** A host may load matching adapters lazily. Ordinary catalogue reads remain synchronous. */
  setDiscoveryHook(hook: DiscoveryHook): void {
    this.#discover = hook
  }

  protected isLookup(ref: string): boolean {
    return ref === this.#lookup
  }

  register(tool: Tool): string {
    const ref = toolRef(tool)
    if (ref === this.#lookup) throw new ToolError('RESERVED_TOOL')
    const { service, bindingRef, name, version, description, effect } = tool
    if (typeof description !== 'string' || !['read', 'write', 'external'].includes(effect) ||
        !isRecord(tool.inputSchema) || typeof tool.execute !== 'function') {
      throw new ToolError('INVALID_TOOL')
    }
    const inputSchema = jsonCopy(tool.inputSchema)
    if (inputSchema.$async) throw new ToolError('INVALID_SCHEMA')
    const definition: ToolDefinition = {
      service, bindingRef, name, version, description, effect, inputSchema, ref, availability: 'ready',
    }
    const recoverable = tool.recoverable === true
    const fingerprint = digestOf([definition, recoverable])
    const validate = validator(this.store, inputSchema)
    this.store.transaction(() => {
      const old = this.store.get<ArchivedDefinition>(DEFINITIONS, ref)
      if (old && old.fingerprint !== fingerprint) throw new ToolError('DEFINITION_VERSION_REUSED')
      if (!old) this.store.set(DEFINITIONS, ref, { fingerprint, definition })
    })
    this.#tools.set(ref, {
      definition, validate, recoverable, available: tool.available?.bind(tool), execute: tool.execute.bind(tool),
    })
    return ref
  }

  unregister(ref: string): boolean {
    if (ref === this.#lookup) return false
    return this.#tools.delete(ref)
  }

  /** Historical metadata is enough for reconciliation, never for invoking a removed adapter. */
  protected definition(ref: string): ToolDefinition {
    const definition = this.#tools.get(ref)?.definition ??
      this.store.get<ArchivedDefinition>(DEFINITIONS, ref)?.definition
    if (!definition || definition.ref !== ref || toolRef(definition) !== ref) throw new ToolError('MISSING_DEFINITION')
    return definition
  }

  protected migratedArgs(ctx: ToolContext, from: string, to: string, args: ToolArgs): ToolArgs {
    const pair = this.options.readMigrations?.find(item => item.from === from && item.to === to)
    if (!pair || !this.store.get<string[]>(CHOICES, ctx.taskId)?.includes(from)) throw new ToolError('UNVERIFIED_UPGRADE')
    const original = this.definition(from)
    const next = this.entry(ctx, to)
    const target = next.definition
    if (original.effect !== 'read' || target.effect !== 'read' || original.service !== target.service ||
        original.bindingRef !== target.bindingRef || original.name !== target.name ||
        !this.authorize(ctx, original, 'load') || !this.authorize(ctx, original, 'execute', args) ||
        !validator(this.store, original.inputSchema)(args)) throw new ToolError('UNVERIFIED_UPGRADE')
    const values = Object.entries(args).map(([name, value]) =>
      [Object.hasOwn(pair.rename, name) ? pair.rename[name] : name, value] as const)
    const mapped = Object.fromEntries(values)
    if (Object.keys(mapped).length !== values.length || !next.validate(mapped) ||
        !this.authorize(ctx, target, 'execute', mapped)) throw new ToolError('UNVERIFIED_UPGRADE')
    return mapped
  }

  /** Only this discovery tool is resident. The host selects any additional schemas by stable ref. */
  definitions(ctx: ToolContext, refs: readonly string[] = []): ToolDefinition[] {
    this.#lookup ??= this.register({
      ...(this.#exactNameLookup ? exactLookupDefinition : lookupDefinition),
      service: 'local.tools', bindingRef: 'local.tools.lookup', version: this.#exactNameLookup ? '2.0.0' : '1.0.0',
      effect: 'read',
      execute: async (args, actual) => {
        const exact = this.#exactNameLookup && typeof args.name === 'string' && typeof args.service === 'string'
          ? { name: args.name, service: args.service } : undefined
        const input: ToolLookupInput = exact ? { query: exact.name, service: exact.service, exact: true } :
          typeof args.ref === 'string' ? { ref: args.ref } :
            { query: String(args.query), ...(typeof args.service === 'string' ? { service: args.service } : {}) }
        if (this.#discover && (!exact || !this.#matches(exact).length)) {
          await this.#discover(hookContext(actual), { ...input })
        }
        actual.signal.throwIfAborted()
        if (!this.#checkLookup && !exact && ('ref' in input || !this.options.onMissing)) {
          return { output: this.find(actual, input) }
        }
        try {
          const selector = exact ?? input
          if ('name' in selector || 'ref' in selector) {
            if (!this.#checkLookup) return { output: this.find(actual, selector) }
            return await this.#checkedLoad(actual, args, input, selector)
          }
          return await this.#lookupQuery(actual, args, selector)
        } catch (error) {
          if (error instanceof ToolError) return { outcome: 'not_started', code: error.code }
          throw error
        }
      },
    })
    return [...new Set([this.#lookup, ...refs])].map(ref => this.load(ctx, ref))
  }

  #assertLookup(ctx: ToolExecutionContext, args: ToolArgs): void {
    ctx.signal.throwIfAborted()
    const lookup = this.#lookup && this.#tools.get(this.#lookup)?.definition
    if (!lookup || !this.authorize(ctx, lookup, 'load') || !this.authorize(ctx, lookup, 'execute', args)) {
      throw new ToolError('AUTHORIZATION_CHANGED')
    }
    ctx.signal.throwIfAborted()
    if ((this.options.now?.() ?? Date.now()) >= ctx.deadline) throw new ToolError('DEADLINE')
  }

  // A preview must never persist a choice. Verify both permissions after the live binding check.
  #preview(ctx: ToolExecutionContext, ref: string): Entry | undefined {
    const row = this.#tools.get(ref)
    if (row && this.authorize(ctx, row.definition, 'discover') && this.authorize(ctx, row.definition, 'load') && ready(row) &&
        this.authorize(ctx, row.definition, 'discover') && this.authorize(ctx, row.definition, 'load') &&
        this.#tools.get(ref) === row) return row
  }

  async #review(ctx: ToolExecutionContext, args: ToolArgs, input: ToolLookupInput, rows: Entry[]) {
    this.#assertLookup(ctx, args)
    let decision
    try {
      decision = await this.#checkLookup!(hookContext(ctx), { ...input }, rows.map(row => structuredClone(row.definition)))
    } catch {
      throw new ToolError('LOOKUP_CHECK_FAILED')
    }
    this.#assertLookup(ctx, args)
    if (!Array.isArray(decision?.allowed) || !decision.allowed.every(validId)) throw new ToolError('INVALID_LOOKUP_CHECK')
    const allowed = new Set(decision.allowed)
    const live = rows.filter(row => this.#preview(ctx, row.definition.ref) === row)
    const matches = live.filter(row => allowed.has(row.definition.ref))
    if (!matches.length && live.length !== rows.length) throw new ToolError('AUTHORIZATION_CHANGED')
    this.#assertLookup(ctx, args)
    return { matches, notice: notice(decision.notice) }
  }

  async #checkedLoad(ctx: ToolExecutionContext, args: ToolArgs, input: ToolLookupInput,
    selector: ExactInput | { ref: string }): Promise<ToolResponse> {
    const ref = 'ref' in selector ? selector.ref : this.#uniqueRef(ctx, selector)
    if ('name' in selector) this.#assertPinned(ctx, selector, ref)
    const row = this.#preview(ctx, ref)
    if (!row) throw new ToolError('UNAVAILABLE')
    const checked = await this.#review(ctx, args, input, [row])
    if (!checked.matches.length) return { output: { matches: [], notice: checked.notice ?? '该工具不适用于本次请求。' } }
    return this.store.transaction(() => {
      this.#assertLookup(ctx, args)
      if (this.#tools.get(ref) !== row || ('name' in selector && this.#uniqueRef(ctx, selector) !== ref)) {
        throw new ToolError('OFFLINE_OR_IDENTITY_CHANGED')
      }
      const output = this.find(ctx, selector)
      if (Array.isArray(output) || output.ref !== ref || this.#preview(ctx, ref) !== row) {
        throw new ToolError('AUTHORIZATION_CHANGED')
      }
      this.#assertLookup(ctx, args)
      return { output }
    })
  }

  async #lookupQuery(ctx: ToolExecutionContext, args: ToolArgs, input: SearchInput): Promise<ToolResponse> {
    const seen = new Set<string>()
    const filter = async (summaries: ToolSummary[]) => {
      if (!this.#checkLookup) return { matches: summaries }
      const rows: Entry[] = []
      for (const { ref } of summaries) {
        const row = this.#preview(ctx, ref)
        if (row) { seen.add(ref); rows.push(row) }
      }
      if (!rows.length) return { matches: [] }
      const checked = await this.#review(ctx, args, input, rows)
      const refs = new Set(checked.matches.map(row => row.definition.ref))
      return { matches: summaries.filter(item => refs.has(item.ref)), notice: checked.notice }
    }
    const found = await filter(this.search(ctx, input.query, { service: input.service }))
    if (this.#checkLookup) this.#assertLookup(ctx, args)
    if (found.matches.length) return { output: found.matches }
    if (found.notice) return { output: found }
    if (!this.options.onMissing || input.service !== undefined || !input.query.trim()) return { output: [] }
    this.#assertLookup(ctx, args)
    const hint = await this.options.onMissing(hookContext(ctx), input.query)
    this.#assertLookup(ctx, args)
    // Omit rejected references before paging so they cannot hide a newly registered tool.
    const unseen = (query: string, service?: string) => this.search(ctx, query, { service, limit: PAGE_SIZE + seen.size })
      .filter(item => !seen.has(item.ref)).slice(0, PAGE_SIZE)
    const preferred = validId(hint?.service) ? unseen('', hint.service) : []
    const next = await filter(preferred.length ? preferred : unseen(input.query))
    this.#assertLookup(ctx, args)
    const message = next.notice ?? notice(hint?.notice)
    return { output: !next.matches.length && message ? { matches: [], notice: message } : next.matches }
  }

  protected authorize(ctx: ToolContext, definition: ToolDefinition, action: ToolAction, args?: ToolArgs): boolean {
    if (!validContext(ctx) || (!ctx.main && definition.effect !== 'read' &&
        (action === 'load' || action === 'execute' || action === 'discover'))) return false
    try {
      return this.options.authorize?.(ctx, structuredClone(definition), action, args && structuredClone(args)) === true
    } catch {
      return false
    }
  }

  protected entry(ctx: ToolContext, ref: string): Entry {
    const entry = this.#tools.get(ref)
    if (!entry || !this.authorize(ctx, entry.definition, 'load')) throw new ToolError('UNAVAILABLE')
    if (!ready(entry)) throw new ToolError('OFFLINE_OR_IDENTITY_CHANGED')
    return entry
  }

  search(ctx: ToolContext, query: string, options: SearchOptions = {}): ToolSummary[] {
    const { limit = PAGE_SIZE, offset = 0 } = options
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new ToolError('INVALID_PAGE')
    }
    const candidates = new Map<string, ToolSummary>()
    for (const [ref, entry] of this.#tools) {
      if (ref === this.#lookup) continue
      if (!this.authorize(ctx, entry.definition, 'discover')) continue
      const { inputSchema: _, ...summary } = entry.definition
      if (options.service !== undefined && summary.service !== options.service) continue
      if (options.name !== undefined && summary.name !== options.name) continue
      candidates.set(ref, { ...summary, availability: ready(entry) ? 'ready' : 'verify' })
    }
    const input = query.trim().toLowerCase()
    let ranked: readonly string[] | undefined
    if (input && candidates.size) {
      const descriptions = [...candidates.values()]
      try {
        ranked = this.options.rank?.(query, structuredClone(descriptions)) ??
          rankTools(descriptions, query, this.options.embed, item => item.ref)
      } catch {
        try {
          ranked = rankTools(descriptions, query, undefined, item => item.ref)
        } catch {
          // Keep exact-name and authorized-directory lookup available during retrieval failure.
        }
      }
    }
    const refs = ranked ?? [...candidates.values()].filter(item =>
      (item.name + ' ' + item.description + ' ' + item.service).toLowerCase().includes(input)
    ).map(item => item.ref)
    const results: ToolSummary[] = []
    for (const ref of new Set(refs)) {
      const candidate = candidates.get(ref)
      const entry = this.#tools.get(ref)
      if (candidate && entry && this.authorize(ctx, entry.definition, 'discover')) results.push(candidate)
    }
    return results.slice(offset, offset + limit)
  }

  #matches(input: ExactInput): ToolDefinition[] {
    const matches: ToolDefinition[] = []
    for (const { definition } of this.#tools.values()) {
      if (definition.ref !== this.#lookup && definition.service === input.service && definition.name === input.name) {
        matches.push(definition)
      }
    }
    return matches
  }

  #uniqueRef(ctx: ToolContext, input: ExactInput): string {
    // Count every visible binding and version before checking readiness or load permission.
    const matches = this.#matches(input).filter(tool => this.authorize(ctx, tool, 'discover'))
    if (!matches.length) throw new ToolError('UNAVAILABLE')
    if (matches.length !== 1) throw new ToolError('AMBIGUOUS_TOOL')
    return matches[0].ref
  }

  #assertPinned(ctx: ToolContext, input: ExactInput, ref: string): void {
    // Even a removed or revoked choice pins this task's identity. Changes need an explicit ref.
    for (const previous of this.store.get<string[]>(CHOICES, ctx.taskId) ?? []) {
      if (previous === ref) continue
      const prior = this.definition(previous)
      if (prior.service === input.service && prior.name === input.name) {
        throw new ToolError('OFFLINE_OR_IDENTITY_CHANGED')
      }
    }
  }

  #loadExact(ctx: ToolContext, input: ExactInput): ToolDefinition {
    if (!this.#exactNameLookup || !validId(input.name) || !validId(input.service)) throw new ToolError('INVALID_ARGUMENTS')
    const ref = this.#uniqueRef(ctx, input)
    return this.store.transaction(() => {
      this.#assertPinned(ctx, input, ref)
      const loaded = this.load(ctx, ref)
      if (this.#uniqueRef(ctx, input) !== ref) throw new ToolError('OFFLINE_OR_IDENTITY_CHANGED')
      return loaded
    })
  }

  find(ctx: ToolContext, input: DiscoveryInput | ExactInput): ToolSummary[] | ToolDefinition {
    if (this.#exactNameLookup) {
      const validate = this.#lookup ? this.#tools.get(this.#lookup)!.validate :
        validator(this.store, exactLookupDefinition.inputSchema)
      if (!validate(input)) throw new ToolError('INVALID_ARGUMENTS')
    }
    if ('name' in input) return this.#loadExact(ctx, input)
    if ('ref' in input) return this.load(ctx, input.ref)
    return this.search(ctx, input.query, { service: input.service })
  }

  load(ctx: ToolContext, ref: string): ToolDefinition {
    const entry = this.entry(ctx, ref)
    if (ref !== this.#lookup) this.store.transaction(() => {
      const refs = this.store.get<string[]>(CHOICES, ctx.taskId) ?? []
      if (!refs.includes(ref)) this.store.set(CHOICES, ctx.taskId, [...refs, ref])
    })
    return structuredClone(entry.definition)
  }

  selected(ctx: ToolContext): ToolDefinition[] {
    const selected: ToolDefinition[] = []
    for (const ref of this.store.get<string[]>(CHOICES, ctx.taskId) ?? []) {
      try {
        selected.push(structuredClone(this.entry(ctx, ref).definition))
      } catch (error) {
        if (!(error instanceof ToolError)) throw error
      }
    }
    return selected
  }
}

export type ToolCatalog = BuiltinToolCatalog
export const ToolCatalog = harnessClass('ToolCatalog', BuiltinToolCatalog, import.meta.url)
