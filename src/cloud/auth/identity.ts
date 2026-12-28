import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { clearAttempts, historyBackup, matches, passwordOf, reject, takeAttempt, text, verifyPassword } from './credentials.ts'
import {
  accounts, changes, checkSession, clock, devices, findAccount, isTrustedDevice, issueSession, notice, requireTrust, view,
  type Account, type AuthOptions, type Device, type IdentityChange, type Input, type PublicAccount,
} from './state.ts'

const verifications = (viewer: PublicAccount) =>
  'cloud.auth.verified.' + viewer.accountId + '.' + viewer.identityVersion
const retired = (targetId: string) => 'cloud.auth.retiredEnvelopes.' + targetId
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex')

function verified(store: Store, viewer: PublicAccount, target: PublicAccount): boolean {
  return viewer.accountId === target.accountId || target.identityVersion === 1 ||
    store.get<number>(verifications(viewer), target.accountId) === target.identityVersion
}

/** A peer's independent verification is specific to one identity revision.
 * Existing grants still need the original revision checked by their owners. */
export function isVerifiedIdentity(store: Store, viewerId: string, targetId: string): boolean {
  const target = findAccount(store, { accountId: targetId })
  const viewer = findAccount(store, { accountId: viewerId })
  return !!viewer && !!target && verified(store, viewer, target)
}

function checkRebuild(account: Account, device: Device, input: Input, at: number) {
  if (input.confirmed !== true || account.identityVersion !== input.expectedIdentityVersion) {
    reject('IDENTITY_CONFLICT')
  }
  if (!device.trusted && (!account.rebuildPermit || account.rebuildPermit.expiresAt <= at ||
      !matches('rebuild', input.identityResetProof, account.rebuildPermit.hash))) {
    reject('DEVICE_FORBIDDEN')
  }
}

async function rebuild(store: Store, input: Input, token: string | undefined, options: AuthOptions) {
  const before = checkSession(store, token, options)
  const at = clock(options)
  const publicKey = text(input.publicKey, 8192)
  if (publicKey === before.account.identityPublicKey) reject('IDENTITY_CONFLICT')
  checkRebuild(before.account, before.device, input, at)
  const backup = input.historyEnvelope !== undefined || input.historyProof !== undefined
    ? historyBackup(input) : undefined
  takeAttempt(store, 'password', before.account.accountId, at)
  if (!await verifyPassword(passwordOf(input.password), before.account.password)) reject('LOGIN_FAILED')

  return store.transaction(() => {
    const { account, device } = checkSession(store, token, options)
    const now = clock(options)
    checkRebuild(account, device, input, now)
    const { accountId, identityVersion: previousVersion, identityPublicKey: oldKey } = account
    const identityVersion = previousVersion + 1
    const change: IdentityChange = {
      at: now, accountId, previousVersion, identityVersion, fingerprint: fingerprint(publicKey),
      ...(oldKey ? { oldFingerprint: fingerprint(oldKey) } : {}),
    }
    if (oldKey || account.historyEnvelope) {
      store.set(retired(accountId), String(previousVersion), {
        publicKey: oldKey, historyEnvelope: account.historyEnvelope,
      })
    }
    delete account.historyEnvelope
    delete account.historyProofHash
    delete account.rebuildPermit
    account.identityPublicKey = publicKey
    account.identityVersion = identityVersion
    account.authVersion++
    Object.assign(account, backup)
    store.set(accounts, accountId, account)
    store.set(changes(accountId), String(identityVersion), change)
    for (const target of store.list<Device>(devices(accountId))) {
      if (target.revokedAt !== undefined) continue
      target.trusted = target.deviceId === device.deviceId
      delete target.challenge
      delete target.handoff
      store.set(devices(accountId), target.deviceId, target)
    }
    device.trusted = true
    clearAttempts(store, 'password', accountId)
    notice(store, accountId, now, 'identity.changed', { identityVersion, deviceId: device.deviceId })
    return { ...issueSession(store, account, device, options), change }
  })
}

export function identityAction(store: Store, action: string, input: Input, token: string | undefined,
  options: AuthOptions) {
  if (action === 'auth.rebuildIdentity') return rebuild(store, input, token, options)
  if (action === 'auth.unlockHistory') {
    const { account } = checkSession(store, token, options)
    takeAttempt(store, 'unlock', account.accountId, clock(options))
  }
  return store.transaction(() => {
    const { account, device, expiresAt } = checkSession(store, token, options)
    const { accountId, identityVersion, identityPublicKey } = account
    if (action === 'auth.history') {
      const transfer = device.handoff
      const allowed = transfer && transfer.expiresAt > clock(options) &&
        transfer.authVersion === account.authVersion && transfer.proofHash === account.historyProofHash &&
        isTrustedDevice(store, accountId, transfer.fromDeviceId)
      return {
        identityVersion, publicKey: identityPublicKey, historyEnvelope: account.historyEnvelope,
        ...(allowed ? { challengeHistoryEnvelope: transfer.envelope } : {}),
      }
    }
    if (action === 'auth.unlockHistory') {
      if (!matches('history', input.historyProof, account.historyProofHash)) reject('HISTORY_FORBIDDEN')
      if (!device.trusted) {
        device.trusted = true
        delete device.challenge
        delete device.handoff
        store.set(devices(accountId), device.deviceId, device)
        notice(store, accountId, clock(options), 'device.unlocked', { deviceId: device.deviceId })
      }
      clearAttempts(store, 'unlock', accountId)
      return { ...view(account, device, expiresAt, options), token }
    }
    requireTrust(device)
    if (action === 'auth.backupHistory') {
      const publicKey = input.publicKey === undefined ? identityPublicKey : text(input.publicKey, 8192)
      if (!publicKey || (identityPublicKey && publicKey !== identityPublicKey) ||
        (input.identityVersion !== undefined && input.identityVersion !== identityVersion)) {
        reject('IDENTITY_CONFLICT')
      }
      store.set(accounts, accountId, { ...account, identityPublicKey: publicKey, ...historyBackup(input) })
      notice(store, accountId, clock(options), 'history.backedUp', { deviceId: device.deviceId })
      return { ok: true, identityVersion }
    }
    if (action === 'auth.keys') {
      if (!Array.isArray(input.accountIds) || input.accountIds.length > 256) reject('INVALID_INPUT')
      const ids = [...new Set(input.accountIds.map(id => text(id)))]
      const version = input.identityVersion
      if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)) {
        reject('INVALID_INPUT')
      }
      return { keys: ids.flatMap(id => {
        const target = findAccount(store, { accountId: id })
        if (!target?.identityPublicKey) return []
        if (version !== undefined && version !== target.identityVersion) {
          if (version > target.identityVersion) return []
          // Retired public keys let a client verify a signed historical message.
          // Never disclose the archived envelope or pass an old key as current.
          const old = store.get<{ publicKey?: string }>(retired(id), String(version))
          if (!old?.publicKey) return []
          return [{
            accountId: id, identityVersion: version, publicKey: old.publicKey,
            fingerprint: fingerprint(old.publicKey), retired: true, verified: false,
          }]
        }
        return [{
          accountId: id, publicKey: target.identityPublicKey, fingerprint: fingerprint(target.identityPublicKey),
          identityVersion: target.identityVersion, verified: verified(store, account, target),
        }]
      }) }
    }
    if (action === 'auth.verifyIdentity') {
      const target = findAccount(store, { accountId: text(input.accountId) })
      if (!target?.identityPublicKey || target.identityVersion !== input.identityVersion ||
          fingerprint(target.identityPublicKey) !== input.fingerprint) reject('IDENTITY_CONFLICT')
      store.set(verifications(account), target.accountId, target.identityVersion)
      return { ok: true }
    }
    reject('UNKNOWN_ACTION')
  })
}
