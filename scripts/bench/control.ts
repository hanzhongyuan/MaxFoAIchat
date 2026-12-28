import { randomUUID } from 'node:crypto'
import type { Manifest, RecoveryHead } from '../../src/cloud/control/index.ts'
import type { Actor, Client } from './client.ts'
import { now, safeCode, verify } from './metrics.ts'
import { digest, seal } from './traffic.ts'

interface State {
  revision: number
  fence: number
  expiresAt: number
  paused: boolean
  restricted: boolean
  active: boolean
  head: RecoveryHead | null
}
interface Frame extends Manifest { chunks?: string[] }

async function denied(c: Client, code: string, f: () => Promise<unknown>) {
  try { await f() }
  catch (error) {
    if (safeCode(error) !== code) throw error
    c.metrics.add('expectedRejections')
    return
  }
  throw new Error('BENCH_UNEXPECTED_RELEASE')
}

/** A real writer lease per project, with distinct owner devices for authority checks. */
export async function authority(c: Client, user: Actor, projectId: string) {
  const scope = { projectId }
  const acquire = (expectedFence: number) => c.call<State>('control.acquire', {
    ...scope, requestId: randomUUID(), expectedFence, confirmed: true,
  }, user.a)
  let state = await acquire(0)
  verify(state.active, 'MISSING_LEASE')

  return async () => {
    const m = c.metrics
    const started = now()
    const pauseId = randomUUID()
    const { fence } = state
    state = await c.call<State>('control.pause', { ...scope, requestId: pauseId, expectedRevision: state.revision }, user.b)
    m.sample('controlIngress', now() - started)
    verify(state.restricted && !state.paused, 'PAUSE_ORDER')
    await denied(c, 'CONTROL_BLOCKED', () => c.call('control.check', {
      ...scope, fence, expectedRevision: state.revision,
    }, user.a))
    state = await c.call<State>('control.acceptPause', {
      ...scope, fence, expectedRevision: state.revision, requestId: randomUUID(), pauseId,
      devices: [{ accountId: user.b.accountId, deviceId: user.b.deviceId }],
    }, user.a)
    m.sample('schedulerAccepted', now() - started)
    verify(state.paused && state.restricted, 'PAUSE_NOT_ACCEPTED')
    state = await c.call<State>('control.ackPause', {
      ...scope, expectedRevision: state.revision, requestId: randomUUID(), pauseId,
    }, user.b)
    m.sample('controlReceipt', now() - started)
    state = await c.call<State>('control.resume', {
      ...scope, fence, expectedRevision: state.revision, requestId: randomUUID(),
    }, user.a)
    verify(!state.restricted && !state.paused, 'RESUME_FAILED')
    const invalid = await c.call<State>('control.revokeLease', {
      ...scope, expectedFence: fence, requestId: randomUUID(),
    }, user.b)
    verify(!invalid.active, 'REVOCATION_FAILED')
    await denied(c, 'CONTROL_LEASE_STALE', () =>
      c.call('control.renew', { ...scope, fence, requestId: randomUUID() }, user.a))
    m.add('staleWritersRejected')
    state = await acquire(fence)
    verify(state.fence > fence && state.active, 'FENCE_NOT_ADVANCED')
    m.add('controls')
  }
}

/** After a tombstone an old cursor must not see previously committed content. */
export async function cursorProbe(c: Client, u: Actor) {
  const { id: projectId } = await c.call<{ id: string }>('chat.create', { kind: 'project', title: 'Cursor' }, u.a)
  const scope = { projectId }
  const state = await c.call<State>('control.acquire', {
    ...scope, expectedFence: 0, confirmed: true, requestId: randomUUID(),
  }, u.a)
  const payload = { ...scope, fence: state.fence, contract: '1', chunks: [seal(512).toString('base64')] }
  const old = await c.call<Manifest>('control.append', {
    ...payload, kind: 'delta', batchId: randomUUID(), previous: null, commitSeq: 1, controlRevision: state.revision,
  }, u.a)
  await c.call('control.tombstone', {
    ...scope, expectedRevision: state.revision, requestId: randomUUID(), reference: old.batchId, confirmed: true,
  }, u.a)
  const read = { ...scope, after: 0, controlRevision: state.revision + 1, deletionSeq: 1 }
  await denied(c, 'CONTROL_SNAPSHOT_REQUIRED', () => c.call('control.sync', read, u.b))
  const fresh = { ...payload, controlRevision: read.controlRevision, deletionSeq: 1 }
  const cut = await c.call<Manifest>('control.append', {
    ...fresh, batchId: randomUUID(), kind: 'snapshot', previous: old.hash, commitSeq: 2, chunks: [seal(4096).toString('base64')],
  }, u.a)
  const delta = await c.call<Manifest>('control.append', {
    ...fresh, batchId: randomUUID(), kind: 'delta', previous: cut.hash, commitSeq: 3, chunks: [seal(512).toString('base64')],
  }, u.a)
  const result = await c.call<{ items: Frame[], next: number }>('control.sync', read, u.b)
  verify(result.items.length === 2 && result.items[0].hash === cut.hash &&
    result.items[1].hash === delta.hash && result.next === 3, 'STALE_CURSOR')
  c.metrics.add('cursorRecoveries')
}

export async function stream(c: Client, u: Actor) {
  const scope = { projectId: u.domain.id }
  let state = await c.call<State>('control.acquire', {
    ...scope, expectedFence: 0, confirmed: true, requestId: randomUUID(),
  }, u.a)
  let tail = Promise.resolve()
  let cursor = 0
  let tested = false
  let replayed = false

  async function append(kind: 'delta' | 'snapshot', size: number) {
    const m = c.metrics
    if (Date.now() >= state.expiresAt - 60_000) {
      state = await c.call<State>('control.renew', { ...scope, fence: state.fence, requestId: randomUUID() }, u.a)
    }
    const { head, fence } = state
    const common = {
      ...scope, fence, kind, contract: '1', batchId: randomUUID(), previous: head?.hash ?? null,
      commitSeq: (head?.commitSeq ?? 0) + 1, controlRevision: state.revision,
    }
    const hashes: string[] = []
    let result: Manifest
    if (kind === 'snapshot') {
      const step = 250_000
      for (let offset = 0; offset < size; offset += step) {
        const frame = seal(Math.min(size - offset, step))
        const index = hashes.length
        hashes.push(digest(frame))
        if (!tested && offset + step >= size) {
          await denied(c, 'CONTROL_INCOMPLETE_BATCH', () =>
            c.call('control.commit', { ...common, hashes }, u.a))
          const status = await c.call<State>('control.status', scope, u.b)
          verify((status.head?.position ?? 0) === cursor, 'EARLY_WATERMARK')
          m.add('incompleteRejected')
          tested = true
        }
        const part = await c.call<{ index: number, hash: string }>('control.stage', {
          ...scope, batchId: common.batchId, fence, index, chunk: frame.toString('base64'),
        }, u.a)
        verify(part.index === index && part.hash === hashes[index], 'STAGE_CORRUPT')
      }
      result = await c.call<Manifest>('control.commit', { ...common, hashes }, u.a)
    } else {
      const frame = seal(size)
      hashes.push(digest(frame))
      const input = { ...common, chunks: [frame.toString('base64')] }
      result = await c.call<Manifest>('control.append', input, u.a)
      if (!replayed) {
        const replay = await c.call<Manifest>('control.append', input, u.a)
        verify(replay.position === result.position && replay.hash === result.hash, 'DUPLICATE_CONTROL')
        m.add('retries')
        replayed = true
      }
    }
    verify(result.position === cursor + 1 && result.previous === common.previous &&
      result.commitSeq === common.commitSeq, 'WATERMARK_GAP')
    const sync = { ...scope, controlRevision: state.revision }
    const page = await c.call<{ next: number, items: Frame[] }>('control.sync', { ...sync, after: cursor, limit: 1 }, u.b)
    const item = page.items[0]
    verify(item?.hash === result.hash && item.position === page.next && item.hashes.length === hashes.length,
      'CONTROL_GAP')
    for (const [index, expected] of hashes.entries()) {
      const body = item.chunks?.[index] ?? (await c.call<{ chunk: string }>('control.chunk', {
        ...sync, position: item.position, index,
      }, u.b)).chunk
      verify(expected === digest(Buffer.from(body, 'base64')), 'CONTROL_CONTENT')
    }
    state.head = result
    cursor = item.position
    m.add(kind === 'delta' ? 'deltas' : 'snapshots')
    m.add('controlChunks', hashes.length)
    m.add('recoveryBytes', size)
  }

  return (kind: 'delta' | 'snapshot', size: number) => {
    const queued = now()
    const run = tail.then(() => {
      c.metrics.sample('domainQueue', now() - queued)
      return append(kind, size)
    })
    tail = run.catch(() => {})
    return run
  }
}
