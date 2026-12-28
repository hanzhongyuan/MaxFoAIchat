import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import type { Session } from '../auth/index.ts'
import type { ChatContact } from './types.ts'

export type Input = Record<string, unknown>

export interface Context {
  store: Store
  input: Input
  session: Session
  self: ChatContact
  now: number
  notify: Set<string>
}

export const id = randomUUID
export const key = (...parts: string[]) => JSON.stringify(parts)
export const pair = (a: string, b: string) => key(...[a, b].sort())

export function reject(code = 'CHAT_INVALID_INPUT'): never {
  throw new Error(code)
}

export function text(value: unknown, max = 128): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max ||
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) reject()
  return value
}

export function ids(value: unknown, max = 300): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > max) reject()
  return [...new Set(value.map(v => text(v)))]
}

export function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') reject()
  return value
}

export function number(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) reject()
  return value
}

// Keep membership indexes account-scoped. Listing one's conversations should
// never require scanning other users' rooms, ciphertexts or pending requests.
export function index(store: Store, name: string, accountIds: string[], itemId: string, remove = false) {
  for (const uid of new Set(accountIds)) {
    const bucket = key('chat.index', name, uid)
    if (remove) store.delete(bucket, itemId)
    else store.set(bucket, itemId, itemId)
  }
}

export function indexed(store: Store, name: string, accountId: string): string[] {
  return store.list<string>(key('chat.index', name, accountId))
}

/** Replay a completed creation without duplicating a relationship or a room.
 * Resolve the stored ID against the current authorization on every replay. */
export function once(ctx: Context, action: string, normalized: unknown, create: () => string) {
  const { store, input, self } = ctx
  if (input.requestId === undefined) return create()
  const request = key(self.accountId, action, text(input.requestId))
  const previous = store.get<{ payload: string, ref: string }>('chat.operations', request)
  const payload = JSON.stringify(normalized)
  if (previous) {
    if (previous.payload !== payload) reject('CHAT_REQUEST_CONFLICT')
    return previous.ref
  }
  const ref = create()
  store.set('chat.operations', request, { payload, ref })
  return ref
}
