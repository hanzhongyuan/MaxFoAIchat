import { createHash } from 'node:crypto'

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function required(value: string, label: string): string {
  check(typeof value === 'string' && value.trim().length > 0, 'Missing ' + label)
  return value
}

export function namespace(accountId: string, kind: string, ...parts: string[]) {
  return 'harness.roles.' + JSON.stringify([required(accountId, 'account'), kind, ...parts])
}

/** Stable across JSON serialization and object key order. Only used for local equality checks. */
export function digest(value: unknown) {
  const text = JSON.stringify(value, (_key, part) => {
    if (part && typeof part === 'object' && !Array.isArray(part)) {
      return Object.fromEntries(Object.keys(part).sort().map(key => [key, part[key]]))
    }
    return part
  })
  return createHash('sha256').update(text).digest('hex')
}

export function unique(items: string[], label: string) {
  check(Array.isArray(items), 'Invalid ' + label)
  return [...new Set(items.map(item => required(item, label)))]
}
