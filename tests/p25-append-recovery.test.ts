import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Metrics } from '../scripts/bench/metrics.ts'
import { digest, seal } from '../scripts/bench/traffic.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { Manifest, RecoveryHead } from '../src/cloud/control/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

interface Page {
  items: Array<Manifest & { chunks: string[] }>
  next: number
  hasMore: boolean
  head: RecoveryHead
}

// This is an explicit follow-up audit. The original P25 run still gets one
// attempt per scheduled delta and must keep the connection reset as a failure.
for (const committed of [false, true]) {
  test('P25 · control.append ' + (committed ? '已写入但丢失回执' : '写入前断连') + '，核对后补齐且只提交一次', async t => {
    const db = new SqliteStore()
    const cloud = createCloud(db)
    const metrics = new Metrics()
    const batchId = randomUUID()
    let attempts = 0
    const call: Call = async (action, input, token) => {
      if (action === 'control.append' && input.batchId === batchId && ++attempts === 1) {
        if (committed) await cloud.call(action, input, token)
        const error = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
        metrics.reject(action, error)
        throw error
      }
      return cloud.call(action, input, token)
    }
    const device = (call: Call) => new SyncClient({
      deviceId: randomUUID(), masterKey: randomBytes(32), call, openStore: () => new SqliteStore(),
    })
    const writer = device(call)
    const reader = device(cloud.call)
    t.after(() => { writer.expire(); reader.expire(); db.close() })
    const password = randomUUID()
    const account = await writer.register('进度复核', password)
    await reader.login(account.username, password)
    await reader.unlockHistory(account.recoveryKey!)
    const { id: projectId } = await writer.call<{ id: string }>('chat.create', {
      kind: 'project', title: '增量核对', requestId: randomUUID(),
    })
    const { fence, revision } = await writer.call<OwnerStatus>('control.acquire', {
      projectId, expectedFence: 0, confirmed: true, requestId: randomUUID(),
    })
    const base = { projectId, fence, controlRevision: revision, kind: 'delta', contract: '1' }
    const sync = (after: number) => reader.call<Page>('control.sync', { projectId, controlRevision: revision, after })
    const first = await writer.call<Manifest>('control.append', {
      ...base, batchId: randomUUID(), previous: null, commitSeq: 1, chunks: [seal(3000).toString('base64')],
    })
    const frame = seal(3000)
    const original = { ...base, batchId, previous: first.hash, commitSeq: 2, chunks: [frame.toString('base64')] }
    await assert.rejects(writer.call('control.append', original), (error: NodeJS.ErrnoException) => {
      metrics.fail('delta', error)
      return error.code === 'ECONNRESET'
    })
    assert.equal(attempts, 1)

    const state = await reader.call<OwnerStatus>('control.status', { projectId })
    assert.ok(state.active && state.deviceId === writer.session.deviceId && state.fence === fence)
    assert.equal(state.recoveryPending, false)
    assert.equal(state.revision, revision)
    assert.equal(state.deletionSeq, 0)
    const audit = await sync(first.position)
    assert.deepEqual(audit.head, state.head)
    assert.equal(audit.hasMore, false)
    assert.equal(audit.items.length, committed ? 1 : 0)
    if (!audit.items.length) {
      assert.equal(audit.head.hash, first.hash)
      assert.equal(audit.next, first.position)
      await writer.call('control.append', original)
    }
    assert.equal(attempts, committed ? 1 : 2)
    const page = await sync(first.position)
    assert.equal(page.items.length, 1)
    const { chunks, ...receipt } = page.items[0]
    assert.equal(receipt.batchId, batchId)
    assert.equal(receipt.fence, fence)
    assert.equal(receipt.controlRevision, revision)
    assert.equal(receipt.kind, original.kind)
    assert.equal(receipt.contract, original.contract)
    assert.equal(receipt.previous, first.hash)
    assert.equal(receipt.position, first.position + 1)
    assert.equal(receipt.commitSeq, original.commitSeq)
    assert.equal(receipt.hash, page.head.hash)
    assert.deepEqual(receipt.hashes, [digest(frame)])
    assert.deepEqual(chunks, original.chunks)

    const last = await writer.call<Manifest>('control.append', {
      ...base, batchId: randomUUID(), previous: receipt.hash, commitSeq: 3, chunks: [seal(3000).toString('base64')],
    })
    // A delayed identical request must return its own receipt, even after the next write.
    assert.deepEqual(await writer.call('control.append', original), receipt)
    await assert.rejects(writer.call('control.append', {
      ...original, chunks: [seal(3000).toString('base64')],
    }), /CONTROL_BATCH_CONFLICT/)
    await assert.rejects(writer.call('control.append', { ...original, contract: '2' }), /CONTROL_BATCH_CONFLICT/)
    const final = await sync(0)
    assert.deepEqual(final.items.map(item => item.hash), [first.hash, receipt.hash, last.hash])
    assert.deepEqual(final.items.map(item => item.position), [1, 2, 3])
    assert.equal(final.next, 3)
    assert.equal(final.hasMore, false)
    assert.equal(final.head.hash, last.hash)
    const report = metrics.report()
    assert.deepEqual(report.rejected, { 'control.append/ECONNRESET': 1 })
    assert.deepEqual(report.failures, { 'delta/ECONNRESET': 1 })
  })
}
