import { createHash } from 'node:crypto'

/** Store values and identities must describe the same JSON, including key order independence. */
export function fingerprint(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('Non-finite value')
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]))
    }
    return v
  })
  return createHash('sha256').update(canonical).digest('hex')
}

export function required(value: string, field = 'id'): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Invalid ' + field)
  return value
}
