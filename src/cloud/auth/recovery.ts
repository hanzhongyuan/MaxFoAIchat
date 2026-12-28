import { randomUUID } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import {
  clearAttempts, digest, hashPassword, matches, passwordOf, reject, secret, takeAttempt,
  text, usernameOf, verifyPassword, type PasswordHash,
} from './credentials.ts'
import {
  accounts, byName, checkSession, clock, isTrustedDevice, notice, requireTrust, resets,
  type Account, type AuthOptions, type Input,
} from './state.ts'

const requestLifetime = 30 * 60_000
const passwordLifetime = 15 * 60_000
interface Reset {
  requestId: string
  tokenHash: string
  accountId: string
  authVersion: number
  recoveryVersion: number
  expiresAt: number
  verifiedBy?: 'code' | 'device'
  verifierDevice?: string
  administrator?: string
  redeemBy?: number
  temporaryHash?: string
}

function rotateRecoveryCode(store: Store, account: Account, at: number): string {
  const code = secret()
  account.recoveryVersion++
  account.recoveryHash = digest('recovery', code)
  store.set(accounts, account.accountId, account)
  notice(store, account.accountId, at, 'recovery.rotated')
  return code
}

function requestReset(store: Store, input: Input, options: AuthOptions) {
  // Never consume a one-use code when this installation has nobody to
  // perform the required human approval. No self-service admin bootstrap.
  if (!options.adminAccountIds?.some(id => store.get<Account>(accounts, id))) reject('ADMIN_UNAVAILABLE')
  const now = clock(options)
  const username = usernameOf(input.username)
  takeAttempt(store, 'recovery', username, now)
  const requestId = randomUUID()
  const requestToken = secret()
  const expiresAt = now + requestLifetime
  return store.transaction(() => {
    const account = byName(store, username)
    const withCode = input.recoveryCode !== undefined
    if (withCode && !matches('recovery', input.recoveryCode, account?.recoveryHash)) {
      reject('RECOVERY_DENIED')
    }
    // The same response is returned for an unknown name. A pending device
    // challenge is never shown to an administrator as verified.
    if (account && !account.email) {
      const request: Reset = {
        requestId, tokenHash: digest('request', requestToken), expiresAt, accountId: account.accountId,
        authVersion: account.authVersion, recoveryVersion: account.recoveryVersion,
      }
      if (withCode) {
        delete account.recoveryHash
        store.set(accounts, account.accountId, account)
        request.verifiedBy = 'code'
        notice(store, account.accountId, now, 'recovery.verified', { requestId })
      }
      store.set(resets, requestId, request)
    }
    return { requestId, requestToken, expiresAt, verified: withCode }
  })
}

function validOwner(store: Store, request: Reset, now: number) {
  if (request.expiresAt <= now) return
  const account = store.get<Account>(accounts, request.accountId)
  if (!account || account.email || account.authVersion !== request.authVersion ||
      account.recoveryVersion !== request.recoveryVersion) return
  if (request.verifierDevice && !isTrustedDevice(store, request.accountId, request.verifierDevice)) return
  return account
}

function readRequest(store: Store, input: Input, now: number) {
  const request = store.get<Reset>(resets, text(input.requestId))
  if (!request) reject('RESET_INVALID')
  const account = validOwner(store, request, now)
  if (!account) reject('RESET_INVALID')
  return { request, account }
}

function approve(store: Store, action: string, input: Input, token: string | undefined, options: AuthOptions) {
  const now = clock(options)
  return store.transaction(() => {
    const { device, account } = checkSession(store, token, options)
    requireTrust(device)
    if (action === 'auth.issueRecoveryCode') {
      if (account.email) reject('EMAIL_BOUND')
      return { recoveryCode: rotateRecoveryCode(store, account, now) }
    }
    if (action === 'auth.confirmReset') {
      const { request } = readRequest(store, input, now)
      if (request.accountId !== account.accountId || request.verifiedBy) reject('RECOVERY_DENIED')
      request.verifiedBy = 'device'
      request.verifierDevice = device.deviceId
      store.set(resets, request.requestId, request)
      notice(store, account.accountId, now, 'recovery.verified', { requestId: request.requestId })
      return { verified: true, expiresAt: request.expiresAt }
    }
    const administrator = account.accountId
    if (!options.adminAccountIds?.includes(administrator)) reject('ADMIN_FORBIDDEN')
    if (action === 'auth.pendingResets') {
      return { requests: store.list<Reset>(resets).flatMap(request => {
        if (!request.verifiedBy) return []
        const owner = validOwner(store, request, now)
        return owner ? [{
          accountId: owner.accountId, username: owner.username, requestId: request.requestId,
          expiresAt: request.expiresAt, verified: true, approved: !!request.administrator,
        }] : []
      }) }
    }
    const { request } = readRequest(store, input, now)
    if (!request.verifiedBy) reject('RECOVERY_DENIED')
    const allowedAction = request.administrator ? 'auth.reissueReset' : 'auth.approveReset'
    if (action !== allowedAction) reject('RESET_CONFLICT')
    request.administrator = administrator
    request.redeemBy = Math.min(request.expiresAt, now + passwordLifetime)
    delete request.temporaryHash
    store.set(resets, request.requestId, request)
    notice(store, request.accountId, now, 'recovery.approved', { requestId: request.requestId, administrator })
    return { approved: true, expiresAt: request.redeemBy }
  })
}

function authorizedRequest(store: Store, input: Input, options: AuthOptions) {
  const now = clock(options)
  const { request, account } = readRequest(store, input, now)
  if (!request.verifiedBy || !request.administrator || !options.adminAccountIds?.includes(request.administrator) ||
      !request.redeemBy || request.redeemBy <= now ||
      !matches('request', input.requestToken, request.tokenHash)) reject('RESET_INVALID')
  return { request, account, expiresAt: request.redeemBy }
}

/** The administrator issues permission only. The private recovery session
 * claims a fresh temporary password once; the operator never sees it. */
function claim(store: Store, input: Input, options: AuthOptions) {
  return store.transaction(() => {
    const { request, expiresAt } = authorizedRequest(store, input, options)
    if (request.temporaryHash) reject('RESET_INVALID')
    const temporaryPassword = secret()
    request.temporaryHash = digest('temporary', temporaryPassword)
    store.set(resets, request.requestId, request)
    return { temporaryPassword, expiresAt }
  })
}

function status(store: Store, input: Input, options: AuthOptions) {
  const { request } = readRequest(store, input, clock(options))
  if (!matches('request', input.requestToken, request.tokenHash)) reject('RESET_INVALID')
  return {
    requestId: request.requestId, expiresAt: request.expiresAt,
    verified: !!request.verifiedBy, approved: !!request.administrator,
    claimed: !!request.temporaryHash, redeemBy: request.redeemBy,
  }
}

function redeemable(store: Store, input: Input, options: AuthOptions) {
  const ready = authorizedRequest(store, input, options)
  if (!matches('temporary', input.temporaryPassword, ready.request.temporaryHash)) reject('RESET_INVALID')
  return ready
}

export function replacePassword(store: Store, account: Account, password: PasswordHash, at: number) {
  account.password = password
  account.authVersion++
  delete account.rebuildPermit
  clearAttempts(store, 'auth.login', account.username)
  clearAttempts(store, 'recovery', account.username)
  clearAttempts(store, 'password', account.accountId)
  if (!account.email) return rotateRecoveryCode(store, account, at)
  account.recoveryVersion++
  delete account.recoveryHash
  store.set(accounts, account.accountId, account)
}

async function resetPassword(store: Store, input: Input, options: AuthOptions) {
  const proof = {
    requestId: text(input.requestId), requestToken: text(input.requestToken),
    temporaryPassword: text(input.temporaryPassword),
  }
  redeemable(store, proof, options)
  const password = await hashPassword(passwordOf(input.newPassword))
  return store.transaction(() => {
    // Revalidate after asynchronous KDF, including a possible reissue or
    // revocation of the confirming device while this request was in flight.
    const { request, account } = redeemable(store, proof, options)
    const at = clock(options)
    const recoveryCode = replacePassword(store, account, password, at)
    // Establishing a new identity is a separate explicit call, never a
    // shortcut to decrypting history, taking execution rights or old grants.
    const identityResetProof = secret()
    account.rebuildPermit = { hash: digest('rebuild', identityResetProof), expiresAt: at + passwordLifetime }
    store.set(accounts, account.accountId, account)
    store.delete(resets, request.requestId)
    notice(store, account.accountId, at, 'password.reset', {
      requestId: request.requestId, administrator: request.administrator,
    })
    return { ok: true, recoveryCode, identityResetProof }
  })
}

async function changePassword(store: Store, input: Input, token: string | undefined, options: AuthOptions) {
  const before = checkSession(store, token, options)
  requireTrust(before.device)
  const newPassword = passwordOf(input.newPassword)
  takeAttempt(store, 'password', before.account.accountId, clock(options))
  if (!await verifyPassword(passwordOf(input.password), before.account.password)) reject('LOGIN_FAILED')
  const password = await hashPassword(newPassword)
  return store.transaction(() => {
    const { account, device } = checkSession(store, token, options)
    requireTrust(device)
    const now = clock(options)
    const recoveryCode = replacePassword(store, account, password, now)
    notice(store, account.accountId, now, 'password.changed', { deviceId: device.deviceId })
    return { ok: true, ...(recoveryCode && { recoveryCode }) }
  })
}

export function recoveryAction(store: Store, action: string, input: Input, token: string | undefined,
  options: AuthOptions) {
  switch (action) {
    case 'auth.requestReset': return requestReset(store, input, options)
    case 'auth.resetStatus': return status(store, input, options)
    case 'auth.claimReset': return claim(store, input, options)
    case 'auth.resetPassword': return resetPassword(store, input, options)
    case 'auth.changePassword': return changePassword(store, input, token, options)
    default: return approve(store, action, input, token, options)
  }
}
