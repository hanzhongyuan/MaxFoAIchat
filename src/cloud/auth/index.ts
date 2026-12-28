import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import { identityAction } from './identity.ts'
import { recoveryAction } from './recovery.ts'
import { attachEmail, emailAction, redeemEmail } from './email.ts'
import {
  clearAttempts, deviceIdOf, digest, hashPassword, matches, passwordOf, reject, secret,
  historyBackup, takeAttempt, text, usernameOf, verifyPassword,
} from './credentials.ts'
import {
  accounts, byName, checkSession, clock, devices, issueSession, names, notice, notices,
  requireTrust, sessions, view, type Account, type AuthOptions, type Device, type Input,
} from './state.ts'

export {
  authenticate, findAccount, identityChanges, isTrustedDevice, isTrustedDevice as isDeviceActive,
  type AuthOptions, type EmailMessage, type IdentityChange, type PublicAccount, type Session,
} from './state.ts'
export { isVerifiedIdentity } from './identity.ts'

function provision(store: Store, account: Account, deviceId: string, isFirst: boolean,
  proof: unknown, options: AuthOptions, challengePublicKey?: string) {
  const now = clock(options)
  const bucket = devices(account.accountId)
  let device = store.get<Device>(bucket, deviceId)
  let deviceSecret: string | undefined
  if (device) {
    if (device.revokedAt !== undefined) reject('DEVICE_REVOKED')
    // A user-chosen identifier alone never inherits an earlier login's trust.
    if (!matches('device', proof, device.secretHash)) reject('DEVICE_PROOF_REQUIRED')
    if (!device.trusted) device.loginVersion++
    device.lastLoginAt = now
  } else {
    deviceSecret = secret()
    device = {
      deviceId, trusted: isFirst, createdAt: now, lastLoginAt: now, loginVersion: 1,
      secretHash: digest('device', deviceSecret),
    }
    notice(store, account.accountId, now, isFirst ? 'registered' : 'device.pending', { deviceId })
  }
  const challenge = device.trusted ? undefined : secret()
  if (challenge) {
    delete device.handoff
    device.challenge = {
      hash: digest('trust', challenge), authVersion: account.authVersion, publicKey: challengePublicKey,
      expiresAt: now + Math.min(options.sessionTtlMs ?? Infinity, 15 * 60_000),
    }
  }
  store.set(bucket, deviceId, device)
  return {
    ...issueSession(store, account, device, options),
    ...(deviceSecret ? { deviceSecret } : {}), ...(challenge ? { challenge } : {}),
  }
}

async function enter(store: Store, action: string, input: Input, options: AuthOptions) {
  const username = usernameOf(input.username)
  const deviceId = deviceIdOf(input.deviceId)
  const now = clock(options)
  if (action === 'auth.login' && input.emailTicket !== undefined) {
    const challengeKey = input.challengePublicKey === undefined ? undefined : text(input.challengePublicKey, 8192)
    return store.transaction(() => {
      const grant = redeemEmail(store, options, input, 'login', true)
      const account = grant.accountId && store.get<Account>(accounts, grant.accountId)
      if (!account || account.username !== username) reject('EMAIL_CODE_INVALID')
      const result = provision(store, account, deviceId, false, input.deviceSecret, options, challengeKey)
      clearAttempts(store, action, username)
      return result
    })
  }
  const password = passwordOf(input.password)
  const verifyEmail = action === 'auth.register' && (options.email !== undefined || input.emailTicket !== undefined)
  if (verifyEmail) redeemEmail(store, options, input, 'register', false)
  takeAttempt(store, action, username, now)
  if (action === 'auth.register') {
    const identityPublicKey = input.publicKey === undefined ? undefined : text(input.publicKey, 8192)
    const backup = input.historyEnvelope !== undefined || input.historyProof !== undefined
      ? historyBackup(input) : undefined
    if (backup && !identityPublicKey) reject('IDENTITY_REQUIRED')
    if (byName(store, username)) reject('USERNAME_TAKEN')
    const recoveryCode = verifyEmail ? undefined : secret()
    const account: Account = {
      accountId: randomUUID(), username, password: await hashPassword(password),
      authVersion: 1, recoveryVersion: 1, ...(recoveryCode && { recoveryHash: digest('recovery', recoveryCode) }),
      identityVersion: 1, identityPublicKey, ...backup,
    }
    return store.transaction(() => {
      if (byName(store, username)) reject('USERNAME_TAKEN')
      if (verifyEmail) attachEmail(store, account, redeemEmail(store, options, input, 'register', true).email)
      store.set(accounts, account.accountId, account)
      store.set(names, username, account.accountId)
      clearAttempts(store, action, username)
      return { ...provision(store, account, deviceId, true, undefined, options), ...(recoveryCode && { recoveryCode }) }
    })
  }
  const before = byName(store, username)
  const proof = input.deviceSecret
  const challengeKey = input.challengePublicKey === undefined ? undefined : text(input.challengePublicKey, 8192)
  if (!await verifyPassword(password, before?.password) || !before) reject('LOGIN_FAILED')
  return store.transaction(() => {
    const account = store.get<Account>(accounts, before.accountId)
    if (!account || before.authVersion !== account.authVersion) reject('LOGIN_FAILED')
    if (account.email) {
      const device = store.get<Device>(devices(account.accountId), deviceId)
      if (device?.revokedAt !== undefined) reject('DEVICE_REVOKED')
      if (!device?.trusted) reject('EMAIL_REQUIRED')
    }
    const result = provision(store, account, deviceId, false, proof, options, challengeKey)
    clearAttempts(store, action, username)
    return result
  })
}

function deviceAction(store: Store, action: string, input: Input, token: string | undefined, options: AuthOptions) {
  return store.transaction(() => {
    const { device, account, id, expiresAt } = checkSession(store, token, options)
    const at = clock(options)
    const accountId = account.accountId
    if (action === 'auth.me') {
      return { ...view(account, device, expiresAt, options), emailEnabled: !!options.email,
        ...(device.trusted && account.email && {email:account.email}), admin: !!device.trusted &&
        !!options.adminAccountIds?.includes(accountId) }
    }
    if (action === 'auth.logout') {
      if (!device.trusted) {
        delete device.challenge
        delete device.handoff
        store.set(devices(accountId), device.deviceId, device)
      }
      store.delete(sessions, id)
      return { ok: true }
    }
    requireTrust(device)
    if (action === 'auth.devices') {
      return { devices: store.list<Device>(devices(accountId))
        .map(({ deviceId, trusted, createdAt, lastLoginAt, revokedAt, challenge }) => ({
          deviceId, trusted, createdAt, lastLoginAt, revokedAt, current: deviceId === device.deviceId,
          ...(challenge && challenge.expiresAt > at && challenge.authVersion === account.authVersion &&
            challenge.publicKey ? { challengePublicKey: challenge.publicKey } : {}),
        })) }
    }
    if (action === 'auth.notices') {
      return { accountId, notices: store.list(notices(accountId)) }
    }
    const deviceId = deviceIdOf(input.deviceId)
    const target = store.get<Device>(devices(accountId), deviceId)
    if (!target) reject('DEVICE_NOT_FOUND')
    if (action === 'auth.revokeDevice') {
      if (target.revokedAt === undefined) {
        target.revokedAt = at
        target.trusted = false
        delete target.challenge
        delete target.handoff
        notice(store, accountId, at, 'device.revoked', { deviceId })
      }
    } else {
      if (target.revokedAt !== undefined || target.trusted || !target.challenge ||
          target.challenge.authVersion !== account.authVersion || target.challenge.expiresAt <= at ||
          !matches('trust', input.challenge, target.challenge.hash)) reject('DEVICE_FORBIDDEN')
      const transferring = input.challengeHistoryEnvelope !== undefined
      if (transferring) {
        if (!account.historyProofHash || !target.challenge.publicKey ||
            input.challengePublicKey !== target.challenge.publicKey) reject('DEVICE_FORBIDDEN')
        // The target must decrypt and prove possession before becoming trusted.
        target.handoff = {
          fromDeviceId: device.deviceId, envelope: text(input.challengeHistoryEnvelope, 256 * 1024),
          expiresAt: target.challenge.expiresAt, authVersion: account.authVersion, proofHash: account.historyProofHash,
        }
      } else {
        target.trusted = true
      }
      delete target.challenge
      notice(store, accountId, at, transferring ? 'device.handoff' : 'device.trusted', { deviceId })
    }
    store.set(devices(accountId), deviceId, target)
    return { ok: true }
  })
}

export async function handleAuth(store: Store, action: string, input: Input, token?: string,
  options: AuthOptions = {}): Promise<unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) reject('INVALID_INPUT')
  switch (action) {
    case 'auth.emailStatus': case 'auth.emailRequest': case 'auth.emailConfirm':
    case 'auth.resetByEmail': case 'auth.bindEmail':
      return emailAction(store, action, input, token, options)
    case 'auth.register': case 'auth.login':
      return enter(store, action, input, options)
    case 'auth.me': case 'auth.logout': case 'auth.devices': case 'auth.notices':
    case 'auth.revokeDevice': case 'auth.trustDevice':
      return deviceAction(store, action, input, token, options)
    case 'auth.keys': case 'auth.history': case 'auth.unlockHistory': case 'auth.backupHistory':
    case 'auth.rebuildIdentity': case 'auth.verifyIdentity':
      return identityAction(store, action, input, token, options)
    case 'auth.requestReset': case 'auth.issueRecoveryCode': case 'auth.confirmReset':
    case 'auth.pendingResets': case 'auth.approveReset': case 'auth.reissueReset':
    case 'auth.claimReset': case 'auth.resetStatus': case 'auth.resetPassword': case 'auth.changePassword':
      return recoveryAction(store, action, input, token, options)
    default: reject('UNKNOWN_ACTION')
  }
}
