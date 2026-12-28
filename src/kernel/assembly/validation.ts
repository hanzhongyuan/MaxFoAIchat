import { createHash, randomUUID } from 'node:crypto'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ValidateFunction } from 'ajv'
import semver from 'semver'
import type { Contract, JsonSchema, Method } from './types.ts'

export class AssemblyError extends Error {
  readonly code: string
  readonly detail: string
  readonly category = 'assembly'
  readonly safeMessage: string
  readonly traceId = randomUUID()
  readonly stage: 'preflight' | 'invocation' | 'activation' | 'publication'
  readonly outcome: 'not_started' | 'unknown'
  readonly retryable: boolean
  constructor(code: string, detail = '', outcome: 'not_started' | 'unknown' = 'not_started') {
    super(detail ? code + ' ' + detail : code)
    this.name = 'AssemblyError'
    this.code = code
    this.detail = detail
    this.safeMessage = code
    this.outcome = outcome
    this.retryable = outcome === 'not_started' && ['NOT_READY', 'BUSY', 'UNAVAILABLE'].includes(code)
    this.stage = ['INVALID_MANIFEST','MISSING_REQUIRED','INCOMPATIBLE','AMBIGUOUS','DEPENDENCY_CYCLE',
      'CAPTIVE_DEPENDENCY','MANUAL_DEPENDENCY','REVERSE_PHASE','UNTRUSTED_PACKAGE','PACKAGE_CONFLICT'].includes(code)
      ? 'preflight' : ['MIGRATION_BLOCKED','RECOVERY_REQUIRED','REV_CONFLICT'].includes(code)
        ? 'publication' : ['START_FAILED','PROBE_FAILED','SANDBOX_UNAVAILABLE'].includes(code)
          ? 'activation' : 'invocation'
  }
}
export function check(condition: unknown, code: string, detail = ''): asserts condition {
  if (!condition) throw new AssemblyError(code, detail)
}
export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function fields(value: unknown, allowed: string): void {
  check(isObject(value), 'INVALID_MANIFEST')
  const accepted = new Set(allowed.split(' '))
  check(Object.keys(value).every(key => accepted.has(key)), 'INVALID_MANIFEST', 'unknown field')
}
export function identifier(value: unknown): asserts value is string {
  check(typeof value === 'string' && value.length <= 128 &&
    /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(value) && !/^(core|system)\./.test(value),
  'INVALID_MANIFEST', 'identifier')
}
export function localKey(value: unknown): asserts value is string {
  check(typeof value === 'string' && /^[\w-]{1,96}$/.test(value) &&
    !Object.hasOwn(Object.prototype, value) && value !== 'prototype', 'INVALID_MANIFEST', 'local key')
}
export function version(value: unknown): asserts value is string {
  check(typeof value === 'string' && !!semver.valid(value, {loose: false}) &&
    !/^v|^\s|\s$/.test(value), 'INVALID_MANIFEST', 'version')
}
export function positive(value: unknown, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max,
    'INVALID_MANIFEST', 'positive integer')
}
export function ordered<T>(entries: Record<string, T>): [string, T][] {
  return Object.entries(entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
}
export function freeze<T>(data: T): T {
  if (data && typeof data === 'object' && !Object.isFrozen(data)) {
    for (const part of Object.values(data)) freeze(part)
    Object.freeze(data)
  }
  return data
}

/** Canonical JSON also guards the A/B value boundary. Never coerce NaN, undefined or getters. */
export function canonical(value: unknown, code = 'INVALID_MANIFEST', depth = 64, bytes = 8 * 1024 * 1024): string {
  let budget = bytes
  function walk(node: unknown, remaining: number): string {
    check(remaining >= 0 && --budget >= 0, code, 'size or depth')
    if (node === null || typeof node === 'boolean' || typeof node === 'string' ||
      (typeof node === 'number' && Number.isFinite(node))) {
      if (typeof node === 'string') budget -= node.length
      check(budget >= 0, code, 'size')
      return JSON.stringify(node)
    }
    check(typeof node === 'object', code, 'JSON value required')
    const array = Array.isArray(node)
    const proto = Object.getPrototypeOf(node)
    check((array && proto === Array.prototype) || (!array && (proto === null || proto === Object.prototype)), code)
    const keys = Object.keys(node)
    check(Reflect.ownKeys(node).length === keys.length + Number(array), code, 'hidden fields')
    check(keys.length <= budget && (!array || node.length === keys.length), code)
    const pairs = (array ? keys : keys.sort()).map((key, i) => {
      const item = Object.getOwnPropertyDescriptor(node, key)
      check(item && 'value' in item && (!array || key === String(i)), code, 'plain JSON fields required')
      if (!array) budget -= key.length
      return (array ? '' : JSON.stringify(key) + ':') + walk(item.value, remaining - 1)
    })
    return (array ? '[' : '{') + pairs.join(',') + (array ? ']' : '}')
  }
  const result = walk(value, depth)
  check(Buffer.byteLength(result, 'utf8') <= bytes, code, 'size')
  return result
}
export function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}
export function asJson(value: unknown, code: string): unknown {
  return JSON.parse(canonical(value, code, 64, 1024 * 1024))
}

/** Schemas accepted by this trusted in-process adapter are deliberately a closed subset. */
function restricted(schema: unknown): void {
  if (Array.isArray(schema)) return schema.forEach(restricted)
  if (!isObject(schema)) return
  for (const [key, child] of Object.entries(schema)) {
    check(!['$ref', '$dynamicRef', '$recursiveRef', '$id', '$data', '$async', 'pattern', 'patternProperties',
      'format', 'contentSchema', 'contentMediaType'].includes(key), 'INVALID_MANIFEST', 'schema keyword')
    if (key === 'properties' || key === '$defs') {
      check(isObject(child), 'INVALID_MANIFEST')
      Object.values(child).forEach(restricted)
    } else if (!['const', 'enum', 'default', 'examples'].includes(key)) restricted(child)
  }
}
const validators = new WeakMap<Method, { input: ValidateFunction, output: ValidateFunction }>()

// Ajv caches schemas by identity. Keep that cache and its compiled meta-schemas local to one preflight.
export function createContractValidator(): (contract: Contract) => void {
  let ajv: Ajv2020 | undefined
  return contract => {
    ajv ??= new Ajv2020({ strict: true, validateFormats: false, addUsedSchema: false, ownProperties: true })
    validate(contract, ajv)
  }
}

function validate(contract: Contract, ajv: Ajv2020): void {
  fields(contract, 'id version kind methods')
  identifier(contract.id)
  version(contract.version)
  check(['single', 'multiple', 'pipeline'].includes(contract.kind) && isObject(contract.methods)
    && Object.keys(contract.methods).length > 0, 'INVALID_MANIFEST')
  canonical(contract, 'INVALID_MANIFEST', 32, 256 * 1024)
  for (const [name, method] of Object.entries(contract.methods)) {
    localKey(name)
    fields(method, 'input output effect permission timeoutMs idempotent cancel errors examples')
    if (method.timeoutMs !== undefined) positive(method.timeoutMs, 30_000)
    if (method.permission !== undefined) identifier(method.permission)
    if (method.idempotent !== undefined) check(typeof method.idempotent === 'boolean', 'INVALID_MANIFEST')
    if (method.cancel !== undefined) check(['cooperative', 'unsupported'].includes(method.cancel), 'INVALID_MANIFEST')
    if (method.effect !== undefined) check(['pure', 'read', 'write', 'external'].includes(method.effect), 'INVALID_MANIFEST')
    if (method.effect === 'external') check(!!method.permission, 'INVALID_MANIFEST', 'external permission')
    if (method.errors !== undefined) check(Array.isArray(method.errors) &&
      method.errors.every((v: unknown) => typeof v === 'string'), 'INVALID_MANIFEST')
    const compile = (schema: JsonSchema): ValidateFunction => {
      restricted(schema)
      check(isObject(schema) || typeof schema === 'boolean', 'INVALID_MANIFEST')
      try { return ajv.compile(schema) }
      catch { throw new AssemblyError('INVALID_MANIFEST', 'schema') }
    }
    const pair = { input: compile(method.input), output: compile(method.output) }
    validators.set(method, pair)
    if (method.examples) {
      check(Array.isArray(method.examples), 'INVALID_MANIFEST')
      for (const example of method.examples) {
        fields(example, 'input output')
        check(Object.hasOwn(example, 'input') && Object.hasOwn(example, 'output') &&
          pair.input(example.input) && pair.output(example.output), 'INVALID_MANIFEST', 'example')
      }
    }
  }
}

export function checked(method: Method, direction: 'input' | 'output', value: unknown): unknown {
  const code = direction === 'input' ? 'INVALID_ARGUMENT' : 'INVALID_RESULT'
  const copy = asJson(value, code)
  check(validators.get(method)?.[direction](copy), code)
  return copy
}
