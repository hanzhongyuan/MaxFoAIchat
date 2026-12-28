import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'

export function reject(code: string): never {
  throw new Error('AUTH_' + code)
}

export function text(value: unknown, max = 256): string {
  if (typeof value !== 'string' || !value || value.length > max || /\p{Cs}/u.test(value)) {
    reject('INVALID_INPUT')
  }
  return value
}

export function usernameOf(value: unknown): string {
  const username = text(value, 256).normalize('NFC')
  if ([...username].length > 64 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]*$/u.test(username)) {
    reject('INVALID_USERNAME')
  }
  return username
}

export function passwordOf(value: unknown): string {
  const password = text(value, 2048)
  if ([...password].length < 8 || [...password].length > 1024 || !password.trim()) {
    reject('INVALID_PASSWORD')
  }
  return password
}

export function deviceIdOf(value: unknown): string {
  const id = text(value, 160)
  if (id.trim() !== id || /[\p{Cc}\p{Cf}]/u.test(id)) reject('INVALID_DEVICE')
  return id
}

export function secret(): string {
  return randomBytes(32).toString('base64url')
}

/** Used only for independently generated random secrets. Passwords require Argon2id. */
export function digest(purpose: string, value: string): string {
  return createHash('sha256').update(purpose).update('\0').update(value).digest('hex')
}

/** The independent proof is inside the client's encrypted recovery bundle. */
export function historyBackup(input: Record<string, unknown>) {
  const historyEnvelope = text(input.historyEnvelope, 256 * 1024)
  const proof = text(input.historyProof)
  if (!/^[a-zA-Z0-9_-]{43}$/.test(proof)) reject('INVALID_HISTORY_PROOF')
  return { historyEnvelope, historyProofHash: digest('history', proof) }
}

export function matches(purpose: string, value: unknown, expected?: string): boolean {
  if (!expected || typeof value !== 'string' || value.length < 1 || value.length > 512) return false
  return timingSafeEqual(Buffer.from(digest(purpose, value)), Buffer.from(expected))
}

const profile = { memory: 32768, passes: 3, parallelism: 2, tagLength: 32 } as const
export interface PasswordHash {
  algorithm: 'argon2id-v1'
  salt: string
  tag: string
}

// KDF calls run outside SQLite write transactions. Limit outstanding memory work
// per server worker, including attempts against nonexistent accounts.
let inFlight = 0
async function derive(password: string, salt: string): Promise<Buffer> {
  if (inFlight >= 8) reject('RATE_LIMITED')
  inFlight++
  try {
    return await new Promise<Buffer>((resolve, rejectPromise) => {
      argon2('argon2id', { ...profile, message: password, nonce: Buffer.from(salt, 'base64url') },
        (error, key) => error ? rejectPromise(error) : resolve(key))
    })
  } finally { inFlight-- }
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = randomBytes(16).toString('base64url')
  return { algorithm: 'argon2id-v1', salt, tag: (await derive(password, salt)).toString('base64url') }
}

export async function verifyPassword(password: string, saved?: PasswordHash): Promise<boolean> {
  const actual = await derive(password, saved?.salt ?? randomBytes(16).toString('base64url'))
  return saved?.algorithm === 'argon2id-v1' && timingSafeEqual(actual, Buffer.from(saved.tag, 'base64url'))
}

interface Attempts { until: number; count: number }
const limits = 'cloud.auth.attempts'
export function takeAttempt(store: Store, scope: string, key: string, now: number, maximum = 8): void {
  const id = digest(scope, key)
  store.transaction(() => {
    const current = store.get<Attempts>(limits, id)
    const window = current && current.until > now ? current : { until: now + 5 * 60_000, count: 0 }
    if (window.count >= maximum) reject('RATE_LIMITED')
    window.count++
    store.set(limits, id, window)
  })
}

export function clearAttempts(store: Store, scope: string, key: string) {
  store.delete(limits, digest(scope, key))
}
