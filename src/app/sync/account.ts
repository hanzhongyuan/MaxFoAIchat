import { createHash, randomBytes } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { controlPayload } from '../../cloud/control/signature.ts'
import {
  backupIdentity, decryptTransfer, devicePair, encryptTransfer, identityPublic, newIdentity, open, restoreIdentity, scopedKey, seal,
  signControlPayload,
  type SecretIdentity, type ContactKey,
} from './envelope.ts'
import type { LoginResult, SyncOptions, SyncSession } from './types.ts'

type User = Omit<SyncSession, 'locked' | 'token'> & { publicKey?: string }
type Receipt = User & { token: string; deviceSecret?: string; recoveryCode?: string }
interface IdentityVault {
  identity: SecretIdentity
  recoveryKey: string
}
interface Active {
  session: SyncSession
  publicKey?: string
  secret?: SecretIdentity
  transfer?: { secret: string; publicKey: string; challenge: string }
  store: Store
}
export type Ready = Active & { publicKey: string; secret: SecretIdentity }
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex')
export function codeOf(error: unknown) {
  return error instanceof Error ? error.message : ''
}
const revoked = new Set(['AUTH_SESSION_INVALID', 'AUTH_SESSION_EXPIRED', 'AUTH_DEVICE_REVOKED', 'CLOUD_UNAUTHORIZED'])

/** A window can hold a single authenticated account. Every continuation must
 * still reference the exact session it started with, even on the same device. */
export class AccountClient {
  readonly #options: SyncOptions
  readonly #master: Buffer
  readonly #deviceId: string
  #active?: Active
  #epoch = 0
  constructor(options: SyncOptions) {
    this.#options = options
    this.#deviceId = options.deviceId
    const k = options.masterKey
    this.#master = typeof k === 'string' ? Buffer.from(k, 'base64') : Buffer.from(k)
    if (this.#master.length !== 32 || !this.#deviceId) throw new Error('SYNC_DEVICE_VAULT_REQUIRED')
  }
  protected now() { return this.#options.now?.() ?? Date.now() }
  get session(): SyncSession {
    return { ...this.active().session }
  }
  get store(): Store { return this.ready().store }
  protected active(): Active {
    const a = this.#active
    if (!a) throw new Error('SYNC_SIGN_IN_REQUIRED')
    if (a.session.expiresAt <= this.now()) {
      this.expire()
      throw new Error('AUTH_SESSION_EXPIRED')
    }
    return a
  }
  protected ready(): Ready {
    const a = this.active()
    if (a.session.locked || !a.session.trusted || !a.secret || !a.publicKey) throw new Error('SYNC_HISTORY_LOCKED')
    return a as Ready
  }
  protected check(a: Active) {
    if (a !== this.#active) throw new Error('SYNC_SESSION_CHANGED')
    this.active()
  }
  protected getLocal<T>(a: Active, bucket: string, id: string): T | undefined {
    this.check(a)
    const bytes = a.store.get<string>(bucket, id)
    if (bytes === undefined) return
    return open<T>(this.#master, this.#scope(a, bucket, id), bytes)
  }
  protected setLocal(a: Active, bucket: string, id: string, value: unknown) {
    this.check(a)
    a.store.set(bucket, id, seal(this.#master, this.#scope(a, bucket, id), value))
  }
  #scope(a: Active, bucket: string, id: string) {
    return ['maxfo.local.1', this.#deviceId, a.session.accountId, a.session.identityVersion, bucket, id]
  }
  protected keys(a: Active, bucket: string) {
    this.check(a)
    return a.store.entries<unknown>(bucket).map(([id]) => id)
  }
  protected listLocal<T>(a: Active, bucket: string): T[] {
    this.check(a)
    return a.store.entries<string>(bucket).map(([id, bytes]) =>
      open<T>(this.#master, this.#scope(a, bucket, id), bytes))
  }
  #userBucket(a: Ready, bucket: string) {
    return JSON.stringify(['app.secrets', a.session.deviceId, a.session.identityVersion, bucket])
  }
  /** Host-only application storage. Values are AEAD-protected independently.
   * Bucket and id are visible to SQLite, so callers must use opaque ids. */
  setSecret(bucket: string, id: string, value: unknown) {
    const a = this.ready()
    this.setLocal(a, this.#userBucket(a, bucket), id, value)
  }
  getSecret<T>(bucket: string, id: string) {
    const a = this.ready()
    return this.getLocal<T>(a, this.#userBucket(a, bucket), id)
  }
  deleteSecret(bucket: string, id: string) {
    const a = this.ready()
    return a.store.delete(this.#userBucket(a, bucket), id)
  }
  secretKeys(bucket: string) {
    const a = this.ready()
    return this.keys(a, this.#userBucket(a, bucket))
  }
  /** Bind shared records to their immutable domain, version and position.
   * The host must independently verify current leases or deletion watermarks. */
  sealShared(scope: string, value: unknown): string {
    const a = this.ready()
    const { context, key } = scopedKey(a.secret, a.session.accountId, a.session.identityVersion, scope)
    try { return seal(key, context, value) } finally { key.fill(0) }
  }
  openShared<T>(scope: string, envelope: string): T {
    const a = this.ready()
    const { context, key } = scopedKey(a.secret, a.session.accountId, a.session.identityVersion, scope)
    try { return open<T>(key, context, envelope) } finally { key.fill(0) }
  }
  // The device proof is required *before* an account store can be opened.
  // Keep the username index out of ordinary account data and chat sync.
  #deviceProof(username: string, value?: string) {
    const device = this.#options.openStore('!sync.device.' + this.#deviceId)
    try {
      const context = ['maxfo.device.1', this.#deviceId, username]
      const key = fingerprint(JSON.stringify(context))
      if (value) {
        device.set('sync.device', key, seal(this.#master, context, value))
        return value
      }
      const saved = device.get<string>('sync.device', key)
      return saved && open<string>(this.#master, context, saved)
    } finally { device.close() }
  }

  register(username: string, password: string, emailTicket?:string) { return this.#enter(true, username, password, emailTicket) }
  login(username: string, password: string) { return this.#enter(false, username, password) }
  loginByEmail(username:string, emailTicket:string) { return this.#enter(false,username,undefined,emailTicket) }
  #accountStore(receipt: Receipt) {
    // A rebuilt identity may not access the prior identity's application
    // projections, even if the display name and stable account id are unchanged.
    return this.#options.openStore(receipt.identityVersion === 1 ? receipt.accountId :
      JSON.stringify(['!sync.identity', receipt.accountId, receipt.identityVersion]))
  }
  async #enter(register: boolean, name: string, password: string|undefined, emailTicket?:string): Promise<LoginResult> {
    if (this.#active) throw new Error('SYNC_SIGN_OUT_FIRST')
    const epoch = ++this.#epoch
    const username = name.normalize('NFC')
    const initial = register ? newIdentity() : undefined
    const backup = initial && backupIdentity(username, initial)
    const deviceId = this.#deviceId
    const saved = register ? undefined : this.#deviceProof(username)
    const handoff = register ? undefined : devicePair()
    const r = await this.#options.call(register ? 'auth.register' : 'auth.login', {
      username, ...(password!==undefined&&{password}), deviceId, ...(emailTicket&&{emailTicket}),
      ...backup?.upload, ...(saved && { deviceSecret: saved }),
      ...(handoff && { challengePublicKey: handoff.publicKey }),
    }) as Receipt
    if (r.username !== username || r.deviceId !== deviceId || !r.accountId || !r.token ||
        !Number.isSafeInteger(r.identityVersion) || !Number.isSafeInteger(r.expiresAt)) {
      throw new Error('SYNC_ACCOUNT_MISMATCH')
    }
    if (r.deviceSecret) this.#deviceProof(username, r.deviceSecret)
    if (epoch !== this.#epoch) {
      void this.#options.call('auth.logout', {}, r.token).catch(() => {})
      throw new Error('SYNC_SESSION_CHANGED')
    }
    const a: Active = {
      publicKey: r.publicKey,
      store: this.#accountStore(r),
      session: { username, accountId: r.accountId, deviceId, token: r.token,
        trusted: r.trusted, locked: true, identityVersion: r.identityVersion,
        expiresAt: r.expiresAt, offlineUntil: r.offlineUntil, challenge: r.challenge },
    }
    this.#active = a
    try {
      if (r.challenge && handoff) {
        // The displayed code binds the one-time recipient key independently
        // of the public-key value reported to the approving device.
        a.transfer = { ...handoff, challenge: r.challenge }
        a.session.challenge = r.challenge + '.' + fingerprint(handoff.publicKey)
      }
      if (initial && backup) this.#install(a, initial, backup.recoveryKey)
      else if (a.session.trusted) {
        const existing = this.getLocal<IdentityVault>(a, 'sync.identity', String(r.identityVersion))
        if (existing && identityPublic(existing.identity) === r.publicKey) {
          a.secret = existing.identity
          a.session.locked = false
        }
      }
      return { ...a.session, ...(backup && { recoveryKey: backup.recoveryKey }),
        ...(r.recoveryCode && { recoveryCode: r.recoveryCode }) }
    } catch (error) {
      this.#clear()
      void this.#options.call('auth.logout', {}, r.token).catch(() => {})
      throw error
    }
  }
  #install(a: Active, identity: SecretIdentity, recoveryKey: string) {
    if (identityPublic(identity) !== a.publicKey || !a.session.trusted) throw new Error('SYNC_IDENTITY_MISMATCH')
    this.setLocal(a, 'sync.identity', String(a.session.identityVersion), { identity, recoveryKey })
    a.secret = identity
    a.session.locked = false
    delete a.session.challenge
    delete a.transfer
  }
  async trustDevice(deviceId: string, verification: string) {
    const a = this.ready()
    const [challenge, pin, extra] = verification.trim().split('.')
    if (!challenge || !pin || extra !== undefined || deviceId === a.session.deviceId) {
      throw new Error('AUTH_DEVICE_FORBIDDEN')
    }
    const result = await this.remote<{ devices: { deviceId: string; challengePublicKey?: string }[] }>(a, 'auth.devices', {})
    const key = result.devices.find(d => d.deviceId === deviceId)?.challengePublicKey
    if (!key || fingerprint(key) !== pin) throw new Error('AUTH_DEVICE_FORBIDDEN')
    const recovery = await this.exportHistory()
    this.check(a)
    const target = { accountId: a.session.accountId, identityVersion: a.session.identityVersion,
      deviceId, challenge, publicKey: key }
    await this.remote(a, 'auth.trustDevice', { deviceId, challenge, challengePublicKey: key,
      challengeHistoryEnvelope: encryptTransfer(a.secret, target, recovery) })
  }
  /** No history key is ever sent to the cloud in clear. A new login starts
   * a different ephemeral challenge, even on the same local installation. */
  async tryDeviceUnlock(): Promise<boolean> {
    const a = this.active()
    const pair = a.transfer
    if (!a.session.locked || !pair || !a.publicKey) return false
    const r = await this.remote<{ challengeHistoryEnvelope?: string }>(a, 'auth.history', {})
    if (!r.challengeHistoryEnvelope) return false
    const key = decryptTransfer(pair.secret, a.publicKey, { accountId: a.session.accountId,
      identityVersion: a.session.identityVersion, deviceId: a.session.deviceId, challenge: pair.challenge,
      publicKey: pair.publicKey }, r.challengeHistoryEnvelope)
    this.check(a)
    await this.unlockHistory(key)
    return true
  }
  async #history(a: Active) {
    const h = await this.remote<{ historyEnvelope?: string; publicKey?: string; identityVersion: number }>(a, 'auth.history', {})
    if (!h.historyEnvelope || !h.publicKey || h.publicKey !== a.publicKey ||
      h.identityVersion !== a.session.identityVersion) throw new Error('SYNC_HISTORY_UNAVAILABLE')
    return h.historyEnvelope
  }
  async unlockHistory(recoveryKey: string): Promise<SyncSession> {
    const a = this.active()
    const envelope = await this.#history(a)
    this.check(a)
    const secret = restoreIdentity(a.session.username, a.publicKey!, envelope, recoveryKey)
    await this.remote(a, 'auth.unlockHistory', { historyProof: secret.proof })
    await this.verifyAccount(a)
    this.#install(a, secret, recoveryKey.trim())
    return { ...a.session }
  }
  async exportHistory() {
    const a = this.ready()
    const item = this.getLocal<IdentityVault>(a, 'sync.identity', String(a.session.identityVersion))!
    const envelope = await this.#history(a)
    this.check(a)
    restoreIdentity(a.session.username, a.publicKey, envelope, item.recoveryKey)
    return item.recoveryKey
  }
  async rotateHistoryKey() {
    const a = this.ready()
    const identity = { ...a.secret, proof: randomBytes(32).toString('base64url') }
    const next = backupIdentity(a.session.username, identity)
    await this.remote(a, 'auth.backupHistory', next.upload)
    this.#install(a, identity, next.recoveryKey)
    return next.recoveryKey
  }
  /** Explicitly restart the identity. Never run as a login/unlock fallback.
   * The caller must discard all services bound to the previous Store. */
  async rebuildIdentity(password: string, options: { confirmed: true; identityResetProof?: string }): Promise<LoginResult> {
    const old = this.active()
    if (options.confirmed !== true) throw new Error('SYNC_CONFIRM_REQUIRED')
    const identity = newIdentity()
    const { recoveryKey, upload } = backupIdentity(old.session.username, identity)
    const r = await this.remote<Receipt>(old, 'auth.rebuildIdentity', {
      ...upload, ...options, password, expectedIdentityVersion: old.session.identityVersion,
    })
    this.check(old)
    this.#clear()
    if (!r.trusted || !r.token || r.accountId !== old.session.accountId || r.deviceId !== this.#deviceId ||
      r.identityVersion !== old.session.identityVersion + 1 || r.publicKey !== upload.publicKey) {
      throw new Error('SYNC_ACCOUNT_MISMATCH')
    }
    const session: SyncSession = {
      accountId: r.accountId, deviceId: r.deviceId, username: r.username, token: r.token, trusted: true,
      identityVersion: r.identityVersion, expiresAt: r.expiresAt, offlineUntil: r.offlineUntil, locked: true,
    }
    this.#active = { session, publicKey: r.publicKey, store: this.#accountStore(r) }
    this.#install(this.#active, identity, recoveryKey)
    return { ...session, recoveryKey }
  }
  protected async verifyAccount(a: Active) {
    const r = await this.remote<User>(a, 'auth.me', {})
    this.check(a)
    if (r.accountId !== a.session.accountId || r.deviceId !== this.#deviceId ||
      r.identityVersion !== a.session.identityVersion || r.publicKey !== a.publicKey ||
      (!r.trusted && a.session.trusted)) {
      this.expire()
      throw new Error('SYNC_ACCOUNT_MISMATCH')
    }
    a.session.expiresAt = r.expiresAt
    a.session.offlineUntil = r.offlineUntil
    a.session.trusted = r.trusted
  }
  protected ownKey(a: Ready): ContactKey {
    return { accountId: a.session.accountId, publicKey: a.publicKey, identityVersion: a.session.identityVersion }
  }
  /** Read only the identity already known to this device. Looking up a remote
   * candidate in the UI must never silently replace a local trust decision. */
  pinnedIdentity(accountId: string): { identityVersion: number; fingerprint: string } | undefined {
    const a = this.ready()
    const pinned = accountId === a.session.accountId ? this.ownKey(a) :
      this.getLocal<ContactKey>(a, 'sync.pinned', accountId)
    if (pinned) return { identityVersion: pinned.identityVersion, fingerprint: fingerprint(pinned.publicKey) }
  }
  protected async contacts(a: Ready, ids: string[], readVersion?: number): Promise<ContactKey[]> {
    const unique = [...new Set(ids)]
    const resolved: ContactKey[] = []
    for (let start = 0; start < unique.length; start += 256) {
      const accountIds = unique.slice(start, start + 256)
      const { keys } = await this.remote<{ keys: ContactKey[] }>(a, 'auth.keys',
        { accountIds, ...(readVersion !== undefined && { identityVersion: readVersion }) })
      this.check(a)
      for (const id of accountIds) {
        const contact = keys.find(k => k.accountId === id)
        if (!contact?.publicKey || !Number.isSafeInteger(contact.identityVersion) ||
          contact.identityVersion < 1) throw new Error('SYNC_KEY_UNAVAILABLE')
        if (readVersion !== undefined && contact.identityVersion !== readVersion) throw new Error('SYNC_KEY_UNAVAILABLE')
        const keyId = JSON.stringify([id, contact.identityVersion])
        const pin = this.getLocal<string>(a, 'sync.signingKeys', keyId)
        if (pin && pin !== contact.publicKey) throw new Error('SYNC_IDENTITY_MISMATCH')
        if (contact.retired) {
          // Verification of old signatures cannot replace an active identity
          // or authorize encrypting new content to a predecessor's key.
          if (readVersion === undefined || id === a.session.accountId) throw new Error('SYNC_IDENTITY_MISMATCH')
          if (!pin) this.setLocal(a, 'sync.signingKeys', keyId, contact.publicKey)
          resolved.push(contact)
          continue
        }
        const trusted = contact.accountId === a.session.accountId ? this.ownKey(a) :
          this.getLocal<ContactKey>(a, 'sync.pinned', id)
        if (trusted ? trusted.publicKey !== contact.publicKey || trusted.identityVersion !== contact.identityVersion :
          contact.identityVersion > 1 && contact.verified !== true) throw new Error('SYNC_IDENTITY_CONFIRMATION_REQUIRED')
        if (!pin) this.setLocal(a, 'sync.signingKeys', keyId, contact.publicKey)
        if (!trusted) this.setLocal(a, 'sync.pinned', id, contact)
        resolved.push(contact)
      }
    }
    return resolved
  }
  async verifyIdentity(accountId: string, identityVersion: number, expectedFingerprint: string) {
    const a = this.ready()
    const { keys } = await this.remote<{ keys: ContactKey[] }>(a, 'auth.keys', { accountIds: [accountId] })
    const key = keys.find(k => k.accountId === accountId)
    if (!key || key.identityVersion !== identityVersion || fingerprint(key.publicKey) !== expectedFingerprint) {
      throw new Error('SYNC_IDENTITY_MISMATCH')
    }
    await this.remote(a, 'auth.verifyIdentity', { accountId, identityVersion, fingerprint: expectedFingerprint })
    this.setLocal(a, 'sync.pinned', accountId, key)
    this.setLocal(a, 'sync.signingKeys', JSON.stringify([accountId, identityVersion]), key.publicKey)
  }
  protected async remote<T>(a: Active, action: string, input: Record<string, unknown>): Promise<T> {
    this.check(a)
    try {
      const response = await this.#options.call(action, input, a.session.token)
      this.check(a)
      return response as T
    } catch (error) {
      if (this.#active === a) {
        const code = codeOf(error)
        if (revoked.has(code)) this.expire()
        else this.onDenied(action, input, code)
      }
      throw error
    }
  }
  protected onDenied(_action: string, _input: Record<string, unknown>, _code: string) {}
  /** Trusted host operations only. Do not expose an unrestricted RPC bridge. */
  readonly call = <T = unknown>(action: string, input: Record<string, unknown> = {}): Promise<T> => {
    if (action.startsWith('control.')) {
      const a = this.ready()
      // Snapshot before signing. A caller's later mutation cannot alter the
      // object awaiting transmission, even in the embedded cloud adapter.
      const body = JSON.parse(JSON.stringify(input)) as Record<string, unknown>
      if (Object.hasOwn(body, 'signature')) return Promise.reject(new Error('SYNC_EXTERNAL_SIGNATURE'))
      const payload = controlPayload(action, body, a.session)
      if (payload) body.signature = signControlPayload(a.secret, payload)
      return this.remote<T>(a, action, body)
    }
    const a = action.startsWith('auth.') ? this.active() : this.ready()
    return this.remote<T>(a, action, input)
  }
  protected onClose() {}
  #clear() {
    const a = this.#active
    ++this.#epoch
    this.#active = undefined
    this.onClose()
    if (a) {
      delete a.secret
      a.store.close()
    }
  }
  expire() {
    const active = !!this.#active
    this.#clear()
    if (active) this.#options.onExpired?.()
  }
  async logout() {
    const token = this.#active?.session.token
    this.#clear()
    if (token) await this.#options.call('auth.logout', {}, token)
  }
}
