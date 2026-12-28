import { createHash } from 'node:crypto'
import { rankHybrid } from '../rag/index.ts'

export interface Actor { agentId: string; scopeId: string }
export type Action = 'observe' | 'read' | 'assess' | 'source' | 'draft' | 'use' | 'copy' | 'share' | 'import' | 'prune'
export interface AccessRequest {
  actor: Actor
  action: Action
  kind: 'experience' | 'skill'
  owner: Actor
  id?: string
  revision?: number
  sourceRef?: string
  recipient?: Actor
}

export interface AccessOptions {
  /** Called synchronously on every access, with identity resolved by the host. */
  authorize?: (request: AccessRequest) => boolean
  /** Optional trusted local embedding encoder. Only visible descriptions reach it. */
  embed?: (text: string) => readonly number[]
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function required(...fields: string[]) {
  check(fields.every(s => typeof s === 'string' && s.trim().length > 0), 'Missing required field')
}

export function positive(value: number) {
  check(Number.isSafeInteger(value) && value > 0, 'Expected a positive integer')
  return value
}

export function ownerKey(actor: Actor): string {
  required(actor.scopeId, actor.agentId)
  return key(actor.scopeId, actor.agentId)
}

export function allowed(options: AccessOptions, request: AccessRequest) {
  const own = ownerKey(request.actor) === ownerKey(request.owner)
  if (options.authorize) return options.authorize(structuredClone(request)) === true
  return own && request.action !== 'import' && request.action !== 'share'
}

export const key = (...parts: (number | string)[]) => JSON.stringify(parts)

// Compare JSON values independently of property order, including nested dependencies.
export function digest(data: unknown) {
  const normalized = JSON.stringify(data, (_k, v: unknown) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('Invalid JSON number')
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
  check(normalized !== undefined, 'Expected a JSON value')
  return createHash('sha256').update(normalized).digest('hex')
}

export function ranked<T extends {id: string; text: string}>(
  items: T[], query: string, options: AccessOptions, limit = items.length,
): T[] {
  if (items.length === 0) return []
  positive(limit)
  const byId = new Map(items.map(item => [item.id, item]))
  const hits = rankHybrid(items, query, { limit, embed: options.embed })
  return hits.map(hit => byId.get(hit.id)!)
}
