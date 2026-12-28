import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadWordVectors } from '../src/harness/rag/index.ts'
import type { ConditionEvidence } from '../src/harness/tasks/index.ts'
import { openComponentSet, type ComponentSetOptions } from '../src/host/component-set.ts'
import { openReceiptRole } from '../src/host/components/index.ts'
import { AssemblyHost } from '../src/kernel/assembly/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

type Components = Awaited<ReturnType<typeof openComponentSet>>
const accountId = 'p24-owner', scopeId = 'annual-report'
const context = { actorId: accountId, purpose: 'review', scopeId }
const vectors = loadWordVectors('3 2\n金额 1 0\namount 1 0\n资料 0 1', () => true)
const checkpoint = 'review:annual:1'
const approval = 'verified:approval:1'

function settings(): ComponentSetOptions {
  const tasks = {
    authorize: (request: { scopeId: string }) => request.scopeId === scopeId,
    canRelease: () => true,
  }
  const memory = { authorize: (ctx: typeof context) => ctx.actorId === accountId && ctx.scopeId === scopeId }
  return {
    accountId, context, now: () => 100, authorize: () => true,
    profiles: {
      scan: { memoryId: 'keyword/1', memory, tasks },
      priority: { memoryId: vectors.id, memory: { ...memory, embed: vectors.embed }, tasks },
    },
  }
}

async function fixture(t: TestContext, options = settings()) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-component-set-'))
  let db = SqliteStore.forAccount(dir.path, accountId)
  let set = await openComponentSet(db, options)
  const close = async () => {
    try { await set.close() } finally { db.close() }
  }
  t.after(async () => {
    try { await close() } finally { dir.remove() }
  })
  return {
    get db() { return db },
    get set() { return set },
    connect: () => SqliteStore.forAccount(dir.path, accountId),
    async restart(afterClose?: (directory: string) => void) {
      await close()
      afterClose?.(dir.path)
      db = SqliteStore.forAccount(dir.path, accountId)
      return set = await openComponentSet(db, options)
    },
  }
}

function dispatch(set: Components, id: string, priority = 0) {
  const result = set.scheduler.dispatch({
    sourceId: accountId, requestId: 'dispatch:' + id, roundId: '2026',
    tasks: [{ id, priority, requirement: '复核年报', assignee: accountId }],
  })
  assert.equal(result.status, 'admitted')
}

function prepare(set: Components) {
  const memory = set.memory
  memory.ensureScope(context)
  const draft = memory.propose(context, { text: '金额按元列示', extensions: { format: 'money/2' } })
  const first = memory.confirm(context, draft.id, draft.version)
  const edit = memory.edit(context, first.id, first.version, { text: '金额按万元列示' })
  dispatch(set, 'review')
  const ticket = set.scheduler.claim('review', accountId, 'run:1')
  const work = { scopeId, workId: ticket.workId, attempt: ticket.attempt }
  const wait = { id: edit.id, revision: edit.version, step: 'memory.confirm', operationId: checkpoint }
  const evidence = { id: 'confirm', proof: approval, wait,
    revision: ticket.revision, assignmentRev: ticket.assignmentRev, inputRevision: ticket.inputRevision }
  set.receive('early', { ...work, ref: approval })
  set.scheduler.suspend(ticket, [wait, { id: 'manual', revision: 1 }], checkpoint)
  return { work, first, edit, wait, ticket, evidence }
}

// The new process knows only the directory and the trusted profile catalogue.
// It exits immediately after the commit, with neither a clean stop nor a new projection.
if (process.argv[2] === '--resume-component-set') {
  const db = SqliteStore.forAccount(process.argv[3], accountId)
  let authorized = false
  const config = settings()
  config.profiles.priority.memory.authorize = (_, action) => action !== 'confirm' || authorized
  const set = await openComponentSet(db, config)
  assert.equal(set.inspect().memoryId, vectors.id)
  assert.equal(set.inspect().implementation, 'priority')
  assert.deepEqual(set.scheduler.ready(accountId).map(row => row.id), ['urgent', 'ordinary'])
  const job = set.scheduler.get('review', accountId)
  assert.equal(job.status, 'PAUSED')
  const [pending] = set.memory.pending(context)
  assert.equal(job.waits[0].id, pending.id)
  assert.equal(set.memory.lookup(context, 'amount').items[0].id, pending.recordId)
  assert.equal(await set.next(), null)
  set.wait('join', { scopeId, workId: job.workId, attempt: job.attempt, ref: job.checkpoint!, priority: 8 })
  const match = await set.next()
  assert.ok(match)
  const evidence = db.get<ConditionEvidence>('test.verified', match.receiptRef)!
  assert.equal(evidence.wait.id, pending.id)
  const position = set.inspect().position
  assert.throws(() => set.confirmMemoryReview('urgent', match, evidence), /Stale task checkpoint/)
  assert.throws(() => set.confirmMemoryReview('review', match, { ...evidence,
    wait: { ...evidence.wait, revision: pending.version + 1 } }), /Stale memory approval/)
  assert.throws(() => set.confirmMemoryReview('review', match, evidence), { code: 'denied' })
  assert.equal(set.inspect().position, position)
  assert.deepEqual(set.scheduler.get(job.id, accountId), job)
  assert.deepEqual(await set.next(), match)
  authorized = true
  assert.deepEqual(set.confirmMemoryReview('review', match, evidence), { duplicate: false, position: position + 1 })
  process.exit(73)
} else {
  test('P24 · swap two live services, restart a separate process, lose its projection and recover exactly once', async t => {
    let time = 98
    const local = await fixture(t, { ...settings(), now: () => time })
    const { set } = local
    const { first, edit, work, ticket, wait, evidence } = prepare(set)
    local.db.set('test.verified', approval, evidence)
    const memory = set.memory, scheduler = set.scheduler
    const old = memory.propose(context, { text: '待删除资料' }, { originId: 'origin:removed' })
    const removed = memory.confirm(context, old.id, old.version)
    const stale = memory.snapshot(context)
    const deletion = memory.requestDelete(context, removed.id, removed.version)
    const tombstone = memory.confirm(context, deletion.id, deletion.version)
    const obsolete = { scopeId, workId: 'withdrawn', attempt: 1, ref: 'obsolete:checkpoint' }
    set.wait('obsolete', obsolete)
    set.receive('late', { ...obsolete, ref: 'obsolete:reply' })
    assert.equal((await set.next())?.workId, obsolete.workId)
    set.withdraw('withdraw', obsolete, 'wait', 'deleted:1')
    dispatch(set, 'ordinary')
    time = 99
    dispatch(set, 'urgent', 10)
    time = 100
    assert.deepEqual(scheduler.ready(accountId).map(row => row.id), ['ordinary', 'urgent'])
    assert.deepEqual(memory.lookup(context, 'amount').items, [])
    assert.equal(scheduler.get('review', accountId).status, 'PAUSED')
    const before = set.inspect()
    const after = await set.replace('priority', before.bindingId)
    assert.equal(after.position, before.position)
    assert.equal(after.generation, before.generation + 1)
    assert.notEqual(after.bindingId, before.bindingId)
    assert.equal(after.memoryId, vectors.id)
    assert.throws(() => memory.pending(context), { code: 'stale' })
    assert.throws(() => scheduler.resume('review', accountId, wait), /Stale component set/)
    assert.throws(() => set.scheduler.submit(ticket, { ref: 'obsolete', version: '1' }), /attempt/)

    const resumed = await local.restart(directory => {
      const child = spawnSync(process.execPath, [import.meta.filename, '--resume-component-set', directory], {
        encoding: 'utf8', windowsHide: true, timeout: 20_000,
      })
      assert.equal(child.status, 73, child.error?.message ?? child.stderr + child.stdout)
    })
    assert.deepEqual(resumed.inspect(), { ...after, position: after.position + 2 })
    const match = { ...work, waitRef: checkpoint, receiptRef: approval, bindingId: after.bindingId }
    assert.deepEqual(resumed.confirmMemoryReview('review', match, evidence),
      { duplicate: true, position: after.position + 2 })
    assert.throws(() => resumed.confirmMemoryReview('review', match, { ...evidence, id: 'new-id' }), /Stale role record/)
    assert.throws(() => resumed.confirmMemoryReview('review', match, { ...evidence, inputRevision: 42 }),
      /Conflicting memory approval replay/)
    assert.equal(resumed.receive('early', { ...work, ref: approval }).duplicate, true)
    assert.equal(resumed.wait('obsolete', obsolete).duplicate, true)
    assert.throws(() => resumed.wait('new-wait', obsolete), /Stale role record/)
    assert.equal(await resumed.next(), null)

    const job = resumed.scheduler.get('review', accountId)
    assert.equal(job.status, 'PAUSED')
    assert.deepEqual(job.released, [wait])
    assert.deepEqual(job.waits, [{ id: 'manual', revision: 1 }])
    assert.equal(job.conditions.length, 1)
    assert.equal(resumed.scheduler.facts(accountId).filter(f => f.kind === 'condition').length, 1)
    assert.deepEqual(resumed.memory.pending(context), [])
    assert.deepEqual(resumed.memory.history(context, first.id).map(row => row.text),
      ['金额按元列示', '金额按万元列示'])
    assert.equal(resumed.memory.confirm(context, edit.id, edit.version).version, 2)
    assert.deepEqual(resumed.memory.confirm(context, deletion.id, deletion.version), tombstone)
    assert.throws(() => resumed.memory.restore(context, stale.frame, stale.manifest), { code: 'gap' })
    assert.equal(resumed.memory.sourceState(context, 'origin:removed'), 'excluded')
    assert.deepEqual(resumed.memory.history(context, removed.id), [])
    assert.ok(!JSON.stringify(resumed.memory.snapshot(context)).includes('待删除资料'))
    const back = await resumed.replace('scan', after.bindingId)
    const again = await local.restart()
    assert.deepEqual(again.inspect(), back)
    assert.equal(await again.next(), null)
    assert.deepEqual(again.memory.lookup(context, 'amount').items, [])
    assert.deepEqual(again.memory.confirm(context, deletion.id, deletion.version), tombstone)
    again.scheduler.resume(job.id, accountId, job.waits[0])
    const next = again.scheduler.claim(job.id, accountId, 'run:2')
    assert.equal(next.attempt, 2)
    assert.equal(again.scheduler.submit(next, { ref: 'report', version: '2' }).status, 'DONE')
  })

  test('P24 · unsupported memory versions, failed trial and late write failure all keep the old pair usable', async t => {
    const config = settings()
    let compatible = false
    config.profiles.priority.memory.understands = row => compatible || row.extensions?.format !== 'money/2'
    const local = await fixture(t, config)
    const { set } = local
    const { edit, work, evidence } = prepare(set)
    set.wait('join', { ...work, ref: checkpoint })
    const before = set.inspect()
    const memory = set.memory, scheduler = set.scheduler
    const oldChoice = await set.next()
    assert.ok(oldChoice)
    async function unchanged() {
      assert.deepEqual(set.inspect(), before)
      assert.equal(set.memory, memory)
      assert.equal(set.scheduler, scheduler)
      assert.deepEqual(memory.pending(context), [edit])
      assert.equal(scheduler.get('review', accountId).status, 'PAUSED')
      assert.deepEqual(await set.next(), oldChoice)
    }
    await assert.rejects(set.replace('priority', before.bindingId), { code: 'incompatible' })
    await unchanged()
    compatible = true
    const start = AssemblyHost.prototype.start
    const broken = t.mock.method(AssemblyHost.prototype, 'start', async function (this: AssemblyHost) {
      if (this.trial) throw new Error('interrupted trial')
      return start.call(this)
    })
    await assert.rejects(set.replace('priority', before.bindingId), /interrupted trial/)
    broken.mock.restore()
    await unchanged()
    const write = local.db.set.bind(local.db)
    const fault = t.mock.method(local.db, 'set', (bucket: string, id: string, value: unknown) => {
      if (bucket === 'host.components.sets') throw new Error('publication interrupted')
      write(bucket, id, value)
    })
    await assert.rejects(set.replace('priority', before.bindingId), /publication interrupted/)
    fault.mock.restore()
    await unchanged()
    const restarted = await local.restart()
    assert.deepEqual(restarted.inspect(), before)
    assert.equal(restarted.confirmMemoryReview('review', oldChoice, evidence).duplicate, false)
    assert.equal(await restarted.next(), null)
  })

  test('P24 · require quiescence, include concurrent writes and refuse a downgrade with a delayed wait', async t => {
    const local = await fixture(t)
    const { set } = local
    const { work, edit, evidence } = prepare(set)
    dispatch(set, 'other')
    const running = set.scheduler.claim('other', accountId, 'other:1')
    const before = set.inspect()
    await assert.rejects(set.replace('priority', before.bindingId), /Quiesce all attempts/)
    assert.deepEqual(set.inspect(), before)
    set.scheduler.submit(running, { ref: 'other:result', version: '1' })
    const switching = set.replace('priority', before.bindingId)
    set.wait('during', { ...work, ref: checkpoint })
    const latest = set.memory.amend(context, edit.id, edit.version, { text: '金额按千元列示' })
    const after = await switching
    assert.equal(after.position, before.position + 1)
    assert.deepEqual(set.memory.pending(context), [latest])
    const match = await set.next()
    assert.ok(match)
    assert.throws(() => set.confirmMemoryReview('review', match, evidence), { code: 'changed' })
    assert.deepEqual(await set.next(), match)
    set.wait('deferred', { scopeId, workId: 'future', attempt: 1, ref: 'until:200', notBefore: 200 })
    const current = set.inspect()
    await assert.rejects(set.replace('scan', current.bindingId), /Unsupported role schema work:2/)
    const restarted = await local.restart()
    assert.deepEqual(restarted.inspect(), current)
    assert.deepEqual(await restarted.next(), match)
    assert.deepEqual(restarted.memory.pending(context), [latest])
    assert.equal(restarted.scheduler.get('review', accountId).conditions.length, 0)
  })

  test('P24 · a stale writer, an isolated matcher and pre-reassignment evidence cannot move the new task', async t => {
    const local = await fixture(t)
    const { set, db } = local
    const { work, evidence, edit } = prepare(set)
    set.wait('join', { ...work, ref: checkpoint })
    const before = set.inspect()
    const other = await openComponentSet(db, settings())
    const isolated = await openReceiptRole(db, settings())
    try {
      await assert.rejects(isolated.replace('priority', before.bindingId), /bound component set together/)
      assert.deepEqual(set.inspect(), before)
      const staleTasks = other.scheduler
      await set.replace('priority', before.bindingId)
      assert.throws(() => staleTasks.resume('review', accountId, evidence.wait), /Stale component set/)
      await assert.rejects(other.next(), /Stale receipt binding/)
    } finally {
      await other.close()
      await isolated.close()
    }
    const match = await set.next()
    assert.ok(match)
    set.scheduler.reassign('review', accountId, 'new-writer', evidence.assignmentRev)
    assert.throws(() => set.confirmMemoryReview('review', match, evidence), /Stale condition/)
    assert.deepEqual(await set.next(), match)
    assert.deepEqual(set.memory.pending(context), [edit])
    assert.equal(set.scheduler.get('review', accountId).conditions.length, 0)
    const mismatch = settings()
    mismatch.profiles.priority.memoryId = 'unknown-version'
    await assert.rejects(openComponentSet(db, mismatch), /Component binding mismatch/)
    assert.deepEqual(await set.next(), match)
  })

  test('P24 · a failed private projection rebuild cannot return a consumed pair or undo the correction', async t => {
    const local = await fixture(t)
    const { set, db } = local
    const { work, evidence, first } = prepare(set)
    set.wait('join', { ...work, ref: checkpoint })
    await set.replace('priority', set.inspect().bindingId)
    const match = await set.next()
    assert.ok(match)
    set.confirmMemoryReview('review', match, evidence)
    const read = db.get.bind(db)
    const unavailable = t.mock.method(db, 'get', (bucket: string, id: string) => {
      if (bucket.startsWith('host.components.receipts.')) throw new Error('rebuild interrupted')
      return read(bucket, id)
    })
    await assert.rejects(set.next(), /rebuild interrupted/)
    unavailable.mock.restore()
    const recovered = await local.restart()
    assert.equal(await recovered.next(), null)
    assert.equal(recovered.confirmMemoryReview('review', match, evidence).duplicate, true)
    assert.equal(recovered.memory.history(context, first.id).length, 2)
    assert.equal(recovered.scheduler.get('review', accountId).conditions.length, 1)
  })

  test('P24 · two SQLite connections select the same pair but commit one condition and one memory revision', async t => {
    const local = await fixture(t)
    const { set } = local
    const { work, evidence, first } = prepare(set)
    set.wait('join', { ...work, ref: checkpoint })
    await set.replace('priority', set.inspect().bindingId)
    const db = local.connect()
    const second = await openComponentSet(db, settings())
    try {
      const [a, b] = await Promise.all([set.next(), second.next()])
      assert.ok(a && b)
      assert.deepEqual(a, b)
      const committed = second.confirmMemoryReview('review', b, evidence)
      assert.equal(committed.duplicate, false)
      assert.deepEqual(set.confirmMemoryReview('review', a, evidence), { ...committed, duplicate: true })
      assert.equal(set.scheduler.get('review', accountId).conditions.length, 1)
      assert.equal(second.memory.history(context, first.id).length, 2)
      assert.equal(await set.next(), null)
      assert.equal(await second.next(), null)
    } finally {
      await second.close()
      db.close()
    }
  })
}
