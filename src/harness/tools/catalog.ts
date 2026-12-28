import { createHash } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ValidateFunction } from 'ajv'
import type { Store } from '../../kernel/store/index.ts'
import { rankTools } from './retrieval.ts'
import type {
  SearchOptions, Tool, ToolAction, ToolArgs, ToolContext, ToolDefinition,
  ToolExecutionContext, ToolManagerOptions, ToolSummary,
} from './types.ts'

type SearchInput = { query: string; service?: string }
type ExactInput = { name: string; service: string }
type DiscoveryInput = SearchInput | { ref: string }
type DiscoveryHook = (ctx: ToolExecutionContext, input: (SearchInput & { exact?: true }) | { ref: string }) => Promise<void>

const CHOICES = 'harness.tools.selected.v1'
const DEFINITIONS = 'harness.tools.definitions.v1'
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
export class ToolCatalog {
  protected readonly store: Store
  protected readonly options: ToolManagerOptions
  readonly #tools = new Map<string, Entry>()
  readonly #exactNameLookup: boolean
  #lookup?: string
  #discover?: DiscoveryHook

  constructor(store: Store, options: ToolManagerOptions = {}) {
    this.store = store
    this.options = options
    this.#exactNameLookup = options.exactNameLookup === true
  }

  /** A host may load matching adapters lazily. Ordinary catalogue reads remain synchronous. */
  setDiscoveryHook(hook: DiscoveryHook): void {
    this.#discover = hook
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
        if (this.#exactNameLookup && typeof args.name === 'string' && typeof args.service === 'string') {
          const input = { name: args.name, service: args.service }
          if (this.#discover && !this.#matches(input).length) {
            await this.#discover({ ...actual }, { query: input.name, service: input.service, exact: true })
          }
          actual.signal.throwIfAborted()
          try {
            return { output: this.find(actual, input) }
          } catch (error) {
            if (error instanceof ToolError) return { outcome: 'not_started', code: error.code }
            throw error
          }
        }
        const input: DiscoveryInput = typeof args.ref === 'string' ? { ref: args.ref } :
          { query: String(args.query), ...(typeof args.service === 'string' ? { service: args.service } : {}) }
        if (this.#discover) await this.#discover(actual, { ...input })
        actual.signal.throwIfAborted()
        return { output: this.find(actual, input) }
      },
    })
    return [...new Set([this.#lookup, ...refs])].map(ref => this.load(ctx, ref))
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
    const { limit = 8, offset = 0 } = options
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

  #loadExact(ctx: ToolContext, input: ExactInput): ToolDefinition {
    if (!this.#exactNameLookup || !validId(input.name) || !validId(input.service)) throw new ToolError('INVALID_ARGUMENTS')
    const ref = this.#uniqueRef(ctx, input)
    return this.store.transaction(() => {
      // Even a removed or revoked choice pins this task's identity. Changes need an explicit ref.
      for (const previous of this.store.get<string[]>(CHOICES, ctx.taskId) ?? []) {
        if (previous === ref) continue
        const prior = this.definition(previous)
        if (prior.service === input.service && prior.name === input.name) {
          throw new ToolError('OFFLINE_OR_IDENTITY_CHANGED')
        }
      }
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
