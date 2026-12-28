import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { domainToASCII } from 'node:url'
import type { Store } from '../../kernel/store/index.ts'
import {
  clearAttempts, deviceIdOf, digest, hashPassword, passwordOf, reject, secret, takeAttempt,
  usernameOf, verifyPassword,
} from './credentials.ts'
import { replacePassword } from './recovery.ts'
import {
  accounts, checkSession, clock, notice, requireTrust, type Account, type AuthOptions,
  type EmailMessage, type Input,
} from './state.ts'

type Purpose = EmailMessage['purpose']
const addresses = 'cloud.auth.email.addresses'
const challenges = 'cloud.auth.email.challenges'
const retryAfterSeconds = 60
const expiresInSeconds = 600
const ticketLifetime = 5 * 60_000

interface Claim {
  purpose: Purpose
  challengeId: string
  device: string
  username?: string
  accountId?: string
  authVersion?: number
  sessionId?: string
}
interface Cooldown { retryAt: number }
interface Challenge extends Cooldown {
  claim: Claim
  expiresAt: number
  remaining: number
  proof: string
  /** Only kept on the short-lived, verified ticket until redemption. */
  verified?: string
}

function configured(options: AuthOptions) {
  const config = options.email
  if (!config || typeof config.secret !== 'string' || config.secret.length < 32 ||
      typeof config.deliver !== 'function') reject('EMAIL_UNAVAILABLE')
  return config
}

// Dot-atom mailbox plus DNS domain. Retain the local part for delivery. The
// account directory disallows case-only aliases and never strips dots or tags.
// A later login always sends to the verified address, never to a typed alias.
export function emailAddress(value: unknown) {
  if (typeof value !== 'string' || value.length > 320 || /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) reject('EMAIL_INVALID')
  const [local, host, extra] = value.split('@')
  if (extra !== undefined || !host || !local || local.length > 64 ||
      !/^[A-Za-z0-9!#$%&'*+/=?^_\x60{|}~.-]+$/.test(local) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      !/^[\p{L}\p{N}\p{M}.-]+$/u.test(host)) reject('EMAIL_INVALID')
  const domain = domainToASCII(host).toLowerCase()
  const labels = domain.split('.')
  if (local.length + domain.length + 1 > 254 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^[a-z]/.test(labels.at(-1)!)) reject('EMAIL_INVALID')
  return local + '@' + domain
}

function purposeOf(value: unknown): Purpose {
  if (value === 'login' || value === 'reset' || value === 'bind' || value === 'register') return value
  reject('EMAIL_INVALID')
}

const emailKey = (email: string) => digest('email-address', email.toLowerCase())
const slot = (email: string, purpose: Purpose) => digest('email-challenge-' + purpose, email.toLowerCase())
const invalid = () => reject('EMAIL_CODE_INVALID')

function mac(config: NonNullable<AuthOptions['email']>, claim: Claim, email: string,
  stage: 'code' | 'ticket', value: string) {
  return createHmac('sha256', config.secret)
    .update(JSON.stringify(['maxfo.email.1', stage, claim.purpose, claim.challengeId, claim.device,
      claim.accountId, claim.authVersion, claim.sessionId, claim.username, email, value])).digest('hex')
}
function matches(proof: string, candidate: string) {
  return proof.length === candidate.length && timingSafeEqual(Buffer.from(proof), Buffer.from(candidate))
}

function bindingOwner(store: Store, token: string | undefined, options: AuthOptions, deviceId: string) {
  const current = checkSession(store, token, options)
  requireTrust(current.device)
  if (current.device.deviceId !== deviceId) reject('DEVICE_FORBIDDEN')
  if (current.account.email) reject('EMAIL_BOUND')
  return current
}

async function requestCode(store: Store, input: Input, token: string | undefined, options: AuthOptions) {
  const config = configured(options)
  const email = emailAddress(input.email)
  const purpose = purposeOf(input.purpose)
  const deviceId = deviceIdOf(input.deviceId)
  const username = purpose === 'register' ? usernameOf(input.username) : undefined
  const now = clock(options)
  const challengeId = randomUUID()
  const code = randomInt(1_000_000).toString().padStart(6, '0')
  const key = slot(email, purpose)
  const sendTo = store.transaction(() => {
    const owner = purpose === 'bind' ? bindingOwner(store, token, options, deviceId) : undefined
    const previous = store.get<Cooldown>(challenges, key)
    if (previous && now < previous.retryAt) reject('RATE_LIMITED')
    takeAttempt(store, 'email-send-device', deviceId, now, 16)
    takeAttempt(store, 'email-send-recipient', emailKey(email), now)
    const lookup = purpose === 'login' || purpose === 'reset'
    const existing = lookup ? store.get<string>(addresses, emailKey(email)) : undefined
    const account = owner?.account ?? (existing ? store.get<Account>(accounts, existing) : undefined)
    const claim: Claim = {
      challengeId, purpose, device: digest('email-device', deviceId), username: account?.username ?? username,
      accountId: account?.accountId, authVersion: account?.authVersion, sessionId: owner?.id,
    }
    // Keep an identical cooldown and public response even when there is no
    // account. An unregistered inbox never receives a login or reset code.
    const destination = lookup ? account?.email : email
    const row: Challenge = {
      claim, retryAt: now + 1000 * retryAfterSeconds, expiresAt: now + 1000 * expiresInSeconds,
      remaining: 5, proof: mac(config, claim, lookup ? email.toLowerCase() : email, 'code', code),
    }
    store.set(challenges, key, row)
    return destination
  })
  // SQL workers only capture this message. Their parent dispatches the final
  // committed attempt, outside all retryable transactions.
  if (sendTo) {
    try { await config.deliver({ email: sendTo, purpose, challengeId, code }) }
    catch { reject('EMAIL_UNAVAILABLE') }
  }
  return { challengeId, retryAfterSeconds, expiresInSeconds }
}

function validClaim(store: Store, claim: Claim, email: string, deviceId: string,
  owner?: ReturnType<typeof bindingOwner>) {
  if (claim.device !== digest('email-device', deviceId)) return false
  if (claim.purpose === 'register') return true
  if (claim.purpose === 'bind') {
    return !!owner && claim.sessionId === owner.id && claim.accountId === owner.account.accountId &&
      claim.authVersion === owner.account.authVersion
  }
  const account = claim.accountId && store.get<Account>(accounts, claim.accountId)
  return !!account && account.authVersion === claim.authVersion && !!account.email &&
    emailKey(account.email) === emailKey(email) &&
    store.get<string>(addresses, emailKey(email)) === claim.accountId
}

function confirmCode(store: Store, input: Input, token: string | undefined, options: AuthOptions) {
  const config = configured(options)
  const purpose = purposeOf(input.purpose)
  const parsed = emailAddress(input.email)
  const email = purpose === 'login' || purpose === 'reset' ? parsed.toLowerCase() : parsed
  const deviceId = deviceIdOf(input.deviceId)
  const key = slot(email, purpose)
  const result = store.transaction(() => {
    const owner = purpose === 'bind' ? bindingOwner(store, token, options, deviceId) : undefined
    const row = store.get<Challenge | Cooldown>(challenges, key)
    const now = clock(options)
    if (!row || !('claim' in row) || row.verified || row.remaining <= 0 || row.expiresAt <= now ||
        row.claim.challengeId !== input.challengeId || row.claim.purpose !== purpose ||
        row.claim.device !== digest('email-device', deviceId)) return
    const code = input.code
    if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code) ||
        !matches(row.proof, mac(config, row.claim, email, 'code', code)) ||
        !validClaim(store, row.claim, email, deviceId, owner) || !row.claim.username) {
      row.remaining--
      store.set(challenges, key, row)
      return
    }
    if ((purpose === 'register' || purpose === 'bind') && store.get(addresses, emailKey(email))) {
      row.remaining = 0
      store.set(challenges, key, row)
      return 'taken'
    }
    const emailTicket = key + '.' + secret()
    row.proof = mac(config, row.claim, email, 'ticket', emailTicket)
    row.expiresAt = now + ticketLifetime
    row.remaining = 0
    row.verified = email
    store.set(challenges, key, row)
    return { emailTicket, username: row.claim.username }
  })
  // Throw only after the failed-attempt counter is committed.
  if (result === 'taken') reject('EMAIL_TAKEN')
  return result ?? invalid()
}

/** Call with consume=false before an asynchronous KDF. Check and consume again
 * inside the same transaction as the account mutation or session issuance. */
export function redeemEmail(store: Store, options: AuthOptions, input: Input, purpose: Purpose,
  consume: boolean, owner?: ReturnType<typeof bindingOwner>) {
  const config = configured(options)
  const ticket = input.emailTicket
  if (ticket === undefined) reject('EMAIL_REQUIRED')
  if (typeof ticket !== 'string' || !/^[0-9a-f]{64}\.[a-zA-Z0-9_-]{43}$/.test(ticket)) return invalid()
  const deviceId = deviceIdOf(input.deviceId)
  const key = ticket.slice(0, 64)
  const row = store.get<Challenge | Cooldown>(challenges, key)
  if (!row || !('claim' in row) || !row.verified || row.claim.purpose !== purpose || row.expiresAt <= clock(options) ||
      !matches(row.proof, mac(config, row.claim, row.verified, 'ticket', ticket)) ||
      !validClaim(store, row.claim, row.verified, deviceId, owner) ||
      ((purpose === 'register' || purpose === 'login') && usernameOf(input.username) !== row.claim.username)) {
    return invalid()
  }
  if (consume) {
    // Preserve only the cooldown after successful use.
    store.set(challenges, key, { retryAt: row.retryAt })
  }
  return { email: row.verified, accountId: row.claim.accountId }
}

export function attachEmail(store: Store, account: Account, email: string) {
  const key = emailKey(email)
  if (account.email) reject('EMAIL_BOUND')
  if (store.get(addresses, key)) reject('EMAIL_TAKEN')
  account.email = email
  delete account.recoveryHash
  delete account.rebuildPermit
  account.recoveryVersion++
  store.set(addresses, key, account.accountId)
}

async function bindEmail(store: Store, input: Input, token: string | undefined, options: AuthOptions) {
  const deviceId = deviceIdOf(input.deviceId)
  const session = bindingOwner(store, token, options, deviceId)
  const before = session.account
  redeemEmail(store, options, input, 'bind', false, session)
  takeAttempt(store, 'password', before.accountId, clock(options))
  if (!await verifyPassword(passwordOf(input.password), before.password)) reject('LOGIN_FAILED')
  return store.transaction(() => {
    const owner = bindingOwner(store, token, options, deviceId)
    const account = owner.account
    const { email } = redeemEmail(store, options, input, 'bind', true, owner)
    attachEmail(store, account, email)
    store.set(accounts, account.accountId, account)
    clearAttempts(store, 'password', account.accountId)
    notice(store, account.accountId, clock(options), 'email.bound', { deviceId })
    return { ok: true, email }
  })
}

async function resetEmail(store: Store, input: Input, options: AuthOptions) {
  redeemEmail(store, options, input, 'reset', false)
  const password = await hashPassword(passwordOf(input.newPassword))
  return store.transaction(() => {
    const grant = redeemEmail(store, options, input, 'reset', true)
    const account = grant.accountId && store.get<Account>(accounts, grant.accountId)
    if (!account) return invalid()
    const at = clock(options)
    replacePassword(store, account, password, at)
    notice(store, account.accountId, at, 'password.reset')
    return { ok: true, accountId: account.accountId }
  })
}

export function emailAction(store: Store, action: string, input: Input,
  token: string | undefined, options: AuthOptions) {
  switch (action) {
    case 'auth.emailStatus': return { enabled: options.email !== undefined && !!configured(options) }
    case 'auth.emailRequest': return requestCode(store, input, token, options)
    case 'auth.emailConfirm': return confirmCode(store, input, token, options)
    case 'auth.bindEmail': return bindEmail(store, input, token, options)
    case 'auth.resetByEmail': return resetEmail(store, input, options)
    default: reject('UNKNOWN_ACTION')
  }
}
