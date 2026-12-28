import type { Store } from '../../kernel/store/index.ts'
import { findAccount, isVerifiedIdentity } from '../auth/index.ts'
import { reject } from './shared.ts'

export function version(store: Store, accountId: string) {
  return findAccount(store, { accountId })?.identityVersion ?? reject('CHAT_ACCOUNT_NOT_FOUND')
}

export function verifyPeers(store: Store, viewer: string, otherIds: string[]) {
  for (const uid of new Set(otherIds)) {
    if (uid !== viewer && !isVerifiedIdentity(store, viewer, uid)) reject('CHAT_IDENTITY_UNVERIFIED')
  }
}

/** Checking the latest identity is necessary but insufficient. Earlier grants
 * remain invalid after the new key has been verified. A new grant is needed. */
export function bindIdentities(store: Store, grantId: string, accountIds: string[]) {
  const stamp = [...new Set(accountIds)].map(uid => [uid, version(store, uid)])
  store.set('chat.identities', grantId, stamp)
}

export function identitiesCurrent(store: Store, grantId: string) {
  const stamp = store.get<[string, number][]>('chat.identities', grantId)
  return !!stamp?.length && stamp.every(([uid, rev]) => findAccount(store, { accountId: uid })?.identityVersion === rev)
}
