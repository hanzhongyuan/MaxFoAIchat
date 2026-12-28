import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { handleAuth, type Session } from '../src/cloud/auth/index.ts'
import { handleControl } from '../src/cloud/control/index.ts'
import { objects, type CloudFile } from '../src/cloud/files/bindings.ts'
import { decryptMessage, encryptMessage, identityPublic, newIdentity } from '../src/app/sync/envelope.ts'
import type { PlainMessage } from '../src/app/sync/types.ts'
import {
  canReadGroupMemory, canReadMessage, chatMembership, getConversation, handleChat, identityAudience, isMember,
  type AgentLink, type ChatAgent, type ChatMessage, type ChatPage, type ChatRequest, type ChatState,
  type Collaboration, type ConversationView,
} from '../src/cloud/chat/index.ts'

type Data = Record<string, unknown>
const encryptedSample = () => randomBytes(48).toString('base64url')

async function fixture(names = ['alice', 'bob']) {
  const store = new SqliteStore()
  const users: (Session & { token: string })[] = []
  const passwords = new Map<string, string>()
  for (const username of names) {
    const password = randomUUID()
    const registration = await handleAuth(store, 'auth.register', {
      username, password, deviceId: randomUUID(),
    }) as Session & { token: string }
    users.push(registration)
    passwords.set(registration.accountId, password)
  }
  const [a, b, c] = users
  const events: string[][] = []
  const call = <T = unknown>(user: Session, action: string, input: Data = {}) =>
    handleChat(store, 'chat.' + action, input, user, ids => events.push(ids)) as T
  const state = (user: Session) => call<ChatState>(user, 'state')
  const friends = (one: Session, two: Session) => {
    const request = call<ChatRequest>(one, 'request', { username: two.username })
    return call<ChatRequest>(two, 'respond', { requestId: request.id, accept: true })
  }
  const create = (user: Session, kind: string, props: Data = {}) =>
    call<ConversationView>(user, 'create', { kind, title: '同名会话', ...props })
  const agent = (who: Session, name: string, shared = false) =>
    call<ChatAgent>(who, 'createAgent', { name, role: '翻译', shared })
  const send = (who: Session, room: ConversationView, extra: Data = {}) =>
    call<ChatMessage>(who, 'send', {
      conversationId: room.id, revision: room.revision, clientId: randomUUID(),
      ciphertext: encryptedSample(), ...extra,
    })
  const page = (who: Session, room: ConversationView, extra: Data = {}) =>
    call<ChatPage>(who, 'messages', { conversationId: room.id, ...extra })
  const read = (who: Session, room: ConversationView, seq: number) =>
    call<ConversationView>(who, 'read', { conversationId: room.id, seq })
  return { a, b, c, store, events, call, state, friends, create, agent, send, page, read, passwords }
}

test('P04, P27 · exact account requests, two-sided consent, directory and sender isolation', async t => {
  const { a, b, c, call, state, create, store, send, agent, events } = await fixture(['alice', 'bob', 'charlie'])
  t.after(() => store.close())
  const bot = agent(b, '晓衡', true)
  agent(b, '未分享')
  assert.throws(() => call(a, 'request', { username: 'bo' }), /NOT_FOUND/)
  assert.throws(() => create(a, 'direct', { memberIds: [b.accountId] }), /FORBIDDEN/)
  const req = call<ChatRequest>(a, 'request', { username: 'bob' })
  assert.equal(call<ChatRequest>(a, 'request', { username: 'bob' }).id, req.id)
  assert.equal(state(b).requests.length, 1)
  assert.deepEqual(state(a).agents, [])
  assert.throws(() => call(c, 'respond', { requestId: req.id, accept: true }), /FORBIDDEN/)
  assert.throws(() => call(a, 'respond', { requestId: req.id, accept: true }), /FORBIDDEN/)
  call(b, 'respond', { requestId: req.id, accept: true })
  call(b, 'respond', { requestId: req.id, accept: true })
  assert.deepEqual(state(a).agents.map(a => a.id), [bot.id])
  assert.deepEqual(state(b).friends, [{ accountId: a.accountId, username: 'alice' }])
  assert.deepEqual(state(c).agents, [])
  assert.throws(() => create(a, 'ai', { agentIds: [bot.id] }), /FORBIDDEN/)
  const dm = create(a, 'direct', { memberIds: [b.accountId] })
  assert.equal(dm.title, b.username)
  const reverse = create(b, 'direct', { memberIds: [a.accountId] })
  assert.equal(reverse.id, dm.id)
  assert.equal(reverse.title, a.username)
  assert.throws(() => send(c, dm), /FORBIDDEN/)
  assert.throws(() => send(a, dm, { agentId: bot.id }), /FORBIDDEN/)
  assert.throws(() => send(a, dm, { plaintext: '禁止明文' }), /CIPHERTEXT_REQUIRED/)
  const row = send(a, dm, { senderId: b.accountId, seq: 50, createdAt: 1 })
  assert.equal(row.senderId, a.accountId)
  assert.equal(row.seq, 1)
  assert.notEqual(row.createdAt, 1)
  assert.deepEqual(new Set(events.at(-1)), new Set([a.accountId, b.accountId]))
  assert.deepEqual(state(c).conversations, [])
  assert.throws(() => call({ ...a, trusted: false }, 'messages', { conversationId: dm.id }), /FORBIDDEN/)
})

test('P14, P16, P32 · same client request has one receipt, account read is independent of device delivery', async t => {
  const { a, b, store, call, friends, create, send, page, read, state, events } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const dm = create(a, 'direct', { memberIds: [b.accountId] })
  const request = { clientId: randomUUID(), ciphertext: encryptedSample() }
  const first = send(a, dm, request)
  const count = events.length
  assert.deepEqual(send(a, dm, request), first)
  assert.equal(events.length, count)
  const lookup = { conversationId: dm.id, clientId: request.clientId }
  assert.deepEqual(call(a, 'receipt', lookup), first)
  assert.equal(call(b, 'receipt', lookup), null)
  assert.throws(() => send(a, dm, { clientId: request.clientId }), /CONFLICT/)
  assert.equal(send(a, dm, { ciphertext: request.ciphertext }).seq, 2)
  const third = send(b, dm, { replyTo: first.id })
  assert.equal(send(a, dm).seq, 4)
  const p1 = page(b, dm, { limit: 2 })
  assert.equal(p1.hasMore, true)
  const p2 = page(b, dm, { after: p1.next })
  assert.equal(p2.hasMore, false)
  assert.equal(p2.messages[0].id, third.id)
  assert.equal(p2.messages[0].replyTo, first.id)
  assert.equal(p2.next, 4)
  assert.equal(state(b).conversations[0].unread, 3)
  const b2 = { ...b, deviceId: randomUUID() }
  const delivery = (who: Session, seq: number) =>
    call<{received:number}>(who, 'received', { conversationId: dm.id, seq }).received
  assert.equal(delivery(b, 4), 4)
  assert.equal(delivery(b2, 1), 1)
  assert.equal(read(b2, dm, 3).unread, 1)
  assert.equal(read(b, dm, 1).readSeq, 3)
  assert.equal(read(b, dm, 4).unread, 0)
  assert.equal(delivery(b2, 0), 1)
  assert.throws(() => read(b, dm, 5), /INVALID_INPUT/)
  assert.equal(state(a).conversations[0].unread, 1)
  const other = create(a, 'group', { memberIds: [b.accountId] })
  assert.throws(() => send(a, other, request), /MESSAGE_CONFLICT/)
  assert.equal(call(a, 'receipt', { ...lookup, conversationId: other.id }), null)
  assert.equal(page(b, other).next, 0)
})

test('P07, P28 · distinct managers, no third level, independent unread counts and per-account archive', async t => {
  const { a, b, store, call, friends, create, send, read, state, agent } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const bot = agent(a, '小程')
  const opts = { memberIds: [b.accountId], agentIds: [bot.id], requestId: randomUUID() }
  const big = create(a, 'project', opts)
  assert.equal(create(a, 'project', opts).id, big.id)
  assert.throws(() => create(a, 'project', { ...opts, title: '另一个项目' }), /CONFLICT/)
  const first = create(a, 'task', { parentId: big.id, memberIds: [b.accountId] })
  const second = create(a, 'task', { parentId: big.id, memberIds: [b.accountId] })
  assert.equal(new Set([first.managerId, second.managerId, big.managerId, bot.id]).size, 4)
  assert.throws(() => create(a, 'task', { parentId: first.id }), /FORBIDDEN/)
  assert.throws(() => create(b, 'task', { parentId: big.id }), /FORBIDDEN/)
  assert.throws(() => create(a, 'group', { agentIds: [bot.id] }), /FORBIDDEN/)
  assert.throws(() => send(b, big, { agentId: bot.id }), /FORBIDDEN/)
  assert.throws(() => send(a, big, { agentId: first.managerId }), /FORBIDDEN/)
  send(a, big)
  send(a, first, { agentId: first.managerId })
  send(a, second)
  const project = () => state(b).conversations.find(x => x.id === big.id)!
  assert.equal(project().unread, 1)
  assert.equal(project().unreadSubgroups, 2)
  read(b, first, 1)
  assert.equal(project().unreadSubgroups, 1)
  call(b, 'archive', { conversationId: big.id, archived: true })
  assert.equal(project().archived, true)
  assert.equal(state(a).conversations.find(x => x.id === big.id)?.archived, false)
  send(a, second)
  assert.equal(project().archived, false)
  assert.equal(project().unread, 1)
})

test('P11, P33, P37 · joined scope has independent cursors, source history and membership revocation', async t => {
  const { a, b, store, call, friends, create, send, page, state } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const big = create(a, 'project')
  const room = create(a, 'task', { parentId: big.id })
  const prior = send(a, room)
  const invite = { accountId: b.accountId, conversationId: room.id }
  assert.throws(() => call(a, 'invite', invite), /HISTORY_REQUIRED/)
  const joined = call<ConversationView>(a, 'invite', { ...invite, memoryHistory: true })
  const session = state(b).conversations[0]
  assert.equal(session.lastSeq, 0)
  assert.equal(page(b, room).next, 0)
  assert.equal(isMember(store, big.id, b.accountId), false)
  assert.equal(canReadMessage(store, room.id, b.accountId, prior.id), false)
  assert.equal(canReadGroupMemory(store, room.id, b.accountId, joined.revision), true)
  assert.throws(() => send(a, room), /REVISION_STALE/)
  assert.throws(() => send(b, joined, { replyTo: prior.id }), /FORBIDDEN/)
  const next = send(a, joined, { replyTo: prior.id })
  assert.equal(page(b, room).messages[0].replyTo, undefined)
  assert.equal(page(b, room).messages[0].seq, 1)
  assert.equal(canReadMessage(store, room.id, b.accountId, next.id), true)
  const removed = call<ConversationView>(a, 'remove', { ...invite, revision: joined.revision })
  assert.throws(() => page(b, room), /FORBIDDEN/)
  assert.equal(canReadGroupMemory(store, room.id, b.accountId, joined.revision), false)
  call(a, 'invite', { ...invite, revision: removed.revision, memoryHistory: true })
  assert.equal(page(b, room).next, 0)
  assert.throws(() => page(b, room, { membershipId: session.membershipId }), /MEMBERSHIP_STALE/)
  assert.notEqual(chatMembership(store, room.id, b.accountId)?.membershipId, session.membershipId)
})

test('P11, P27, P31 · mutual agent chat alone never grants work, billing or old source access', async t => {
  const { a, b, c, store, call, friends, create, send, page, agent, state } = await fixture(['alice', 'bob', 'carol'])
  t.after(() => store.close())
  friends(a, b)
  friends(a, c)
  const local = agent(a, '小程', true)
  const remote = agent(b, '晓衡', true)
  const peer = { agentIds: [local.id, remote.id] }
  const link = call<AgentLink>(a, 'requestAgent', { fromAgentId: local.id, toAgentId: remote.id })
  assert.throws(() => create(a, 'agent', peer), /FORBIDDEN/)
  call(b, 'respondAgent', { linkId: link.id, accept: true })
  const thread = create(a, 'agent', peer)
  assert.equal(state(a).agents.find(card => card.id === remote.id)?.canChat, false)
  assert.throws(() => send(a, thread), /FORBIDDEN/)
  send(a, thread, { agentId: local.id })
  assert.equal(page(b, thread).next, 1)
  assert.throws(() => create(a, 'project', { agentIds: [remote.id] }), /FORBIDDEN/)
  const big = create(a, 'project')
  const sub = create(a, 'task', { parentId: big.id })
  const old = send(a, sub)
  const grant = call<Collaboration>(a, 'requestCollaboration', {
    conversationId: sub.id, taskId: 'translate', materialVersion: 'annual-v1', modelId: 'local',
    agentId: remote.id, payerId: c.accountId, expiresAt: Date.now() + 60000,
  })
  const ref = { id: grant.id }
  const allow = (who: Session, approvals: Data) => call(who, 'authorize', { ...ref, approvals })
  assert.throws(() => allow(a, { cooperate: true }), /FORBIDDEN/)
  allow(a, { materials: true, invite: true })
  allow(b, { cooperate: true })
  assert.throws(() => call(a, 'activate', ref), /APPROVAL_REQUIRED/)
  allow(a, { memoryHistory: true })
  assert.throws(() => call(a, 'activate', ref), /APPROVAL_REQUIRED/)
  allow(c, { payment: true })
  assert.throws(() => call(b, 'activate', ref), /FORBIDDEN/)
  call(a, 'activate', ref)
  call(a, 'activate', ref)
  assert.equal(isMember(store, big.id, b.accountId), false)
  assert.equal(isMember(store, sub.id, c.accountId), false)
  assert.equal(canReadMessage(store, sub.id, b.accountId, old.id), false)
  const task = state(b).conversations.find(x => x.id === sub.id)!
  assert.equal(task.asAgentId, remote.id)
  assert.equal(canReadGroupMemory(store, sub.id, b.accountId, task.revision), true)
  assert.throws(() => send(b, task), /FORBIDDEN/)
  send(b, task, { agentId: remote.id })
  assert.equal(getConversation(store, sub.id)?.lastSeq, 2)
  call(a, 'finish', ref)
  assert.equal(canReadGroupMemory(store, sub.id, b.accountId, task.revision), false)
  assert.throws(() => page(b, sub), /FORBIDDEN/)
  assert.throws(() => call(a, 'activate', ref), /STALE/)
  assert.equal(page(a, sub).next, 2)
  assert.equal(page(b, thread).next, 1)
  call(a, 'revokeAgent', { linkId: link.id })
  assert.throws(() => page(b, thread), /FORBIDDEN/)
})

test('P15, P33 · a private archive and a forwarded summary cannot become a fresh instruction', async t => {
  const { a, b, call, store, friends, create, send, page, agent } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const bot = agent(a, '小程')
  const personal = create(a, 'ai', { agentIds: [bot.id] })
  const copy = {
    conversationId: personal.id, clientId: randomUUID(), agentId: bot.id, ciphertext: encryptedSample(),
  }
  const original = call<ChatMessage>(a, 'archiveHistory', copy)
  assert.deepEqual(call(a, 'archiveHistory', copy), original)
  assert.equal(original.mode, 'history')
  const group = create(a, 'group', { memberIds: [b.accountId] })
  assert.throws(() => call(a, 'archiveHistory', { ...copy, conversationId: group.id }), /FORBIDDEN/)
  const forward = {
    conversationId: group.id, clientId: randomUUID(), ciphertext: encryptedSample(),
    sourceConversationId: personal.id, sourceMessageId: original.id, confirmDisclosure: true,
  }
  assert.throws(() => call(b, 'forward', forward), /FORBIDDEN/)
  call(a, 'forward', forward)
  call(a, 'forward', forward)
  const received = page(b, group)
  assert.equal(received.next, 1)
  assert.equal(received.messages[0].mode, 'forward')
  assert.equal(JSON.stringify(received).includes(original.id), false)
  assert.throws(() => page(b, personal), /FORBIDDEN/)
  const other = send(a, group)
  assert.equal(other.seq, 2)
})

test('P15 · account-only backup channel is stable, not actionable and absent from the room list', async t => {
  const { a, b, store, create, call, state, send, page } = await fixture()
  t.after(() => store.close())
  const archive = call<ConversationView>(a, 'private')
  assert.equal(call<ConversationView>({ ...a, deviceId: randomUUID() }, 'private').id, archive.id)
  assert.notEqual(call<ConversationView>(b, 'private').id, archive.id)
  assert.deepEqual(state(a).conversations, [])
  assert.throws(() => send(a, archive), /FORBIDDEN/)
  assert.throws(() => page(b, archive), /FORBIDDEN/)
  const args = { conversationId: archive.id, clientId: randomUUID(), ciphertext: encryptedSample() }
  const first = call<ChatMessage>(a, 'archiveHistory', args)
  assert.equal(call<ChatMessage>(a, 'archiveHistory', args).id, first.id)
  assert.equal(page(a, archive).next, 1)
  assert.equal(state(a).conversations.length, 0)
  assert.throws(() => create(a, 'task', { parentId: archive.id }), /FORBIDDEN/)
})

test('P18, P32 · attachment binding and ordered message delivery commit atomically', async t => {
  const { a, b, store, friends, create, send, page } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const room = create(a, 'group', { memberIds: [b.accountId] })
  const file: CloudFile = {
    id: randomUUID(), owner: a.accountId, kind: 'attachment', conversationId: room.id,
    revision: room.revision, chunkSize: 10, hashes: [], size: 0, storage: 'db',
    createdAt: Date.now(), completedAt: Date.now(),
  }
  store.set(objects, file.id, file)
  assert.throws(() => send(b, room, { attachmentIds: [file.id] }), /BINDING_DENIED/)
  assert.throws(() => send(a, room, { attachmentIds: [file.id, randomUUID()] }), /BINDING_DENIED/)
  assert.equal(store.get<CloudFile>(objects, file.id)?.messageId, undefined)
  assert.equal(page(b, room).next, 0)
  assert.throws(() => send(a, room, { recipientIds: [a.accountId] }), /RECIPIENTS_STALE/)
  const details = {
    attachmentIds: [file.id], clientId: randomUUID(), ciphertext: encryptedSample(),
    expectedRevision: room.revision, recipientIds: [b.accountId, a.accountId],
  }
  const sent = send(a, room, details)
  assert.equal(sent.seq, 1)
  assert.equal(store.get<CloudFile>(objects, file.id)?.messageId, sent.id)
  assert.equal(send(a, room, details).id, sent.id)
  assert.throws(() => send(a, room, { ...details, attachmentIds: [] }), /CONFLICT/)
  assert.throws(() => send(a, room, { attachmentIds: [file.id] }), /BINDING_DENIED/)
  assert.equal(page(b, room).next, 1)
})

test('P11 · granting chat is independent of copying and revocation never reopens old history', async t => {
  const { a, b, c, store, friends, call, create, agent, send, page, state } = await fixture(['alice','bob','carol'])
  t.after(() => store.close())
  friends(a, b)
  friends(c, b)
  const shared = agent(b, '分享助手', true)
  const { id: agentId } = shared
  const card = (viewer: Session) => state(viewer).agents.find(a => a.id === agentId)
  assert.deepEqual(card(a), { ...shared, canChat:false })
  assert.deepEqual(card(b), shared)
  const grant = { accountId: a.accountId, agentId, mode: 'chat' }
  const firstOrder = { ...grant, allow: true, requestId: randomUUID() }
  call(b, 'grantAgent', firstOrder)
  assert.deepEqual(card(a), { ...shared, canChat:true })
  assert.deepEqual(card(c), { ...shared, canChat:false })
  assert.deepEqual(card(b), shared)
  const initial = create(a, 'ai', { agentIds: [agentId] })
  assert.equal(call<ConversationView>(b, 'room', { conversationId: initial.id }).asAgentId, agentId)
  assert.throws(() => call(a, 'copyAgent', { agentId }), /FORBIDDEN/)
  send(a, initial)
  send(b, initial, { agentId })
  assert.equal(page(a, initial).next, 2)
  call(b, 'grantAgent', { ...grant, allow: false })
  assert.equal(card(a)?.canChat, false)
  assert.equal(call<{allow:boolean}>(b, 'grantAgent', firstOrder).allow, false)
  assert.throws(() => page(a, initial), /FORBIDDEN/)
  call(b, 'grantAgent', { ...grant, allow: true })
  assert.throws(() => page(a, initial), /FORBIDDEN/)
  const second = create(a, 'ai', { agentIds: [agentId] })
  assert.notEqual(second.id, initial.id)
  call(b, 'grantAgent', { ...grant, mode: 'copy', allow: true })
  call(b, 'grantAgent', { ...grant, allow:false })
  assert.equal(card(a)?.canChat, false)
  const copied = call<ChatAgent>(a, 'copyAgent', { agentId })
  assert.notEqual(copied.id, agentId)
  assert.equal(copied.ownerId, a.accountId)
  assert.equal(copied.shared, false)
})

test('P05 · a new identity requires independent verification and cannot inherit earlier scopes', async t => {
  const { a, b, store, call, friends, create, agent, send, page, state, passwords } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const helper = agent(a, '晓衡', true)
  const grant = { accountId: b.accountId, agentId: helper.id, allow: true, mode: 'chat' }
  call(a, 'grantAgent', grant)
  const thread = create(b, 'ai', { agentIds: [helper.id] })
  const project = create(a, 'project', { memberIds: [b.accountId] })
  const direct = create(a, 'direct', { memberIds: [b.accountId] })
  const unaffected = create(a, 'group')
  const stale = (user: Session, room: ConversationView) =>
    state(user).conversations.find(item => item.id === room.id)?.staleMemberIds
  assert.equal(stale(a, project), undefined)
  const earlier = send(a, project)
  const personal = create(b, 'ai', { agentIds: [agent(b, '旧助手').id] })
  send(b, personal)
  const archive = call<ConversationView>(b, 'private')
  call(b, 'archiveHistory', { conversationId: archive.id, clientId: randomUUID(), ciphertext: encryptedSample() })
  const changed = await handleAuth(store, 'auth.rebuildIdentity', {
    password: passwords.get(b.accountId), expectedIdentityVersion: 1, publicKey: 'test-new-public-key',
    confirmed: true,
  }, b.token) as Session
  const change = state(a).identityChanges.find(event => event.accountId === b.accountId)!
  assert.deepEqual(stale(a, project), [b.accountId])
  assert.deepEqual(stale(a, direct), [b.accountId])
  assert.deepEqual(stale(changed, direct), [b.accountId])
  assert.equal(stale(a, unaffected), undefined)
  assert.equal(stale(changed, personal), undefined)
  assert.equal(stale(a, thread), undefined)
  for (const room of [personal, archive]) {
    const newPage = page(changed, room)
    assert.equal(newPage.next, 0)
    assert.notEqual(newPage.membershipId, room.membershipId)
    assert.equal(page(changed, room).membershipId, newPage.membershipId)
    assert.equal(newPage.revision, 2)
    assert.throws(() => page(changed, room, { membershipId: room.membershipId }), /MEMBERSHIP_STALE/)
  }
  assert.deepEqual(new Set(identityAudience(store, b.accountId)), new Set([a.accountId, b.accountId]))
  assert.equal(change.identityVersion, 2)
  assert.equal(canReadGroupMemory(store, project.id, b.accountId, 1), false)
  assert.equal(canReadMessage(store, project.id, b.accountId, earlier.id), false)
  assert.throws(() => send(a, project), /IDENTITY_STALE/)
  assert.throws(() => page(changed, thread), /FORBIDDEN/)
  assert.equal(state(changed).agents.find(card => card.id===helper.id)?.canChat,false)
  assert.throws(() => call(a, 'grantAgent', grant), /IDENTITY_UNVERIFIED/)
  const renew = {
    accountId: b.accountId, conversationId: project.id, identityVersion: 2,
    revision: project.revision, confirmed: true, memoryHistory: true,
  }
  assert.throws(() => call(a, 'renewMember', renew), /IDENTITY_UNVERIFIED/)
  await handleAuth(store, 'auth.verifyIdentity', {
    accountId: b.accountId, identityVersion: 2, fingerprint: change.fingerprint,
  }, a.token)
  assert.throws(() => create(changed, 'ai', { agentIds: [helper.id] }), /FORBIDDEN/)
  const renewed = call<ConversationView>(a, 'renewMember', renew)
  assert.equal(renewed.revision, 2)
  assert.equal(stale(a, project), undefined)
  assert.deepEqual(stale(a, direct), [b.accountId])
  call(a, 'renewMember', { ...renew, conversationId: direct.id })
  assert.equal(stale(a, direct), undefined)
  assert.equal(page(changed, project).next, 0)
  assert.throws(() => send(a, renewed), /ENVELOPE_UNVERIFIED/)
  call(a, 'grantAgent', grant)
  assert.notEqual(create(changed, 'ai', { agentIds: [helper.id] }).id, thread.id)
})

test('P27 · only signed ciphertext for the exact current room audience is accepted', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const registration = async (username: string) => {
    const secret = newIdentity()
    const publicKey = identityPublic(secret)
    const user = await handleAuth(store, 'auth.register', {
      username, password: randomUUID(), deviceId: randomUUID(), publicKey,
    }) as Session
    return { secret, user, key: { accountId: user.accountId, identityVersion: 1, publicKey } }
  }
  const a = await registration('alice')
  const b = await registration('bob')
  const call = (who: Session, action: string, input: Data) => handleChat(store, 'chat.' + action, input, who)
  const { id: requestId } = call(a.user, 'request', { username: 'bob' }) as ChatRequest
  call(b.user, 'respond', { requestId, accept: true })
  const room = call(a.user, 'create', { kind: 'direct', memberIds: [b.key.accountId] }) as ConversationView
  const draft: PlainMessage = {
    id: randomUUID(), senderId: a.user.accountId, senderName: 'alice', conversationId: room.id,
    mode: 'message', revision: room.revision, seq: 0, clientId: randomUUID(),
    status: 'queued', authoredAt: Date.now(), createdAt: Date.now(), text: '保密材料',
  }
  const send = (ciphertext: string, clientId = draft.clientId) => call(a.user, 'send', {
    clientId, ciphertext, conversationId: room.id, revision: room.revision, recipientIds: room.memberIds,
  })
  const wrongAudience = encryptMessage(draft, a.secret, [a.key])
  assert.throws(() => send(wrongAudience), /ENVELOPE_UNVERIFIED/)
  const wrongRev = encryptMessage(draft, a.secret, [a.key, { ...b.key, identityVersion: 2 }])
  assert.throws(() => send(wrongRev), /ENVELOPE_UNVERIFIED/)
  const ciphertext = encryptMessage(draft, a.secret, [a.key, b.key])
  assert.throws(() => send(ciphertext, randomUUID()), /ENVELOPE_UNVERIFIED/)
  const sent = send(ciphertext) as ChatMessage
  assert.equal(sent.seq, 1)
  const received = call(b.user, 'messages', { conversationId: room.id }) as ChatPage
  assert.equal(received.next, 1)
  assert.equal(decryptMessage(received.messages[0], b.secret, b.key, a.key).text, draft.text)
  assert.equal(JSON.stringify(received).includes(draft.text), false)
})

test('P07 · a failed manager or room binding rolls back the entire creation and request id', async t => {
  const { a, store, create, state, events } = await fixture(['alice'])
  t.after(() => store.close())
  const write = store.set.bind(store)
  const opts = { requestId: randomUUID() }
  store.set = (bucket, key, value) => {
    if (bucket === 'chat.rooms') throw new Error('simulated binding failure')
    write(bucket, key, value)
  }
  assert.throws(() => create(a, 'project', opts), /binding failure/)
  store.set = write
  assert.deepEqual(state(a).conversations, [])
  assert.equal(store.list('chat.agents').length, 0)
  assert.equal(events.length, 0)
  const project = create(a, 'project', opts)
  assert.equal(create(a, 'project', opts).managerId, project.managerId)
  assert.equal(store.list('chat.agents').length, 1)
})

test('P28, P33 · a pinned announcement cannot disclose an earlier message to new members', async t => {
  const { a, b, store, friends, create, call, send, state } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const group = create(a, 'group')
  const earlier = send(a, group)
  const ref = { conversationId: group.id }
  call(a, 'announce', { ...ref, messageId: earlier.id })
  assert.equal(state(a).conversations[0].announcementId, earlier.id)
  const next = call<ConversationView>(a, 'invite', { ...ref, accountId: b.accountId })
  assert.equal(state(b).conversations[0].announcementId, undefined)
  const publish = { ...ref, revision: next.revision, messageId: send(a, next).id }
  assert.throws(() => call(b, 'announce', publish), /FORBIDDEN/)
  call(a, 'announce', publish)
  assert.equal(state(b).conversations[0].announcementId, publish.messageId)
  call(a, 'announce', { ...publish, messageId: null })
  assert.equal(state(b).conversations[0].announcementId, undefined)
})

test('P02, P12 · partner work requires the active lease and only one reply can be committed', async t => {
  const { a, b, store, friends, call, agent, create, send, state } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const bot = agent(b, '核对', true)
  call(b, 'grantAgent', { accountId: a.accountId, agentId: bot.id, mode: 'chat', allow: true })
  const room = create(a, 'ai', { agentIds: [bot.id] })
  const received = state(b).conversations[0]
  const req = send(a, room)
  const input = {
    conversationId: room.id, revision: room.revision, membershipId: received.membershipId,
    messageId: req.id, agentId: bot.id, fence: 1,
  }
  assert.throws(() => call(b, 'claimPartner', input), /LEASE_STALE/)
  handleControl(store, 'control.acquire', {
    agentId: bot.id, expectedFence: 0, requestId: randomUUID(), confirmed: true,
  }, b)
  assert.deepEqual(call(b, 'claimPartner', input), { claimed: true })
  assert.deepEqual(call(b, 'claimPartner', input), { claimed: false })
  assert.deepEqual(call(b, 'checkPartner', input), { valid: true })
  assert.deepEqual(call({ ...b, deviceId: randomUUID() }, 'checkPartner', input), { valid: false })
  const reply = { replyTo: req.id, agentId: bot.id, clientId: randomUUID(), ciphertext: encryptedSample() }
  const answer = send(b, received, reply)
  assert.equal(send(b, received, reply).id, answer.id)
  assert.throws(() => send(b, received, { ...reply, clientId: randomUUID() }), /PARTNER_STALE/)
  assert.deepEqual(call(b, 'checkPartner', input), { valid: false })
  const second = send(a, room)
  const another = { ...input, messageId: second.id }
  assert.deepEqual(call(b, 'claimPartner', another), { claimed: true })
  handleControl(store, 'control.revokeLease', {
    agentId: bot.id, expectedFence: 1, requestId: randomUUID(),
  }, b)
  assert.deepEqual(call(b, 'checkPartner', another), { valid: false })
  assert.throws(() => send(b, received, { replyTo: second.id, agentId: bot.id }), /LEASE_STALE/)
})

test('P02 · even same-owner peer agents cannot loop on an automated reply', async t => {
  const { a, store, agent, create, send, call } = await fixture(['alice'])
  t.after(() => store.close())
  const from = agent(a, '写作')
  const to = agent(a, '校对')
  call(a, 'requestAgent', { fromAgentId: from.id, toAgentId: to.id })
  const room = create(a, 'agent', { agentIds: [from.id, to.id] })
  for (const bot of [from, to]) {
    handleControl(store, 'control.acquire', {
      agentId: bot.id, expectedFence: 0, requestId: randomUUID(), confirmed: true,
    }, a)
  }
  const message = send(a, room, { agentId: from.id })
  const claim = (agentId: string, messageId: string) => call(a, 'claimPartner', {
    conversationId: room.id, revision: room.revision, membershipId: room.membershipId, agentId, messageId, fence: 1,
  })
  assert.throws(() => claim(from.id, message.id), /PARTNER_FORBIDDEN/)
  assert.deepEqual(claim(to.id, message.id), { claimed: true })
  const reply = send(a, room, { agentId: to.id, replyTo: message.id })
  assert.throws(() => claim(from.id, reply.id), /PARTNER_FORBIDDEN/)
})

test('P11, P13, P31 · exact collaboration terms, one claim per delegated task and a parent pause fence', async t => {
  const { a, b, store, friends, call, agent, create, send, state } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const bot = agent(b, '翻译', true)
  const project = create(a, 'project')
  const task = create(a, 'task', { parentId: project.id })
  const terms = {
    conversationId: task.id, taskId: 'monthly', agentId: bot.id, modelId: 'demo',
    payerId: b.accountId, materialVersion: 'report-2',
  }
  const grant = call<Collaboration>(a, 'requestCollaboration', { ...terms, expiresAt: Date.now() + 60000 })
  call(a, 'authorize', { id: grant.id, approvals: { materials: true, memoryHistory: true, invite: true } })
  call(b, 'authorize', { id: grant.id, approvals: { cooperate: true, payment: true } })
  call(a, 'activate', { id: grant.id })
  const room = state(b).conversations[0]
  const message = send(a, room)
  const input = {
    ...terms, grantId: grant.id, revision: room.revision, membershipId: room.membershipId,
    messageId: message.id, fence: 1,
  }
  handleControl(store, 'control.acquire', {
    agentId: bot.id, expectedFence: 0, requestId: randomUUID(), confirmed: true,
  }, b)
  for (const field of ['taskId', 'modelId', 'payerId', 'materialVersion']) {
    assert.throws(() => call(b, 'claimPartner', { ...input, [field]: 'other' }), /GRANT_STALE/)
  }
  assert.deepEqual(call(b, 'claimPartner', input), { claimed: true })
  assert.deepEqual(call(b, 'claimPartner', { ...input, messageId: send(a, room).id }), { claimed: false })
  assert.deepEqual(call(b, 'checkPartner', input), { valid: true })
  const pauseId = randomUUID()
  handleControl(store, 'control.pause', { projectId: project.id, expectedRevision: 0, requestId: pauseId }, a)
  assert.deepEqual(call(b, 'checkPartner', input), { valid: false })
  assert.throws(() => send(b, room, { agentId: bot.id, replyTo: message.id }), /PROJECT_BLOCKED/)
  handleControl(store, 'control.withdrawPause', {
    projectId: project.id, expectedRevision: 1, requestId: randomUUID(), pauseId,
  }, a)
  assert.deepEqual(call(b, 'checkPartner', input), { valid: false })
})

test('P11, P31 · the owner can verify the original active partner after another partner leaves', async t => {
  const { a, b, c, store, events, friends, call, agent, create, send, state } = await fixture(['alice', 'bob', 'cat'])
  t.after(() => store.close())
  const project = create(a, 'project')
  const task = create(a, 'task', { parentId: project.id })
  const current = (user: Session) => state(user).conversations.find(room => room.id === task.id)!
  const expiresAt = Date.now() + 60_000
  const enroll = (person: Session) => {
    friends(a, person)
    const bot = agent(person, '翻译', true)
    const terms = {
      conversationId: task.id, taskId: randomUUID(), agentId: bot.id, modelId: 'demo',
      payerId: person.accountId, materialVersion: 'report-2',
    }
    const grant = call<Collaboration>(a, 'requestCollaboration', { ...terms, revision: current(a).revision, expiresAt })
    call(a, 'authorize', { id: grant.id, approvals: { materials: true, memoryHistory: true, invite: true } })
    call(person, 'authorize', { id: grant.id, approvals: { cooperate: true, payment: true } })
    call(a, 'activate', { id: grant.id })
    handleControl(store, 'control.acquire', {
      agentId: bot.id, expectedFence: 0, requestId: randomUUID(), confirmed: true,
    }, person)
    return { ...terms, grantId: grant.id }
  }
  const one = enroll(b)
  const two = enroll(c)
  const room = current(a)
  const deliver = (person: Session, terms: ReturnType<typeof enroll>) => {
    const { agentId, grantId } = terms
    const messageId = send(a, room).id
    const member = current(person)
    const input = { ...terms, messageId, membershipId: member.membershipId, revision: room.revision, fence: 1 }
    const unclaimed = send(person, member, { agentId, replyTo: messageId })
    const fields = {
      agentId, grantId, messageId, membershipId: room.membershipId, conversationId: task.id, revision: room.revision,
    }
    assert.deepEqual(call(a, 'partnerReceipt', { ...fields, replyId: unclaimed.id }), { valid: false })
    assert.deepEqual(call(person, 'claimPartner', input), { claimed: true })
    const replyId = send(person, member, { agentId, replyTo: messageId }).id
    assert.deepEqual(call(a, 'partnerReceipt', { ...fields, replyId: unclaimed.id }), { valid: false })
    return { ...fields, replyId }
  }
  const first = deliver(b, one)
  const second = deliver(c, two)
  const notices = events.length
  assert.deepEqual(call(a, 'partnerReceipt', first), { valid: true })
  assert.deepEqual(call(a, 'partnerReceipt', second), { valid: true })
  for (const key of ['agentId', 'grantId', 'messageId', 'replyId'] as const) {
    assert.deepEqual(call(a, 'partnerReceipt', { ...first, [key]: second[key] }), { valid: false })
  }
  assert.deepEqual(call(b, 'partnerReceipt', { ...first, membershipId: current(b).membershipId }), { valid: false })
  assert.deepEqual(call(a, 'partnerReceipt', { ...first, membershipId: undefined }), { valid: false })
  assert.deepEqual(call(a, 'partnerReceipt', { ...first, revision: undefined }), { valid: false })
  assert.equal(events.length, notices)
  handleControl(store, 'control.revokeLease', {
    agentId: two.agentId, expectedFence: 1, requestId: randomUUID(),
  }, c)
  assert.deepEqual(call(a, 'partnerReceipt', second), { valid: true })
  call(a, 'finish', { id: one.grantId })
  const revision = current(a).revision
  assert.equal(revision, room.revision + 1)
  assert.deepEqual(call(a, 'partnerReceipt', { ...first, revision }), { valid: false })
  assert.deepEqual(call(a, 'partnerReceipt', second), { valid: false })
  const updated = { ...second, revision }
  assert.deepEqual(call(a, 'partnerReceipt', updated), { valid: true })
  assert.deepEqual(handleChat(store, 'chat.partnerReceipt', updated, a, undefined, () => expiresAt), { valid: false })
  call(c, 'revoke', { id: two.grantId })
  assert.deepEqual(call(a, 'partnerReceipt', { ...second, revision: current(a).revision }), { valid: false })
})

test('P16, P28 · a delayed read across page boundaries counts only the visible suffix and never loads bodies', async t => {
  const { a, b, store, friends, create, send, read, call, state } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const group = create(a, 'project')
  for (let i = 0; i < 37; i++) send(a, group)
  const room = call<ConversationView>(a, 'invite', {
    conversationId: group.id, accountId: b.accountId, memoryHistory: true,
  })
  const incoming: boolean[] = []
  for (let i = 0; i < 345; i++) {
    const sender = i % 3 === 1 ? b : a
    send(sender, room, i % 3 === 2 ? { agentId: room.managerId } : {})
    incoming.push(sender !== b)
  }
  const get = store.get.bind(store)
  let blockReads = 0
  store.get = <T>(bucket: string, key: string) => {
    assert.equal(bucket.includes('chat.messages'), false)
    if (bucket.includes('chat.notices')) blockReads++
    return get<T>(bucket, key)
  }
  const view = state(b).conversations[0]
  assert.ok(!('noticeTail' in view))
  assert.equal(view.lastSeq, incoming.length)
  let max = 0
  for (const seq of [1, 90, 91, 92, 112, 219, 218, 220, 330, 344, 345]) {
    max = Math.max(seq, max)
    blockReads = 0
    const result = read(b, room, seq)
    assert.ok(blockReads <= 1)
    assert.equal(result.readSeq, max)
    assert.equal(result.unread, incoming.slice(max).filter(Boolean).length)
  }
  store.get = get
})

test('P11, P31 · standing collaboration never grants new materials, history or payment and remains revocable', async t => {
  const { a, b, store, friends, call, agent, create, page, state } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const bot = agent(b, '专题翻译', true)
  const project = create(a, 'project')
  const group = create(a, 'task', { parentId: project.id })
  const now = Date.now()
  const request = (job: string, more: Data = {}) =>
    call<Collaboration>(a, 'requestCollaboration', {
      conversationId: group.id, taskId: job, agentId: bot.id, materialVersion: job,
      modelId: 'demo', payerId: a.accountId, expiresAt: now + 60000,
      revision: state(a).conversations.find(c => c.id === group.id)!.revision,
      ...more,
    })
  const approve = (grant: Collaboration) => call(a, 'authorize', {
    id: grant.id, approvals: { payment: true, invite: true, materials: true, memoryHistory: true },
  })
  const standing = request('first', { duration: 'longTerm', expiresAt: now + 120000 })
  approve(standing)
  call(b, 'authorize', { id: standing.id, approvals: { cooperate: true } })
  call(a, 'activate', { id: standing.id })
  call(a, 'finish', { id: standing.id })
  assert.throws(() => page(b, group), /FORBIDDEN/)
  assert.equal(request('other-model', { modelId: 'alternative' }).approvals.cooperate, false)
  assert.equal(request('later', { expiresAt: now + 130000 }).approvals.cooperate, false)
  const second = request('second')
  assert.equal(second.standingId, standing.id)
  assert.deepEqual(second.approvals, {
    cooperate: true, payment: false, invite: false, materials: false, memoryHistory: false,
  })
  assert.throws(() => call(a, 'activate', { id: second.id }), /APPROVAL_REQUIRED/)
  approve(second)
  call(a, 'activate', { id: second.id })
  assert.equal(isMember(store, group.id, b.accountId, now + 59999), true)
  assert.equal(isMember(store, group.id, b.accountId, now + 60000), false)
  call(b, 'revoke', { id: standing.id })
  assert.equal(isMember(store, group.id, b.accountId), false)
  assert.equal(state(a).collaborations.find(row => row.id === second.id)?.status, 'revoked')
  assert.equal(request('third').approvals.cooperate, false)
})

test('Agent template metadata is validated, idempotent and copied without granting privileges', async t => {
  const { a, b, store, call, friends, create } = await fixture()
  t.after(() => store.close())
  friends(a, b)
  const input = { name: '翻译助手', role: '翻译', shared: true, templateId: 'english-v1', requestId: randomUUID() }
  const bot = call<ChatAgent>(a, 'createAgent', input)
  assert.equal(bot.templateId, 'english-v1')
  assert.equal(call<ChatAgent>(a, 'createAgent', input).id, bot.id)
  assert.throws(() => call(a, 'createAgent', { ...input, templateId: 'english-v2' }), /REQUEST_CONFLICT/)
  assert.throws(() => call(a, 'createAgent', { ...input, templateId: undefined }), /REQUEST_CONFLICT/)
  for (const templateId of ['', null, 1, '2invalid', ' Foo ', 'A', 'a/b', 'a_b', 'a'.repeat(49)]) {
    assert.throws(() => call(a, 'createAgent', { ...input, templateId }), /INVALID_INPUT/)
  }
  const label = call<ChatAgent>(a, 'createAgent', { name: '伪管理员', templateId: 'manager' })
  assert.equal(label.manager, undefined)
  const project = create(a, 'project', { agentIds: [label.id] })
  assert.notEqual(project.managerId, label.id)
  assert.throws(() => call(b, 'copyAgent', { agentId: bot.id }), /FORBIDDEN/)
  call(a, 'grantAgent', { agentId: bot.id, accountId: b.accountId, mode: 'copy', allow: true })
  const copy = call<ChatAgent>(b, 'copyAgent', { agentId: bot.id })
  assert.equal(copy.templateId, bot.templateId)
  assert.equal(copy.ownerId, b.accountId)
  assert.throws(() => call(b, 'copyAgent', { agentId: bot.id, templateId: 'manager' }), /INVALID_INPUT/)
})
