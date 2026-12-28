import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { digest, reject, secret, usernameOf, type PasswordHash } from './credentials.ts'

export interface EmailMessage {
  email: string
  code: string
  purpose: 'register' | 'login' | 'reset' | 'bind'
  challengeId: string
}

export interface AuthOptions {
  now?: () => number
  adminAccountIds?: readonly string[]
  sessionTtlMs?: number
  offlineWindowMs?: number
  email?: { secret: string; deliver: (mail: EmailMessage) => Promise<void> }
}

export type Input = Record<string, unknown>
export interface Session {
  accountId: string
  username: string
  deviceId: string
  identityVersion?: number
  trusted?: boolean
  publicKey?: string
  expiresAt?: number
  offlineUntil?: number
}

export interface PublicAccount {
  accountId: string
  username: string
  identityVersion: number
  identityPublicKey?: string
}
export interface Account extends PublicAccount {
  /** Verified address, disclosed only to the owner on a trusted device. */
  email?: string
  password: PasswordHash
  authVersion: number
  recoveryVersion: number
  recoveryHash?: string
  historyEnvelope?: string
  historyProofHash?: string
  rebuildPermit?: { hash: string; expiresAt: number }
}
export interface Device {
  deviceId: string
  secretHash: string
  loginVersion: number
  trusted: boolean
  challenge?: { hash: string; expiresAt: number; authVersion: number; publicKey?: string }
  handoff?: {
    fromDeviceId: string
    envelope: string
    expiresAt: number
    authVersion: number
    proofHash: string
  }
  createdAt: number
  lastLoginAt: number
  revokedAt?: number
}
interface SessionRow {
  accountId: string
  deviceId: string
  authVersion: number
  loginVersion: number
  expiresAt: number
}
export interface IdentityChange {
  accountId: string
  previousVersion: number
  identityVersion: number
  oldFingerprint?: string
  fingerprint: string
  at: number
}

export const accounts = 'cloud.auth.accounts'
export const names = 'cloud.auth.names'
export const sessions = 'cloud.auth.sessions'
export const resets = 'cloud.auth.resets'
export const devices = (id: string) => 'cloud.auth.devices.' + id
export const notices = (id: string) => 'cloud.auth.notices.' + id
export const changes = (id: string) => 'cloud.auth.identities.' + id
export const clock = (options: AuthOptions) => options.now?.() ?? Date.now()

export function notice(store: Store, accountId: string, at: number, event: string,
  info: { deviceId?: string; requestId?: string; administrator?: string; identityVersion?: number } = {}) {
  const id = randomUUID()
  store.set(notices(accountId), id, { id, at, event, ...info })
}

export function byName(store: Store, username: string): Account | undefined {
  const id = store.get<string>(names, username)
  return id ? store.get<Account>(accounts, id) : undefined
}

export function findAccount(store: Store, query: { accountId?: string; username?: string }): PublicAccount | undefined {
  const account = query.accountId
    ? store.get<Account>(accounts, query.accountId)
    : query.username ? byName(store, usernameOf(query.username)) : undefined
  if (!account || (query.username && usernameOf(query.username) !== account.username)) return
  const { accountId, username, identityVersion, identityPublicKey } = account
  return { accountId, username, identityVersion, ...(identityPublicKey ? { identityPublicKey } : {}) }
}

export function identityChanges(store: Store, accountId: string, afterVersion = 0): IdentityChange[] {
  return store.list<IdentityChange>(changes(accountId)).filter(row => row.identityVersion > afterVersion)
    .sort((a, b) => a.identityVersion - b.identityVersion)
}

export function isTrustedDevice(store: Store, accountId: string, deviceId: string): boolean {
  const device = store.get<Device>(devices(accountId), deviceId)
  return !!device?.trusted && device.revokedAt === undefined
}

export function requireTrust(device: Device) {
  if (!device.trusted || device.revokedAt !== undefined) reject('DEVICE_FORBIDDEN')
}

export function view(account: Account, device: Device, expiresAt: number, options: AuthOptions): Session {
  const now = clock(options)
  const offlineMs = options.offlineWindowMs ?? 24 * 60 * 60_000
  if (!Number.isSafeInteger(offlineMs) || offlineMs < 0) reject('INVALID_CONFIG')
  return {
    accountId: account.accountId, username: account.username, deviceId: device.deviceId,
    identityVersion: account.identityVersion, trusted: device.trusted, expiresAt,
    offlineUntil: device.trusted ? Math.min(now + offlineMs, expiresAt) : 0,
    ...(account.identityPublicKey ? { publicKey: account.identityPublicKey } : {}),
  }
}

/** Compare the saved login epoch on every call, including a websocket recheck. */
export function checkSession(store: Store, token: unknown, options: AuthOptions) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) reject('SESSION_INVALID')
  const id = digest('session', token)
  const row = store.get<SessionRow>(sessions, id)
  if (!row) reject('SESSION_INVALID')
  if (row.expiresAt <= clock(options)) reject('SESSION_EXPIRED')
  const account = store.get<Account>(accounts, row.accountId)
  if (!account || account.authVersion !== row.authVersion) reject('SESSION_INVALID')
  const device = store.get<Device>(devices(row.accountId), row.deviceId)
  if (!device || device.revokedAt !== undefined) reject('DEVICE_REVOKED')
  if (row.loginVersion !== device.loginVersion) reject('SESSION_INVALID')
  return { id, account, device, expiresAt: row.expiresAt }
}

export function authenticate(store: Store, token: string, options: AuthOptions = {}): Session {
  const { account, device, expiresAt } = checkSession(store, token, options)
  return view(account, device, expiresAt, options)
}

export function issueSession(store: Store, account: Account, device: Device, options: AuthOptions) {
  const token = secret()
  const ttl = options.sessionTtlMs ?? 30 * 24 * 60 * 60_000
  const expiresAt = clock(options) + ttl
  if (!Number.isSafeInteger(expiresAt) || ttl <= 0) reject('INVALID_CONFIG')
  const row: SessionRow = {
    accountId: account.accountId, deviceId: device.deviceId, authVersion: account.authVersion,
    loginVersion: device.loginVersion, expiresAt,
  }
  store.set(sessions, digest('session', token), row)
  return { ...view(account, device, expiresAt, options), token }
}
