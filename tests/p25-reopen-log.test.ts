import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

// Explicit, test-only audit journal. The original P25 benchmark does not save
// an outbox or retry a failed scheduled delta.
for (const committed of [false, true]) {
  test('P25 · ' + (committed ? '提交后丢回执' : '写入前断连') + '，双端重开 SQLite 后核对原批次', async t => {
    const root = mkdtempSync(join(tmpdir(), 'p25-log-'))
    const device = () => {
      const deviceId = randomUUID()
      const masterKey = randomBytes(32)
      return (call: Call) => new SyncClient({ deviceId, masterKey, call,
        openStore: id => SqliteStore.forAccount(join(root, deviceId), id) })
    }
    const openWriter = device()
    const openReader = device()
    const metrics = new Metrics()
    const batchId = randomUUID()
    const attempts: unknown[] = []
    let lostReceipt: unknown
    function boot(disconnect = false) {
      const db = new SqliteStore(join(root, 'cloud.sqlite'))
      const cloud = createCloud(db)
      const call: Call = async (action, input, token) => {
        if (action === 'control.append') {
          const { signature, ...request } = input
          attempts.push(request)
          if (disconnect && request.batchId === batchId) {
            disconnect = false
            if (committed) lostReceipt = await cloud.call(action, input, token)
            const error = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
            metrics.reject(action, error)
            throw error
          }
        }
        return cloud.call(action, input, token)
      }
      const writer = openWriter(call)
      const reader = openReader(call)
      return { writer, reader, close() { writer.expire(); reader.expire(); db.close() } }
    }
    let run = boot(true)
    t.after(() => {
      run.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    })
    const password = randomUUID()
    const account = await run.writer.register('增量重开复核', password)
    await run.reader.login(account.username, password)
    await run.reader.unlockHistory(account.recoveryKey!)
    async function reopen() {
      run.close()
      run = boot()
      for (const client of [run.writer, run.reader]) {
        const session = await client.login(account.username, password)
        assert.equal(session.accountId, account.accountId)
        assert.equal(session.locked, false)
      }
    }

    const { id: projectId } = await run.writer.call<{ id: string }>('chat.create', {
      kind: 'project', title: '增量重开', requestId: randomUUID(),
    })
    const { fence, revision: controlRevision } = await run.writer.call<OwnerStatus>('control.acquire', {
      projectId, expectedFence: 0, confirmed: true, requestId: randomUUID(),
    })
    const base = { projectId, fence, controlRevision, kind: 'delta', contract: '1' }
    const sync = (after: number) => run.reader.call<Page>('control.sync', { projectId, controlRevision, after })
    const delta = (previous: string | null, commitSeq: number, id = randomUUID()) =>
      ({ ...base, previous, commitSeq, batchId: id, chunks: [seal(3000).toString('base64')] })
    const start = delta(null, 1)
    const first = await run.writer.call<Manifest>('control.append', start)
    const original = delta(first.hash, 2, batchId)
    run.writer.setSecret('p25.pending', projectId, original)
    await assert.rejects(run.writer.call('control.append', original), (error: NodeJS.ErrnoException) => {
      metrics.fail('delta', error)
      return error.code === 'ECONNRESET'
    })
    run.writer.setSecret('p25.failure', projectId, metrics.report())
    await reopen()

    const pending = run.writer.getSecret<typeof original>('p25.pending', projectId)
    assert.ok(pending)
    assert.deepEqual(pending, original)
    const { projectId: domain, chunks, ...identity } = pending
    assert.equal(domain, projectId)
    const frame = Buffer.from(chunks[0], 'base64')
    const state = await run.reader.call<OwnerStatus>('control.status', { projectId })
    assert.ok(state.active && !state.restricted && state.deviceId === run.writer.session.deviceId)
    assert.equal(state.recoveryPending, false)
    assert.equal(state.fence, pending.fence)
    assert.equal(state.revision, pending.controlRevision)
    assert.equal(state.deletionSeq, 0)
    const audit = await sync(first.position)
    assert.deepEqual(attempts, [start, original])
    assert.deepEqual(audit.head, state.head)
    assert.equal(audit.hasMore, false)
    assert.equal(audit.items.length, committed ? 1 : 0)
    assert.equal(audit.next, first.position + audit.items.length)
    let receipt: Manifest
    if (audit.items.length) {
      const { chunks, ...accepted } = audit.items[0]
      assert.deepEqual(chunks, pending.chunks)
      assert.deepEqual(accepted, lostReceipt)
      assert.equal(accepted.hash, audit.head.hash)
      receipt = accepted
    } else {
      assert.equal(audit.head.hash, pending.previous)
      assert.equal(audit.head.commitSeq + 1, pending.commitSeq)
      receipt = await run.writer.call<Manifest>('control.append', pending)
    }
    const { hash, committedAt, ...manifest } = receipt
    assert.match(hash, /^[0-9a-f]{64}$/)
    assert.ok(Number.isSafeInteger(committedAt))
    assert.deepEqual(manifest, { ...identity, position: first.position + 1, deletionSeq: 0,
      hashes: [digest(frame)], bytes: frame.length })
    run.writer.store.transaction(() => {
      run.writer.setSecret('p25.accepted', projectId, receipt)
      assert.ok(run.writer.deleteSecret('p25.pending', projectId))
    })
    const end = delta(receipt.hash, 3)
    const last = await run.writer.call<Manifest>('control.append', end)
    await reopen()

    assert.equal(run.writer.getSecret('p25.pending', projectId), undefined)
    assert.deepEqual(run.writer.getSecret('p25.accepted', projectId), receipt)
    assert.deepEqual(attempts, committed ? [start, original, end] : [start, original, original, end])
    const final = await sync(0)
    assert.deepEqual(final.items, [
      { ...first, chunks: start.chunks }, { ...receipt, chunks }, { ...last, chunks: end.chunks },
    ])
    assert.deepEqual(final.items.map(item => [item.position, item.commitSeq]), [[1, 1], [2, 2], [3, 3]])
    assert.deepEqual(final.items.map(item => item.previous), [null, first.hash, receipt.hash])
    assert.equal(final.next, 3)
    assert.equal(final.hasMore, false)
    assert.equal(final.head.hash, last.hash)
    const failure = run.writer.getSecret<ReturnType<Metrics['report']>>('p25.failure', projectId)
    assert.deepEqual(failure, metrics.report())
    assert.deepEqual(failure.rejected, { 'control.append/ECONNRESET': 1 })
    assert.deepEqual(failure.failures, { 'delta/ECONNRESET': 1 })
  })
}
