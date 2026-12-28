import { createHash } from 'node:crypto'
import type { SyncClient } from '../app/sync/index.ts'
import type { ChatContact, ChatState } from '../cloud/chat/types.ts'
import type { Input } from '../shared/api.ts'
import { UserError } from './http.ts'

interface Stamp { identityVersion: number; fingerprint: string }
interface OfferedKey extends Stamp {
  accountId: string
  publicKey: string
  verified: boolean
  retired?: boolean
}
interface Renewal {
  conversationId: string
  title: string
  kind: 'direct' | 'group' | 'project' | 'task'
  revision: number
  project: boolean
}
interface Contact extends ChatContact {
  friend: boolean
  groups: string[]
  renewals: Renewal[]
  waiting: number
}
type Status = 'self' | 'initial' | 'verified' | 'review' | 'missing' | 'conflict'
interface Identity extends Contact, Stamp {
  status: Status
  previous?: Stamp
  changedAt?: number
}

const verifiedOnDevice = 'app.identity.checked'
const digest = (key: string) => createHash('sha256').update(key).digest('hex')
const same = (left: Stamp | undefined, right: Stamp) =>
  left?.identityVersion === right.identityVersion && left.fingerprint === right.fingerprint

/** Membership and display names come exclusively from a fresh authenticated
 * directory. A pending request, a forwarded card or a renderer-provided list
 * is not a relationship. A delegated agent is not its owner's group access. */
function contacts(self: ChatContact, state: ChatState) {
  const people = new Map<string, Contact>()
  function add(person: ChatContact) {
    const { accountId, username } = person
    const prior = people.get(accountId)
    if (prior) return prior
    const row: Contact = { accountId, username, friend: false, groups: [], renewals: [], waiting: 0 }
    people.set(accountId, row)
    return row
  }
  add(self)
  for (const friend of state.friends) add(friend).friend = true
  for (const room of state.conversations) {
    if (room.asAgentId || !room.memberIds.includes(self.accountId)) continue
    const kind = room.kind
    const direct = kind === 'direct'
    const project = kind === 'project' || kind === 'task'
    if (!direct && !project && kind !== 'group') continue
    const members = new Set(room.memberIds)
    const stale = new Set(room.staleMemberIds)
    for (const member of room.members) {
      if (!members.has(member.accountId) || member.asAgentId) continue
      const person = add(member)
      if (!direct && member.accountId !== self.accountId) person.groups.push(room.title)
      if (!stale.has(member.accountId)) continue
      if (direct ? member.accountId === self.accountId : room.ownerId !== self.accountId) {
        person.waiting++
        continue
      }
      person.renewals.push({
        conversationId: room.id, title: room.title, kind, revision: room.revision, project,
      })
    }
  }
  return people
}

/** Reading this list never performs the initial trust or rotates a pinned key.
 * Recompute every digest from the public key before projecting any status. */
async function inspect(client: SyncClient, target?: string) {
  const actor = client.session
  if (actor.locked || !actor.trusted) throw new UserError('请先解锁本机身份。')
  const state = await client.call<ChatState>('chat.state')
  const directory = contacts(actor, state)
  if (target !== undefined && !directory.has(target)) throw new UserError('对方不在当前好友或群成员中。')
  const ids = target ? [actor.accountId, target] : [...directory.keys()]
  const active = [...new Set(ids)]
  const keys = new Map<string, OfferedKey>()
  for (let i = 0; i < active.length; i += 256) {
    const accountIds = active.slice(i, i + 256)
    const reply = await client.call<{ keys: OfferedKey[] }>('auth.keys', { accountIds })
    for (const row of reply.keys) {
      if (row.retired || !accountIds.includes(row.accountId) || keys.has(row.accountId) ||
          !Number.isSafeInteger(row.identityVersion) || row.identityVersion < 1 ||
          !row.publicKey || digest(row.publicKey) !== row.fingerprint) {
        throw new UserError('身份资料有冲突，请刷新后重新核对。')
      }
      keys.set(row.accountId, row)
    }
  }
  if (client.session.token !== actor.token) throw new UserError('账号已切换，请重新核对。')
  const changes = new Map<string, ChatState['identityChanges'][number]>()
  for (const change of state.identityChanges) {
    if ((changes.get(change.accountId)?.identityVersion ?? 0) < change.identityVersion) {
      changes.set(change.accountId, change)
    }
  }
  function describe(accountId: string): Identity {
    const contact = directory.get(accountId)!
    const pinned = client.pinnedIdentity(accountId)
    const key = keys.get(accountId)
    if (!key) return { ...contact, identityVersion: 0, fingerprint: '', status: 'missing' }
    const { fingerprint, identityVersion } = key
    const last = changes.get(accountId)
    const matchesPin = same(pinned, key)
    let status: Status
    if (accountId === actor.accountId) {
      if (!matchesPin) throw new UserError('本机身份与服务记录不一致，请重新登录核对。')
      status = 'self'
    } else if ((pinned && !matchesPin && pinned.identityVersion >= identityVersion) ||
        (last && (last.identityVersion > identityVersion ||
          (last.identityVersion === identityVersion && last.fingerprint !== fingerprint)))) {
      status = 'conflict'
    } else if ((pinned && !matchesPin) || !key.verified) {
      status = 'review'
    } else if (identityVersion > 1 || (matchesPin &&
        same(client.getSecret<Stamp>(verifiedOnDevice, accountId), key))) {
      status = 'verified'
    } else {
      // First use of a version-1 identity is distinct from manual verification.
      status = 'initial'
    }
    const previous = pinned && pinned.identityVersion < identityVersion ? pinned :
      last?.oldFingerprint && last.identityVersion === identityVersion
        ? { identityVersion: identityVersion - 1, fingerprint: last.oldFingerprint } : undefined
    return {
      ...contact, fingerprint, identityVersion, status,
      ...(previous && { previous }), ...(last && { changedAt: last.at }),
    }
  }
  const self = describe(actor.accountId)
  if (self.status !== 'self') throw new UserError('未取得本人的身份资料，请稍后重试。')
  const peers = active.filter(id => id !== self.accountId).map(describe)
  const priority = (entry: Identity) => entry.status === 'conflict' ? 0 :
    entry.status === 'review' ? 1 : entry.renewals.length ? 2 : 3
  peers.sort((a, b) => priority(a) - priority(b) || a.username.localeCompare(b.username, 'zh-CN'))
  return { self, peers }
}

export async function identity(client: SyncClient, action: string, input: Input) {
  if (action === 'identity.list') {
    const id = input.accountId
    if (id !== undefined && (typeof id !== 'string' || !id)) throw new UserError('请提供准确的账号编号。')
    return inspect(client, id)
  }
  if (action !== 'identity.verify' && action !== 'identity.renew') throw new UserError('不支持的身份操作。')
  const { accountId, identityVersion, confirmed, conversationId, revision, memoryHistory } = input
  if (confirmed !== true || typeof accountId !== 'string' || !accountId ||
      typeof input.fingerprint !== 'string' || !Number.isSafeInteger(identityVersion)) {
    throw new UserError('请先核实准确的账号、身份版本和完整指纹。')
  }
  const fingerprint = input.fingerprint.replace(/\s/g, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new UserError('请提供完整的 64 位十六进制指纹。')
  const { self, peers } = await inspect(client, accountId)
  const target = accountId === self.accountId ? self : peers.find(p => p.accountId === accountId)
  if (!target || target.status === 'conflict' || target.status === 'missing' ||
      target.identityVersion !== identityVersion || target.fingerprint !== fingerprint) {
    throw new UserError('身份版本或指纹不符，请通过其他可信渠道重新核对。')
  }
  if (action === 'identity.verify') {
    if (target === self) throw new UserError('本人身份由本机密钥核对。')
    await client.verifyIdentity(accountId, target.identityVersion, fingerprint)
    client.setSecret(verifiedOnDevice, accountId, { identityVersion, fingerprint })
    return { ok: true }
  }
  const room = target.renewals.find(row => row.conversationId === conversationId)
  if (!room || room.revision !== revision || !['self', 'verified'].includes(target.status)) {
    throw new UserError('当前会话、身份核验或成员关系已变化，请重新查看。')
  }
  if (room.project && memoryHistory !== true) throw new UserError('请单独确认本群的记忆与历次修订授权。')
  // Renew only the selected audience. There is no implicit send, rebinding
  // of prior grants, member invitation, or release of the previous history.
  try {
    await client.call('chat.renewMember', {
      conversationId, revision, accountId, identityVersion, confirmed: true,
      ...(room.project && { memoryHistory: true }),
    })
  } catch (error) {
    if (target === self && error instanceof Error && error.message === 'CHAT_IDENTITY_UNVERIFIED') {
      throw new UserError('请先让群内其他成员核实你的新指纹，再恢复群主身份。')
    }
    throw error
  }
  return { ok: true }
}
