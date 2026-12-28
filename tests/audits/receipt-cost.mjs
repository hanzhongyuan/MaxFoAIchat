// Node 24: node tests/audits/receipt-cost.mjs
// Count embedded cloud reads, including session checks. Transactions, local host
// storage, network latency and PostgreSQL retries are outside the measurement.
import assert from 'node:assert/strict'
import { identityPublic, newIdentity, signControlPayload } from '../../src/app/sync/envelope.ts'
import { accounts, devices, issueSession } from '../../src/cloud/auth/state.ts'
import { index, indexed, pair } from '../../src/cloud/chat/shared.ts'
import { controlPayload } from '../../src/cloud/control/index.ts'
import { createCloud } from '../../src/cloud/server/routes.ts'
import { HostControl } from '../../src/host/control.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

class Meter extends SqliteStore {
  sample
  get(bucket, id) {
    if (this.sample) {
      this.sample.get++
      if (bucket === 'chat.rooms') this.sample.roomGets++
      if (bucket === accounts) this.sample.accountGets++
    }
    return super.get(bucket, id)
  }
  // SqliteStore.list delegates to entries. Count the SELECT only once.
  entries(bucket) {
    const rows = super.entries(bucket)
    if (this.sample) {
      this.sample.scan++
      this.sample.scanRows += rows.length
    }
    return rows
  }
  page(...args) {
    const rows = super.page(...args)
    if (this.sample) {
      this.sample.scan++
      this.sample.scanRows += rows.length
    }
    return rows
  }
  set(...args) {
    if (this.sample) this.sample.writes++
    return super.set(...args)
  }
  delete(...args) {
    if (this.sample) this.sample.writes++
    return super.delete(...args)
  }
}

const results = []
async function run(projects, children, members, direct = 0, scenario = 'empty') {
  const db = new Meter()
  const local = new SqliteStore()
  let time = 1_800_000_000_000
  const auth = { now: () => time }
  const cloud = createCloud(db, { auth })
  const who = newIdentity()
  const owner = { accountId: 'owner', username: 'owner', authVersion: 1, identityVersion: 1,
    identityPublicKey: identityPublic(who) }
  const device = { deviceId: 'desk', trusted: true, loginVersion: 1 }
  db.set(accounts, owner.accountId, owner)
  db.set(devices(owner.accountId), device.deviceId, device)
  const session = issueSession(db, owner, device, auth)
  const call = (action, input) => {
    if (db.sample) {
      db.sample.calls++
      if (action === 'control.pendingCount') db.sample.countCalls++
    }
    const payload = controlPayload(action, input, session)
    return cloud.call(action, payload ? { ...input, signature: signControlPayload(who, payload) } : input, session.token)
  }
  const conversations = []
  const rooms = { accountId: owner.accountId, state: { conversations },
    room: id => conversations.find(r => r.id === id) }
  const host = new HostControl({ call, session, store: local }, rooms)
  const projectIds = []
  const tasks = []
  async function create(kind, memberIds, parentId) {
    const room = await call('chat.create', { kind, title: kind, memberIds, ...(parentId && { parentId }) })
    conversations.push(room)
    return room.id
  }
  async function sample(operation, fn) {
    const counts = { calls: 0, countCalls: 0, get: 0, scan: 0, scanRows: 0, roomGets: 0, accountGets: 0, writes: 0 }
    db.sample = counts
    try {
      const value = await fn()
      results.push({ projects, children, members, direct, operation, reads: counts.get + counts.scan, ...counts })
      assert.equal(counts.writes, 0, operation)
      return value
    } finally { db.sample = undefined }
  }
  try {
    // Seed accounts and friendships directly. Create rooms through the real
    // route, including the child created after simulating a legacy project.
    const peers = Array.from({ length: Math.max(members - 1, direct) }, (_, i) => 'peer' + i)
    for (const accountId of peers) {
      db.set(accounts, accountId, { accountId, username: accountId, identityVersion: 1 })
      db.set('chat.friends', pair(owner.accountId, accountId), 'friend-' + accountId)
    }
    for (let p = 0; p < projects; p++) {
      const root = await create('project', [])
      projectIds.push(root)
      const initial = scenario === 'legacy' && !p ? children - 1 : children
      for (let g = 0; g < initial; g++) tasks.push(await create('task', peers.slice(0, members - 1), root))
    }
    for (const uid of peers.slice(0, direct)) await create('direct', [uid])
    const root = projectIds[0]
    const count = (projectId = root) => call('control.pendingCount', { projectId })
    const details = (projectId = root) => call('control.receiptDetails', { projectId })
    if (scenario !== 'legacy') {
      assert.deepEqual(await sample('empty count', count), { pending: 0, receipts: 0 })
      assert.deepEqual(await sample('empty list', details), [])
      await sample('host refresh', () => host.refresh())
      for (const id of projectIds) assert.equal(host.status(id).canRun, true)
      if (scenario === 'empty') return
    }

    async function prepare(projectId, decisionId, release) {
      let status = await call('control.status', { projectId })
      if (!status.fence) status = await call('control.acquire', {
        projectId, requestId: 'initial', confirmed: true, expectedFence: 0,
      })
      const input = {
        projectId, decisionId, fence: status.fence, expectedRevision: status.revision, confirmed: true,
        approvalId: decisionId, operationId: decisionId, effectId: decisionId, attemptId: decisionId,
        actorDeviceId: device.deviceId, action: 'send', objectId: 'report', purpose: 'submit', inputVersion: 'v1',
        recipientId: 'receiver', endpointId: 'service', contentHash: 'a'.repeat(64), parametersHash: 'b'.repeat(64),
        recoverable: true, expiresAt: time + 120_000,
      }
      await call('control.approve', input)
      await call('control.prepare', input)
      if (release) await call('control.release', input)
    }
    const child = tasks[0]
    await prepare(conversations.find(r => r.parentId === projectIds[1]).id, 'unrelated', true)
    await prepare(child, 'released', true)
    if (scenario === 'legacy') {
      // A partially populated index cannot serve as evidence of completeness.
      // The older child already has a real release when its index row is lost.
      const prior = db.get('chat.rooms', root)
      assert.equal(prior.taskIndex, 1)
      assert.deepEqual(indexed(db, 'tasks', root), [child])
      delete prior.taskIndex
      db.set('chat.rooms', root, prior)
      index(db, 'tasks', [root], child, true)
      const newer = await create('task', [], root)
      assert.equal(db.get('chat.rooms', root).taskIndex, undefined)
      assert.deepEqual(indexed(db, 'tasks', root), [newer])
      await prepare(newer, 'newer', true)
      const expected = { pending: 2, receipts: 2 }
      assert.deepEqual(await sample('legacy count', count), expected)
      assert.deepEqual(await sample('legacy child', () => count(newer)), expected)
      const rows = await sample('legacy list', details)
      assert.deepEqual(rows.map(r => r.decisionId).sort(), ['newer', 'released'])
      assert.equal(rows.find(r => r.decisionId === 'released').conversationId, child)
      await sample('legacy refresh', () => host.refresh())
      assert.equal(host.status(root).pendingReceipts, 2)
      assert.equal(host.status(projectIds[1]).pendingReceipts, 1)
      index(db, 'tasks', [root], newer, true)
      assert.deepEqual(indexed(db, 'tasks', root), [])
      assert.deepEqual(await sample('no index count', count), expected)
      assert.deepEqual(await sample('no index list', details), rows)
      return
    }
    assert.equal(db.get('chat.rooms', root).taskIndex, 1)
    assert.deepEqual(indexed(db, 'tasks', root).sort(), tasks.slice(0, children).sort())
    assert.deepEqual(await sample('released', count), { pending: 1, receipts: 1 })
    await prepare(child, 'reserved', false)
    assert.deepEqual(await sample('plus reserved', count), { pending: 2, receipts: 1 })
    assert.deepEqual(await sample('from child', () => count(child)), { pending: 2, receipts: 1 })
    const rows = await sample('receipt list', details)
    assert.deepEqual(rows.map(r => [r.conversationId, r.decisionId]), [[child, 'released']])
    const exact = await sample('exact child', () => call('control.receiptDetails', {
      projectId: child, decisionId: 'released',
    }))
    assert.equal(exact.releaseRevision, rows[0].releaseRevision)
    await sample('host pending', () => host.refresh())
    // Both roots are lease-free. Only their own task groups have sent anything.
    assert.deepEqual(projectIds.map(id => host.status(id).pendingReceipts ?? 0),
      projectIds.map((_, i) => i < 2 ? 1 : 0))
    time += 61_000
    assert.deepEqual(await sample('expired', count), { pending: 1, receipts: 1 })
    // The root has only the owner. A stale peer suppresses the affected children.
    const peer = db.get(accounts, peers[0])
    db.set(accounts, peer.accountId, { ...peer, identityVersion: 2 })
    assert.deepEqual(await sample('stale peer', count), { pending: 0, receipts: 0 })
    assert.deepEqual(await details(), [])
    await assert.rejects(count(child), /CONTROL_FORBIDDEN/)
  } finally {
    host.close()
    local.close()
    db.close()
  }
}

// Vary one factor at a time. Every project has a solo owner at the root.
// "members" includes the owner in each child. "direct" is unrelated chat count.
for (const config of [[1, 0, 1], [1, 1, 1], [4, 1, 1], [8, 1, 1], [8, 4, 1],
  [8, 4, 8], [8, 4, 8, 24, 'receipts'], [2, 2, 1, 0, 'legacy']]) await run(...config)
console.log(JSON.stringify(results, null, 2))
