import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { installation } from '../src/host/config.ts'
import { identityNotices } from '../src/host/identity-notice.ts'
import { Session } from '../src/host/session.ts'

test('P05 · only a current human relationship exposes the latest identity change', async t => {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const client = new SyncClient({
    deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
  })
  t.after(() => { client.expire(); db.close() })
  const password = randomUUID()
  const { accountId, username } = await client.register('核对人', password)
  const me = { accountId, username }
  const peer = { accountId: randomUUID(), username: '成员' }
  const state = await client.refresh()
  const change = { accountId: peer.accountId, identityVersion: 3, at: 3, fingerprint: 'a'.repeat(64) }
  state.identityChanges = [
    change, { ...change, identityVersion: 2, at: 2 }, { ...change, accountId }, change,
  ]
  const room: ConversationView = {
    id: randomUUID(), title: '工作', kind: 'task', ownerId: peer.accountId, memberIds: [accountId, peer.accountId],
    members: [me, peer], agentIds: [], membershipId: randomUUID(), createdAt: 1, updatedAt: 1, revision: 1,
    lastSeq: 0, readSeq: 0, unread: 0, unreadSubgroups: 0, archived: false, staleMemberIds: [peer.accountId],
  }
  for (const altered of [
    { asAgentId: 'agent' }, { members: [me, { ...peer, asAgentId: 'agent' }] },
    { members: [{ ...me, asAgentId: 'agent' }, peer] }, { memberIds: [accountId] },
    { memberIds: [peer.accountId] }, { staleMemberIds: [accountId, peer.accountId] },
    { kind: 'ai' as const }, { kind: 'agent' as const }, { kind: 'direct' as const },
  ]) {
    assert.deepEqual(identityNotices(client, { ...state, conversations: [{ ...room, ...altered }] }), [])
  }
  const project = { ...room, id: randomUUID(), kind: 'project' as const }
  state.conversations = [room, project]
  const expected = { ...peer, identityVersion: 3, friend: false, groupIds: [room.id, project.id].sort() }
  assert.deepEqual(identityNotices(client, state), [expected])
  state.friends = [peer]
  assert.deepEqual(identityNotices(client, state), [{ ...expected, friend: true }])
  assert.equal(client.pinnedIdentity(peer.accountId), undefined)
  const locked = new SyncClient({
    deviceId: randomUUID(), masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore(),
  })
  t.after(() => locked.expire())
  // A second device without history access must not project an unlocked window's data.
  assert.equal((await locked.login(username, password)).locked, true)
  assert.deepEqual(identityNotices(locked, state), [])
})

test('P05 · host delivers notices to friends and group members, clears removed seats and renews separately', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-notice-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const windows = ['owner', 'peer', 'member', 'pending'].map(name =>
    new Session(installation(join(dir.path, name), 'embedded'), cloud))
  t.after(async () => {
    await Promise.all(windows.map(w => w.close()))
    db.close()
    dir.remove()
  })
  const [owner, peer, member, pending] = windows
  const password = randomUUID()
  const register = async (w: Session, username: string) => (await w.call('register', { username, password })).data.session!
  const state = async (w: Session) => (await w.call('state', {})).data
  const a = await register(owner, '群主')
  const b = await register(peer, '好友')
  const c = await register(member, '同群人')
  await register(pending, '申请人')
  for (const w of [peer, member]) {
    await w.call('friend.request', { username: a.username })
    const requestId = (await state(owner)).requests[0].id
    await owner.call('friend.respond', { requestId, accept: true })
  }
  await pending.call('friend.request', { username: b.username })
  const group = await owner.call('create', { kind: 'group', title: '讨论', memberIds: [b.accountId, c.accountId] })
  const conversationId = group.data.activeId!
  await owner.call('send', { conversationId, requestId: randomUUID(), text: '身份已变化，请核对指纹' })
  assert.deepEqual((await state(member)).identityNotices, [])
  await member.call('logout', {})
  const rebuilt = await peer.call('identity.rebuild', { password, confirmed: true })
  assert.deepEqual(rebuilt.data.identityNotices, [])
  assert.deepEqual((await state(pending)).identityNotices, [])
  const change = { accountId: b.accountId, username: b.username, identityVersion: 2, friend: true, groupIds: [conversationId] }
  assert.deepEqual((await state(owner)).identityNotices, [change])
  const back = await member.call('login', { username: c.username, password })
  assert.deepEqual(back.data.identityNotices, [{ ...change, friend: false }])
  assert.deepEqual((await state(member)).identityNotices, back.data.identityNotices)
  await owner.call('group.member', { conversationId, accountId: c.accountId, remove: true })
  assert.deepEqual((await state(member)).identityNotices, [])
  await assert.rejects(member.call('identity.list', { accountId: b.accountId }), /不在当前好友/)
  const directory = (await peer.call('identity.list', {})).result as { self: { fingerprint: string } }
  const proof = { accountId: b.accountId, identityVersion: 2, fingerprint: directory.self.fingerprint, confirmed: true }
  const checked = await owner.call('identity.verify', proof)
  assert.deepEqual(checked.data.identityNotices, [{ ...change, renewal: true }])
  const revision = checked.data.conversations.find(r => r.id === conversationId)!.revision
  const renewed = await owner.call('identity.renew', { ...proof, conversationId, revision })
  assert.deepEqual(renewed.data.identityNotices, [])
  await owner.call('group.member', { conversationId, accountId: b.accountId, remove: true })
  await peer.call('identity.rebuild', { password, confirmed: true })
  assert.deepEqual((await state(owner)).identityNotices, [{ ...change, identityVersion: 3, groupIds: [] }])
  assert.deepEqual((await state(member)).identityNotices, [])
})
