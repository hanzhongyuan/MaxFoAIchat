import { createHash } from 'node:crypto'

export class WorkError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
    this.name = 'WorkError'
  }
}

export function requireWork(condition: unknown, code: string): asserts condition {
  if (!condition) throw new WorkError(code)
}

export function id(value: string): string {
  requireWork(typeof value === 'string' && value.trim() && value.length <= 1024, 'INVALID_ID')
  return value
}

export function positive(value: number): number {
  requireWork(Number.isSafeInteger(value) && value > 0, 'INVALID_LIMIT')
  return value
}

// A checkpoint must survive a JSON round trip. Refuse silently lossy inputs.
function canonical(value: unknown, depth: number): string {
  requireWork(depth < 96, 'INPUT_TOO_DEEP')
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value)
  requireWork(typeof value === 'object', 'INVALID_JSON')
  const array = Array.isArray(value)
  const proto = Object.getPrototypeOf(value)
  requireWork(array || proto === null || proto === Object.prototype, 'INVALID_JSON')
  const keys = Object.keys(value)
  requireWork(Reflect.ownKeys(value).length === keys.length + Number(array), 'INVALID_JSON')
  if (array) requireWork(value.length === keys.length && keys.every((k, i) => k === String(i)), 'INVALID_JSON')
  else keys.sort()
  const fields = keys.map(key => {
    const d = Object.getOwnPropertyDescriptor(value, key)
    requireWork(d && 'value' in d, 'INVALID_JSON')
    return (array ? '' : JSON.stringify(key) + ':') + canonical(d.value, depth + 1)
  })
  return array ? '[' + fields.join(',') + ']' : '{' + fields.join(',') + '}'
}

export function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value, 0)).digest('hex')
}

export function snapshot<T>(value: T): T {
  return JSON.parse(canonical(value, 0)) as T
}
