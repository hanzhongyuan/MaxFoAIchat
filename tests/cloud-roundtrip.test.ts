import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { Client } from 'pg'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, createCloudClient, createPostgresCloud, listenCloud, type Cloud } from '../src/cloud/index.ts'
import type { ChatMessage, ChatRequest, ConversationView } from '../src/cloud/chat/types.ts'
import type { ControlStatus, Manifest } from '../src/cloud/control/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function device(url: string) {
  const network = createCloudClient(url, { reconnectMaxMs: 50 })
  const client = new SyncClient({
    call: network.call, deviceId: randomUUID(), masterKey: randomBytes(32),
    openStore: () => new SqliteStore(),
  })
  return { network, client }
}

async function handoff(owner: SyncClient, peer: SyncClient, url: string, password: string, projectId: string) {
  const { client: next } = device(url)
  try {
    const login = await next.login(owner.session.username, password)
    assert.ok(login.locked && login.challenge)
    await owner.trustDevice(login.deviceId, login.challenge)
    assert.equal(await next.tryDeviceUnlock(), true)
    assert.equal(next.session.accountId, owner.session.accountId)
    assert.notEqual(next.session.deviceId, owner.session.deviceId)

    const preview = await next.call<ControlStatus>('control.status', { projectId })
    assert.ok('head' in preview && preview.head === null)
    const chunks = (actor: SyncClient, text: string) =>
      [Buffer.from(actor.sealShared(projectId, text)).toString('base64')]
    const snapshot = await owner.call<Manifest>('control.append', {
      projectId, kind: 'snapshot', batchId: 'snapshot', commitSeq: 1, previous: null,
      fence: preview.fence, controlRevision: preview.revision, contract: '1', chunks: chunks(owner, '校稿中'),
    })
    const transfer = { projectId, requestId: 'move', confirmed: true, expectedFence: preview.fence }
    await assert.rejects(next.call('control.acquire', { ...transfer, expectedHeadHash: null }), /CONTROL_REVISION_STALE/)
    await next.call('control.acquire', { ...transfer, expectedHeadHash: snapshot.hash })
    const moved = await owner.call<ControlStatus>('control.handoff', {
      projectId, requestId: 'handoff', transferId: transfer.requestId, fence: preview.fence,
      finalSynced: true, headHash: snapshot.hash,
    })
    assert.equal(moved.recoveryPending, true)
    assert.equal(moved.fence, preview.fence + 1)
    const read = { projectId, controlRevision: moved.revision }
    await assert.rejects(peer.call('control.sync', read), /CONTROL_FORBIDDEN/)
    type Stream = { items: (Manifest & { chunks: string[] })[] }
    const recovered = await next.call<Stream>('control.sync', read)
    const open = (chunk: string) => next.openShared(projectId, Buffer.from(chunk, 'base64').toString())
    assert.equal(recovered.items[0].hash, snapshot.hash)
    assert.equal(open(recovered.items[0].chunks[0]), '校稿中')
    const active = await next.call<ControlStatus>('control.confirmRecovery', {
      projectId, requestId: 'verified', verified: true, fence: moved.fence, expectedRevision: moved.revision,
      headHash: snapshot.hash, deletionSeq: snapshot.deletionSeq,
    })
    assert.equal(active.recoveryPending, false)
    // A delayed write has the latest revision but the old lease. It must
    // neither reserve the batch id nor claim a position in the recovery log.
    const delta = { projectId, kind: 'delta', previous: snapshot.hash, batchId: 'edit',
      controlRevision: active.revision, contract: '1' }
    await assert.rejects(owner.call('control.append', {
      ...delta, commitSeq: 2, fence: preview.fence, chunks: chunks(owner, '旧端误写'),
    }), /CONTROL_LEASE_STALE/)
    const committed = await next.call<Manifest>('control.append', {
      ...delta, commitSeq: 1, fence: active.fence, chunks: chunks(next, '校稿完成'),
    })
    assert.equal(committed.position, 2)
    const final = await next.call<Stream>('control.sync', { projectId, controlRevision: active.revision })
    assert.deepEqual(final.items.map(item => open(item.chunks[0])), ['校稿中', '校稿完成'])
  } finally { next.expire() }
}

// Both listeners share one service. Taking one down disconnects the peer,
// including its WS subscription, while the owner can still commit.
async function roundtrip(cloud: Cloud) {
  const office = await listenCloud(cloud, { port: 0 })
  let remote = await listenCloud(cloud, { port: 0 })
  const port = Number(new URL(remote.url).port)
  const { client: owner } = device(office.url)
  const { client: peer, network } = device(remote.url)
  const events = new EventEmitter()
  const waitFor = (name: string) => once(events, name, { signal: AbortSignal.timeout(10_000) })
  const reconnect = async () => {
    const ready = waitFor('wake')
    remote = await listenCloud(cloud, { port })
    await ready
    assert.equal(remote.stats().connections, 1)
  }
  let stop: (() => void) | undefined
  try {
    const password = randomUUID()
    const [a, b] = await Promise.all([
      owner.register('主编' + randomUUID(), password),
      peer.register('校对' + randomUUID(), randomUUID()),
    ])
    assert.notEqual(a.accountId, b.accountId)
    assert.notEqual(a.deviceId, b.deviceId)
    const invite = await owner.call<ChatRequest>('chat.request', { username: b.username })
    await peer.call('chat.respond', { requestId: invite.id, accept: true })
    const room = await owner.call<ConversationView>('chat.create', {
      kind: 'project', title: '联合校稿', memberIds: [b.accountId],
    })
    const rid = room.id
    const ready = waitFor('wake')
    stop = network.watch(b.token, () => events.emit('wake'), () => events.emit('expired'))
    await ready
    const [first] = await Promise.all([owner.send(rid, '初稿'), waitFor('wake')])
    assert.deepEqual((await peer.sync(rid)).map(m => m.id), [first.id])
    await remote.close()
    await assert.rejects(peer.call('chat.state'), /CLOUD_RESULT_UNKNOWN/)

    // Each sender can independently allocate the same local id. A catch-up
    // must neither confirm the peer's draft nor send it automatically.
    const clientId = 'page-two'
    const draft = await peer.send(rid, '已核对', { clientId, replyTo: first.id, offline: true })
    const second = await owner.send(rid, '第二页', { clientId })
    const third = await owner.send(rid, '第三页')
    assert.equal(peer.cursor(rid), 1)
    await reconnect()
    const before = (await peer.refresh()).conversations[0]
    assert.deepEqual((await peer.sync(rid)).map(m => m.text), ['初稿', '第二页', '第三页'])
    assert.deepEqual(peer.outbox(), [draft])
    assert.equal(peer.cursor(rid), 3)
    const delivered = await peer.call<ConversationView>('chat.room', { conversationId: rid })
    assert.equal(delivered.readSeq, 0)
    assert.equal(delivered.unread, 3)
    const reply = await peer.sendQueued(clientId)
    assert.equal(reply.status, 'sent')
    assert.equal(reply.replyTo, first.id)
    const both = await owner.sync(rid)
    assert.deepEqual(both.map(m => m.id), [first.id, second.id, third.id, reply.id])
    assert.deepEqual(await peer.sync(rid), both)
    const receipt = { conversationId: rid, clientId }
    assert.equal((await owner.call<ChatMessage>('chat.receipt', receipt)).id, second.id)
    assert.equal((await peer.call<ChatMessage>('chat.receipt', receipt)).id, reply.id)
    assert.equal((await peer.markRead(rid, 4)).unread, 0)

    const project = { projectId: rid }
    const acquire = { ...project, requestId: 'take', expectedFence: 0, confirmed: true }
    await assert.rejects(peer.call('control.acquire', acquire), /CONTROL_FORBIDDEN/)
    const lease = await owner.call<ControlStatus>('control.acquire', acquire)
    const target = { ...project, objectId: rid, purpose: 'control', grantId: 'review' }
    const check = { ...target, action: 'pause' }
    await assert.rejects(peer.call('control.checkGrant', check), /CONTROL_FORBIDDEN/)
    const grant = {
      ...target, requestId: 'allow-pause', rights: ['pause'], expectedRevision: lease.revision,
      accountId: b.accountId, deviceId: b.deviceId, targetIdentityVersion: b.identityVersion,
      audienceRevision: room.revision, expiresAt: Date.now() + 600_000,
    }
    await owner.call('control.grant', grant)
    assert.equal((await peer.call<{ allowed: boolean }>('control.checkGrant', check)).allowed, true)
    await assert.rejects(peer.call('control.checkGrant', { ...check, action: 'write' }), /CONTROL_GRANT_REVOKED/)

    // Both devices saw the same revision. Only one signed pause can consume it.
    const races = [owner, peer].map((actor, i) => ({
      actor, request: { ...project, requestId: 'pause-' + i, expectedRevision: lease.revision, grantId: target.grantId },
    }))
    const outcomes = await Promise.allSettled(races.map(({ actor, request }) => actor.call('control.pause', request)))
    const rejected = outcomes.filter(x => x.status === 'rejected')
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.message, 'CONTROL_REVISION_STALE')
    const winner = races[outcomes.findIndex(x => x.status === 'fulfilled')]
    const replay = await winner.actor.call<ControlStatus>('control.pause', winner.request)
    assert.equal(replay.revision, lease.revision + 1)
    assert.equal(replay.pendingPauseCount, 1)
    await assert.rejects(owner.call('control.check', {
      ...project, fence: lease.fence, expectedRevision: replay.revision,
    }), /CONTROL_BLOCKED/)
    const resumed = await winner.actor.call<ControlStatus>('control.withdrawPause', {
      ...project, requestId: 'withdraw', pauseId: winner.request.requestId, expectedRevision: replay.revision,
    })
    assert.equal(resumed.restricted, false)

    // The peer misses both removal and readmission. The account and device
    // are the same, but old cursors, drafts and control grants must all fail.
    await remote.close()
    const stale = await peer.send(rid, '待审旧稿', { offline: true })
    const member = { conversationId: rid, accountId: b.accountId, membershipId: room.membershipId }
    const removed = await owner.call<ConversationView>('chat.remove', { ...member, revision: room.revision })
    const hidden = await owner.send(rid, '内部记录')
    await owner.call('chat.invite', { ...member, revision: removed.revision, memoryHistory: true })
    await owner.send(rid, '重新校稿', { replyTo: hidden.id })
    await reconnect()
    await assert.rejects(peer.call('chat.read', {
      conversationId: rid, membershipId: before.membershipId, seq: 1,
    }), /CHAT_MEMBERSHIP_STALE/)
    const after = (await peer.refresh()).conversations[0]
    assert.notEqual(after.membershipId, before.membershipId)
    assert.equal(after.readSeq, 0)
    assert.equal(peer.cursor(rid), 0)
    assert.deepEqual(peer.messages(rid), [])
    assert.deepEqual((await peer.sync(rid)).map(m => [m.seq, m.text, m.replyTo]), [[1, '重新校稿', undefined]])
    assert.equal(await peer.call('chat.receipt', receipt), null)
    await assert.rejects(peer.sendQueued(stale.clientId), /SYNC_MEMBERSHIP_CHANGED/)
    await assert.rejects(peer.call('control.checkGrant', check), /CONTROL_GRANT_REVOKED/)
    await assert.rejects(owner.call('control.grant', {
      ...grant, requestId: 'old-audience', grantId: 'late', expectedRevision: resumed.revision,
    }), /CONTROL_AUDIENCE_STALE/)
    assert.equal((await owner.sync(rid)).length, 6)

    await handoff(owner, peer, office.url, password, rid)
    await Promise.all([waitFor('expired'), peer.logout()])
    await assert.rejects(network.authenticate(b.token), /AUTH_SESSION_INVALID/)
  } finally {
    stop?.()
    owner.expire()
    peer.expire()
    await Promise.all([office.close(), remote.close()])
  }
}

test('SQLite HTTP/WS catch-up, competing pauses, offline readmission and device handoff', async () => {
  const store = new SqliteStore()
  try { await roundtrip(createCloud(store)) }
  finally { store.close() }
})

// Never fall back to application credentials. The schema isolates parallel
// test files, including their first-run table creation, in the disposable DB.
const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL HTTP/WS catch-up, competing pauses, offline readmission and device handoff', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  const schema = 'roundtrip_' + randomBytes(12).toString('hex')
  const sql = new Client({ connectionString: database })
  await sql.connect()
  try {
    await sql.query('CREATE SCHEMA ' + schema)
    try {
      const cloud = await createPostgresCloud({
        connectionString: database, options: '-c search_path=' + schema,
      }, { workers: 3 })
      try { await roundtrip(cloud) }
      finally { await cloud.close() }
    } finally { await sql.query('DROP SCHEMA ' + schema + ' CASCADE') }
  } finally { await sql.end() }
})
