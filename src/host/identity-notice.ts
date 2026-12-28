import type { SyncClient } from '../app/sync/index.ts'
import type { ChatState } from '../cloud/chat/types.ts'
import type { IdentityNotice } from '../shared/api.ts'

/** A wake-up or a chat message alone never creates a notice. Recompute the
 * audience from the authenticated snapshot on every refresh, including after
 * reconnect. Looking at a notice must neither pin a key nor renew a room. */
export function identityNotices(client: SyncClient, state: ChatState): IdentityNotice[] {
  const { accountId: self, locked, trusted } = client.session
  if (locked || !trusted || !state.identityChanges.length) return []
  const latest = new Map<string, ChatState['identityChanges'][number]>()
  for (const change of state.identityChanges) {
    const { accountId, identityVersion } = change
    if (accountId === self || !Number.isSafeInteger(identityVersion) ||
        identityVersion <= (latest.get(accountId)?.identityVersion ?? 1)) continue
    latest.set(accountId, change)
  }
  if (!latest.size) return []

  const people = new Map<string, IdentityNotice>()
  const renewals = new Set<string>()
  for (const { accountId, username } of state.friends) {
    const change = latest.get(accountId)
    if (change) people.set(accountId, {
      accountId, username, identityVersion: change.identityVersion, friend: true, groupIds: [],
    })
  }
  for (const room of state.conversations) {
    if (!['direct', 'group', 'project', 'task'].includes(room.kind) || room.asAgentId ||
        !room.memberIds.includes(self) || room.staleMemberIds?.includes(self) ||
        !room.members.some(m => m.accountId === self && !m.asAgentId)) continue
    const members = new Set(room.memberIds)
    const stale = new Set(room.staleMemberIds)
    for (const { accountId, username, asAgentId } of room.members) {
      const change = latest.get(accountId)
      if (!change || asAgentId || !members.has(accountId)) continue
      if (room.kind !== 'direct') {
        const person: IdentityNotice = people.get(accountId) ?? {
          accountId, username, identityVersion: change.identityVersion, friend: false, groupIds: [],
        }
        person.groupIds.push(room.id)
        people.set(accountId, person)
      }
      if (stale.has(accountId) && (room.kind === 'direct' || room.ownerId === self)) renewals.add(accountId)
    }
  }
  const result: IdentityNotice[] = []
  for (const person of people.values()) {
    const change = latest.get(person.accountId)!
    const pin = client.pinnedIdentity(person.accountId)
    if (pin && pin.identityVersion > change.identityVersion) continue
    if (pin?.identityVersion === change.identityVersion && pin.fingerprint === change.fingerprint) {
      if (!renewals.has(person.accountId)) continue
      person.renewal = true
    }
    person.groupIds.sort()
    result.push(person)
  }
  return result.sort((a, b) => latest.get(b.accountId)!.at - latest.get(a.accountId)!.at ||
    a.accountId.localeCompare(b.accountId))
}
