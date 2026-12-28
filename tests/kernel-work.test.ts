import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { Pipeline, WorkEngine, SlotPool } from '../src/kernel/work/index.ts'
import type { PipelineProfile, PipelineStep, Condition, StepContext } from '../src/kernel/work/index.ts'

const request = { domain: 'writer', requestId: 'first', input: { text: 'yearly report', version: 4 } }

test('P02 one work reference per source, domain and request, not per message text', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  for (const origin of ['echo', 'observer'] as const) {
    assert.throws(() => engine.accept({ ...request, origin }), /NOT_AN_INSTRUCTION/)
  }
  const work = engine.accept(request)
  const redelivery = engine.accept({ ...request, origin: 'review', input: { version: 4, text: 'yearly report' } })
  assert.deepEqual(work, redelivery)
  assert.throws(() => engine.accept({ ...request, input: { version: 5 } }), /REQUEST_CONFLICT/)
  assert.throws(() => engine.accept({ ...request, input: { absent: undefined } }), /INVALID_JSON/)
  for (const change of [{ requestId: 'second' }, { domain: 'other' }, { source: 'other' }]) {
    assert.notEqual(engine.accept({ ...request, ...change }).workRef, work.workRef)
  }
  assert.equal(engine.scan().length, 4)
  const call = engine.claim(work.workRef)
  assert.throws(() => engine.claim(work.workRef), /WORK_NOT_READY/)
  assert.throws(() => engine.complete({ ...call, planRev: 'new' }, 1), /STALE_CALL/)
  engine.complete(call, 1)
  assert.equal(engine.accept(request).result, 1)
  assert.throws(() => engine.complete(call, 2), /STALE_CALL/)
})

test('T16 required services, compatible contracts and immutable generation', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  const { workRef } = engine.accept(request)
  const optional: PipelineStep = { id: 'optional', optional: true }
  const plans: PipelineProfile[] = [
    { planRev: '1', steps: [] },
    { planRev: '1', steps: [optional], required: ['missing'] },
    { planRev: '1', steps: [optional], required: ['optional'] },
    { planRev: '1', steps: [{ id: 'required' }] },
    { planRev: '1', steps: [{ ...optional, security: true }] },
    { planRev: '1', steps: [{ ...optional, effects: true }] },
    { planRev: '1', steps: [{ ...optional, outputType: 'v2' }] },
    { planRev: '1', steps: [{ id: 'a', run: x => x, outputType: 'v2' }, optional] },
    { planRev: '1', steps: [{ id: 'a', run: x => x, suspendable: true }] },
  ]
  for (const plan of plans) assert.throws(() => new Pipeline(engine, plan))
  const renderer: PipelineStep = { id: 'render', run: () => 'old' }
  const p = new Pipeline(engine, { planRev: 'draft', steps: [
    { id: 'first', run: () => { renderer.run = () => 'new'; return 0 } }, optional, renderer,
  ] })
  assert.deepEqual(await p.run(workRef), { status: 'completed', workRef, result: 'old' })
})

test('P03/T16 durable multi-cause pause, receipt order and one adoption across a physical restart', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'maxfo-work-'))
  const path = join(folder, 'jobs.db')
  let db = new SqliteStore(path)
  t.after(() => { db.close(); rmSync(folder, { recursive: true, force: true }) })
  let now = 1000
  let allowed = true
  const options = {
    now: () => now,
    authorize: (action: string) => action !== 'claim' || allowed,
  }
  let engine = new WorkEngine(db, options)
  const { workRef } = engine.accept({ ...request, deadline: now + 180000 })
  const calls = new Set<string>()
  let collector = 0
  let resumes = 0
  let renders = 0
  const waits: Condition[] = [
    { id: 'compress', kind: 'job', operationId: 'op-42', responder: 'provider', child: 'source-ref' },
    { id: 'approval', kind: 'permission', responder: 'owner' },
    { id: 'material', kind: 'data' },
    { id: 'manual', kind: 'manual' },
  ]
  const profile = (planRev: string): PipelineProfile => ({
    planRev, suspendable: true, steps: [
      { id: 'collect', checkpoint: 'Memory', run: () => ++collector },
      { id: 'select', run: x => [x] },
      { id: 'compress', suspendable: true, run: (x, ctx) => {
        calls.add(ctx.callId)
        assert.deepEqual(x, [1])
        if (!ctx.resume) return ctx.suspend(waits, { position: 7 })
        assert.deepEqual(ctx.resume.state, { position: 7 })
        assert.deepEqual(ctx.resume.answers.map(x => x.id).sort(), ['approval', 'compress', 'manual', 'material'])
        resumes++
        return 'summary'
      } },
      { id: 'render', version: planRev, run: x => {
        if (++renders === 1) throw new Error('interrupted')
        return x
      } },
    ],
  })
  const first = new Pipeline(engine, profile('v1'))
  assert.deepEqual(await first.run(workRef), { status: 'suspended', workRef, waitRev: 1 })
  assert.equal(engine.pendingChildren().length, 1)
  assert.equal(new SlotPool(db).inspect().available, 200)
  db.close()
  now += 90000
  db = new SqliteStore(path)
  engine = new WorkEngine(db, options)
  assert.equal(engine.scan()[0].status, 'waiting')
  const p = new Pipeline(engine, profile('v2'))
  assert.equal(engine.pendingChildren()[0].operationId, 'op-42')
  assert.equal(engine.receipt(workRef, 1, 'approval', true, { responder: 'owner', origin: 'observer' }), false)
  assert.equal(engine.receipt(workRef, 1, 'approval', true, { responder: 'owner' }), true)
  assert.equal(engine.receipt(workRef, 1, 'approval', true, { responder: 'owner' }), false)
  assert.equal(engine.receipt(workRef, 1, 'material', 'doc'), true)
  assert.equal(engine.receipt(workRef, 1, 'compress', 'ok', { responder: 'provider', operationId: 'op-41' }), false)
  assert.equal(engine.receipt(workRef, 1, 'compress', 'ok', { responder: 'provider', operationId: 'op-42' }), true)
  assert.equal(engine.pendingChildren().length, 0)
  assert.equal((await p.run(workRef)).status, 'suspended')
  assert.equal(engine.receipt(workRef, 0, 'manual', true), false)
  assert.equal(engine.receipt(workRef, 1, 'manual', true), true)
  allowed = false
  assert.deepEqual(await p.run(workRef), { status: 'failed', workRef, reason: 'WORK_DENIED' })
  allowed = true
  const a = p.run(workRef)
  const b = p.run(workRef)
  assert.deepEqual(await b, { status: 'failed', workRef, reason: 'WORK_NOT_READY' })
  assert.equal((await a).status, 'failed')
  assert.equal(engine.get(workRef).waiting, undefined)
  db.close()
  db = new SqliteStore(path)
  const retry = new Pipeline(new WorkEngine(db, options), profile('v3'))
  assert.deepEqual(await retry.run(workRef, { retry: true }), { status: 'completed', workRef, result: 'summary' })
  assert.equal(calls.size, 2)
  assert.equal(resumes, 1)
  assert.equal(collector, 1)
  assert.equal(renders, 2)
})

test('early child evidence, stale waits and old manual approval do not bypass a new suspension', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  const { workRef } = engine.accept(request)
  const t1 = engine.claim(workRef)
  const condition = { id: 'a', kind: 'child', operationId: 'job1', child: 'raw input' }
  engine.early(t1, condition, 42, { operationId: 'job1' })
  assert.throws(() => engine.early(t1, condition, 43, { operationId: 'job1' }), /RECEIPT_CONFLICT/)
  assert.equal(engine.suspend(t1, [condition]).status, 'ready')
  assert.deepEqual(engine.pendingChildren(), [])
  const t2 = engine.claim(workRef)
  assert.throws(() => engine.complete(t1, 'old'), /STALE_CALL/)
  const w = engine.suspend(t2, [{ id: 'a', kind: 'manual' }])
  assert.equal(engine.receipt(workRef, 1, 'a', true), false)
  assert.equal(engine.receipt(workRef, 2, 'a', true, { origin: 'ack' }), false)
  assert.throws(() => engine.cancel(workRef, 'stop', w.revision - 1), /STALE_CANCEL/)
  engine.cancel(workRef, 'stop', w.revision)
  assert.equal(engine.receipt(workRef, 2, 'a', true), false)
  assert.equal(engine.get(workRef).status, 'cancelled')
})

test('durable wait and child dispatch are atomic even when storage errors after writing the outbox', t => {
  class FaultDb extends SqliteStore {
    override set<T>(bucket: string, key: string, value: T) {
      super.set(bucket, key, value)
      if (bucket === 'kernel.work.dispatch') throw new Error('db full')
    }
  }
  const db = new FaultDb()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  const { workRef } = engine.accept(request)
  const ticket = engine.claim(workRef)
  assert.throws(() => engine.suspend(ticket, [{ id: 'a', kind: 'child', operationId: 'child', child: 1 }]), /db full/)
  assert.deepEqual(engine.pendingChildren(), [])
  assert.equal(engine.get(workRef).waitRev, 0)
  assert.equal(engine.check(ticket).status, 'running')
  assert.deepEqual(new SlotPool(db).inspect().running, [workRef])
  engine.cancel(workRef)
})

test('T16 clock, aborted calls, old writer fencing and non-refreshing absolute deadline', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let now = 0
  const engine = new WorkEngine(db, { now: () => now })
  const { workRef } = engine.accept({ ...request, deadline: 40000 })
  const call = engine.claim(workRef)
  assert.equal(call.expiresAt, 30000)
  now = 30000
  assert.throws(() => engine.complete(call, 'stale'), /CALL_EXPIRED/)
  const failed = engine.recover(workRef)
  assert.equal(failed.status, 'failed')
  engine.retry(workRef, failed.revision)
  const call2 = engine.claim(workRef)
  assert.equal(call2.expiresAt, 40000)
  engine.suspend(call2, [{ id: 'new', kind: 'job' }])
  now = 40000
  assert.equal(engine.receipt(workRef, 1, 'new', 1), false)
  assert.equal(engine.recover(workRef).status, 'expired')
  assert.deepEqual(engine.scan(), [])
  const fresh = engine.accept({ ...request, requestId: 'new' })
  let signal!: AbortSignal
  const run = new Pipeline(engine, {
    planRev: '1', steps: [{ id: 'wait', run: (_, context) => { signal = context.signal; return new Promise(() => {}) } }],
  }).run(fresh.workRef)
  engine.cancel(fresh.workRef)
  assert.equal(signal.aborted, true)
  assert.equal((await run).status, 'failed')
  assert.equal(engine.get(fresh.workRef).status, 'cancelled')
})

test('T16 partial checkpoint media, stale contexts and rechecking dependencies', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  for (const medium of ['Memory', 'Persistent'] as const) {
    const engine = new WorkEngine(db)
    const { workRef } = engine.accept({ ...request, requestId: medium })
    let deps = 1
    let calls = 0
    let previous!: StepContext
    const step: PipelineStep = {
      id: 'extract', dependencies: () => deps,
      run: (_, ctx) => {
        previous = ctx
        calls++
        if (calls === 1) {
          ctx.save('state', medium)
          throw new Error('stop')
        }
        if (calls === 2) {
          assert.equal(ctx.checkpoint, medium === 'Persistent' ? 'state' : undefined)
          deps++
          return 'outdated'
        }
        assert.equal(ctx.checkpoint, undefined)
        return 'new'
      },
    }
    const p = new Pipeline(engine, { planRev: '1', steps: [step] })
    assert.equal((await p.run(workRef)).status, 'failed')
    assert.throws(() => previous.save('late'), /STEP_FINISHED/)
    const next = new Pipeline(new WorkEngine(db), { planRev: '1', steps: [step] })
    assert.deepEqual(await next.run(workRef, { retry: true }), { status: 'failed', workRef, reason: 'DEPENDENCIES_CHANGED' })
    assert.deepEqual(await next.run(workRef, { retry: true }), { status: 'completed', workRef, result: 'new' })
  }
})

test('KX08 uncertain external effect with memory checkpoints is queried using the original operation', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const { workRef } = new WorkEngine(db).accept(request)
  let operation = ''
  let attempts = 0
  let resolved = false
  const step: PipelineStep = {
    id: 'send', checkpoint: 'Memory', effects: true,
    run: (_, ctx) => ctx.effect('email', { recipient: 'a' }),
  }
  const profile: PipelineProfile = {
    planRev: '1', steps: [step],
    effects: {
      async invoke(slot) {
        attempts++
        operation = slot.operationId
        throw new Error('lost reply')
      },
      async lookup(slot) {
        assert.equal(slot.operationId, operation)
        return resolved ? { resolved: true, result: 'confirmed' } : { resolved: false }
      },
    },
  }
  const retry = (p: PipelineProfile) => new Pipeline(new WorkEngine(db), p).run(workRef, { retry: true })
  assert.equal((await retry(profile)).status, 'failed')
  assert.deepEqual(await retry(profile), { status: 'failed', workRef, reason: 'EFFECT_PENDING_REVIEW' })
  const changed = { ...profile, planRev: '2', steps: [{ id: 'another', run: () => 1 }, step] }
  assert.deepEqual(await retry(changed), { status: 'failed', workRef, reason: 'OPERATION_CHANGED' })
  const renamed = { ...profile, planRev: '2', steps: [{ ...step, id: 'new-sender' }] }
  assert.deepEqual(await retry(renamed), { status: 'failed', workRef, reason: 'OPERATION_CHANGED' })
  const skipped = { ...profile, steps: [{ ...step, run: () => 'pretend it worked' }] }
  assert.deepEqual(await retry(skipped), { status: 'failed', workRef, reason: 'EFFECT_PENDING_REVIEW' })
  resolved = true
  assert.deepEqual(await retry(profile), { status: 'completed', workRef, result: 'confirmed' })
  assert.equal(attempts, 1)
})

test('a changed upstream result invalidates every old downstream checkpoint before a failed recomputation', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  const { workRef } = engine.accept(request)
  let input = 1
  let selections = 0
  let render = false
  const pipeline = new Pipeline(engine, {
    planRev: '1',
    steps: [
      { id: 'read', reusable: result => result === input, run: () => input },
      { id: 'format', run: x => {
        if (++selections === 2) throw new Error('interrupted')
        return 'value-' + x
      } },
      { id: 'render', run: x => {
        if (!render) throw new Error('not ready')
        return x
      } },
    ],
  })
  assert.equal((await pipeline.run(workRef)).status, 'failed')
  assert.throws(() => pipeline.clearCheckpoints(workRef), /WORK_STILL_ACTIVE/)
  input = 2
  assert.equal((await pipeline.run(workRef, { retry: true })).status, 'failed')
  render = true
  const expected = { status: 'completed', workRef, result: 'value-2' }
  assert.deepEqual(await pipeline.run(workRef, { retry: true }), expected)
  assert.equal(selections, 3)
  assert.equal(pipeline.clearCheckpoints(workRef), 3)
  assert.equal(pipeline.clearCheckpoints(workRef), 0)
  assert.deepEqual(await pipeline.run(workRef), expected)
  assert.equal(engine.accept(request).workRef, workRef)
})

test('KX08 a replacement cannot consume a suspended step with a different semantic version', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  const { workRef } = engine.accept(request)
  let resumes = 0
  const profile = (version: string): PipelineProfile => ({
    planRev: 'p' + version, suspendable: true, steps: [{
      id: 'wait', version, suspendable: true,
      run: (_, ctx) => ctx.resume ? ++resumes : ctx.suspend([{ id: 'a', kind: 'manual' }], null),
    }],
  })
  const original = new Pipeline(engine, profile('1'))
  await original.run(workRef)
  engine.receipt(workRef, 1, 'a', true)
  assert.deepEqual(await new Pipeline(engine, profile('2')).run(workRef),
    { status: 'failed', workRef, reason: 'STALE_CONTINUATION' })
  assert.equal(resumes, 0)
  assert.deepEqual(await original.run(workRef, { retry: true }), { status: 'completed', workRef, result: 1 })
})

test('post-call callback cannot report completion before the pending effect proves its outcome', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const engine = new WorkEngine(db)
  const { workRef } = engine.accept(request)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const p = new Pipeline(engine, { planRev: '1', steps: [{
    id: 'send', effects: true, run: (_, ctx) => {
      void ctx.effect('send', 'sample')
      return 'done'
    },
  }], effects: {
    invoke: async () => { await gate; throw new Error('unknown') },
    lookup: async () => ({ resolved: false }),
  } })
  const running = p.run(workRef)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(engine.get(workRef).status, 'running')
  release()
  assert.equal((await running).status, 'failed')
  assert.equal(engine.get(workRef).result, undefined)
})

test('T70 all-or-nothing admission with actual releasable holders, transactional rollback and eligibility', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const members = Array.from({ length: 198 }, (_, i) => 'a' + i)
  const next = ['b1', 'b2', 'b3', 'b4', 'b5']
  let allow = true
  const pool = new SlotPool(db, { eligible: () => allow })
  pool.request({ batchId: 'first', members })
  for (const independent of [[], members.slice(0, 2)]) {
    assert.throws(() => pool.request({ batchId: 'second', members: next, independent }), /CAPACITY_DEADLOCK/)
    assert.equal(pool.inspect().available, 2)
    assert.deepEqual(pool.inspect().pending, [])
  }
  const batch = { batchId: 'second', members: next, independent: members.slice(0, 3) }
  assert.equal(pool.request(batch), 'queued')
  assert.equal(pool.request(batch), 'queued')
  pool.release('a0')
  pool.release('a1')
  assert.equal(pool.inspect().available, 4)
  allow = false
  pool.release('a2')
  assert.equal(pool.inspect().available, 5)
  allow = true
  pool.recheck()
  assert.equal(pool.request(batch), 'admitted')
  assert.equal(pool.inspect().available, 0)
  assert.deepEqual(pool.inspect().pending, [])
  const handoff = new SlotPool(db, { name: 'other' })
  handoff.request({ batchId: 'parents', members: members.slice(0, 197) })
  handoff.start('a0', 'busy')
  const children = { batchId: 'children', members: next.slice(0, 4), surrender: ['a0'] }
  assert.throws(() => handoff.request(children), /STALE_HOLDER/)
  assert.throws(() => db.transaction(() => {
    handoff.request({ ...children, surrender: ['a1'] })
    throw new Error('rollback')
  }), /rollback/)
  assert.equal(handoff.inspect().available, 3)
  assert.equal(handoff.request({ ...children, surrender: ['a1'] }), 'admitted')
  assert.equal(handoff.inspect().available, 0)
})
