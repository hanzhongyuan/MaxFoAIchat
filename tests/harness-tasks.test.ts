import { test } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { affectedTasks, GoalManager, TaskReviewer, TaskScheduler, TaskTransitions } from '../src/harness/tasks/index.ts'
import { EventBus } from '../src/kernel/events/index.ts'
import type { Dispatch, SchedulerOptions, TaskComparison, TaskSpec } from '../src/harness/tasks/index.ts'

const manager = 'manager'
const author = 'writer'
const opts: SchedulerOptions = {
  scopeId: 'project', now: () => 300, authorize: () => true, canRelease: () => true,
}

function setup(t: TestContext, options: Partial<SchedulerOptions> = {}) {
  const db = new SqliteStore()
  t.after(() => db.close())
  const scheduler = new TaskScheduler(db, { ...opts, ...options })
  return { db, s: scheduler, goals: new GoalManager(db, scheduler, { now: () => 300 }),
    review: new TaskReviewer(db, scheduler, { now: () => 300 }) }
}
const spec = (id: string, extra: Partial<TaskSpec> = {}): TaskSpec =>
  ({ id, assignee: author, requirement: '核对本月销售额', ...extra })
const plan = (tasks: TaskSpec[], requestId = 'request', roundId = 'december'): Dispatch =>
  ({ sourceId: manager, requestId, roundId, tasks })
const after = (...taskIds: string[]) => ({ dependencies: taskIds.map(taskId => ({ taskId })) })
const batch = (n: number, prefix = 'item') => Array.from({ length: n }, (_, i) => spec(prefix + i))
const result = (id: string, version = 'v1') => ({ ref: 'output:' + id, version })
function finish(s: TaskScheduler, taskId: string) {
  return s.submit(s.claim(taskId, author, 'r:' + taskId), result(taskId))
}

test('P02/HX04 direct request, administrator replay, echo and independent same-text work', t => {
  const { s, review } = setup(t)
  const original = plan([spec('task')])
  const first = s.dispatch(original)
  assert.equal(first.status, 'admitted')
  assert.throws(() => s.dispatch({ ...original, origin: 'observer' }), /observer/)
  for (let i = 0; i < 20; i++) {
    assert.equal(s.dispatch({ ...original, actorId: 'reviewer', origin: 'review' }).id, first.id)
  }
  assert.equal(s.dispatch({ ...original, origin: 'echo' }).id, first.id)
  assert.throws(() => s.dispatch({ ...original, origin: 'echo', requestId: 'not-received' }), /Echo/)
  assert.throws(() => s.dispatch(plan([spec('task', { requirement: 'changed' })])), /conflict/)
  s.dispatch(plan([spec('other')], 'new'))
  assert.deepEqual(s.list(manager).map(t => t.id), ['task', 'other'])
  assert.equal(review.groups(manager, 'december')[0].items.length, 2)
  assert.equal(s.facts(manager).length, 2)
})

test('T68 A–F gate waits for acceptance, concurrent claim and old ticket are rejected', t => {
  const { s } = setup(t)
  s.dispatch(plan([
    spec('A'), spec('B', after('A')), spec('C', after('B')), spec('D', { ...after('A'), acceptance: true }),
    spec('E', after('B', 'D')), spec('F', after('C', 'E')),
  ]))
  assert.deepEqual(s.ready(author).map(t => t.id), ['A'])
  finish(s, 'A')
  finish(s, 'B')
  assert.equal(finish(s, 'D').status, 'WAITING_ACCEPT')
  assert.deepEqual(s.ready(author).map(t => t.id), ['C'])
  assert.throws(() => s.claim('E', author, 'premature'), /not ready/)
  s.accept('D', manager, 'v1', 'checked')
  s.accept('D', manager, 'v1', 'checked')
  const first = s.claim('E', author, 'main')
  assert.throws(() => s.claim('E', author, 'second'), /not ready/)
  s.submit(first, result('E'))
  assert.throws(() => s.submit(first, result('changed')), /attempt/)
  finish(s, 'C')
  assert.equal(finish(s, 'F').status, 'DONE')
  assert.equal(s.stats(manager).occupied, 0)
})

test('T69 impossibility propagates according to ALL/ANY, failure is not cancellation', t => {
  const { s } = setup(t)
  s.dispatch(plan([
    spec('A'), spec('B', { dependencies: [{ taskId: 'A', outcome: 'FAILED' }] }),
    spec('C', { ...after('B', 'A'), mode: 'ANY' }), spec('D', after('B', 'A')),
    spec('E', { dependencies: [{ taskId: 'B', outcome: 'FINISHED' }] }),
    spec('F', { dependencies: [{ taskId: 'B', outcome: 'FAILED' }] }),
    spec('G', { dependencies: [{ taskId: 'C', outcome: 'FAILED' }] }),
  ]))
  finish(s, 'A')
  for (const id of ['B', 'D', 'F']) assert.equal(s.get(id, author).status, 'SKIPPED')
  assert.deepEqual(s.ready(author).map(t => t.id), ['C', 'E'])
  s.fail(s.claim('C', author, 'r'), 'irrecoverable')
  assert.equal(s.get('G', manager).status, 'CONFIRMED')
})

test('invalid, hidden and inherited cycles never partially enter a plan', t => {
  const { s } = setup(t, { maxDepth: 2 })
  assert.throws(() => s.dispatch(plan([spec('a', after('b')), spec('b', after('a'))])), /Cyclic/)
  assert.throws(() => s.dispatch(plan([spec('a', after('missing'))])), /Missing/)
  assert.throws(() => s.dispatch(plan([spec('a'), spec('b', { parentId: 'a', ...after('a') })])), /ancestor/)
  assert.throws(() => s.dispatch(plan([spec('a', after('c')), spec('b', { parentId: 'a' }), spec('c', after('b'))])), /Cyclic/)
  assert.throws(() => s.dispatch(plan([spec('a'), spec('b', { parentId: 'a' }), spec('c', { parentId: 'b' })])), /depth/)
  assert.equal(s.list(manager).length, 0)
  assert.equal(s.planVersion('december', manager), 0)
})

test('T70 198 occupied + 5 queued, then three releases admit the entire batch once', t => {
  const { s } = setup(t)
  s.dispatch(plan(batch(198)))
  const candidate = plan(batch(5, 'next'), 'second')
  assert.equal(s.dispatch(candidate).status, 'queued')
  finish(s, 'item0')
  finish(s, 'item1')
  assert.equal(s.stats(manager).free, 4)
  assert.equal(s.list(manager).filter(t => t.id.startsWith('next') && t.admitted).length, 0)
  finish(s, 'item2')
  assert.equal(s.dispatch(candidate).status, 'admitted')
  assert.equal(s.stats(manager).occupied, 200)
  assert.equal(s.list(manager).filter(t => t.id.startsWith('next') && t.admitted).length, 5)
  assert.equal(s.dispatch(plan(batch(201, 'excess'), 'excess')).status, 'rejected')
  assert.equal(s.stats(manager).queued, 0)
})

test('T70 dynamic split returns a reliably suspended parent slot but not before acknowledgment', t => {
  let safe = false
  const { s } = setup(t, { canRelease: () => safe })
  s.dispatch(plan(batch(197)))
  const old = s.claim('item0', author, 'running')
  const split: Dispatch = { ...plan(batch(4, 'child'), 'split'), expectedPlanVersion: 1,
    amendments: [{ taskId: 'item0', revision: 1, waitFor: ['child0', 'child1', 'child2', 'child3'],
      checkpoint: 'checkpoint-1', basis: 'approved split' }] }
  assert.throws(() => s.dispatch(split), /not released/)
  assert.equal(s.stats(manager).occupied, 197)
  safe = true
  assert.equal(s.dispatch(split).status, 'admitted')
  assert.equal(s.stats(manager).occupied, 200)
  assert.equal(s.get('item0', author).status, 'BLOCKED')
  assert.throws(() => s.submit(old, result('x')), /attempt/)
  for (const { id } of split.tasks) finish(s, id)
  assert.equal(s.get('item0', author).status, 'CONFIRMED')
  assert.equal(s.claim('item0', author, 'new').attempt, 2)
})

test('T70 only two independently releasable slots cannot meet a deficit of three', t => {
  const { s } = setup(t)
  s.dispatch(plan(batch(198)))
  const split: Dispatch = { ...plan(batch(5, 'child'), 'split'), expectedPlanVersion: 1,
    amendments: batch(196).map(row => ({ taskId: row.id, revision: 1, waitFor: ['child0'], basis: 'split' })) }
  assert.equal(s.dispatch(split).status, 'rejected')
  assert.equal(s.list(manager).length, 198)
  assert.deepEqual(s.get('item0', author).childrenToRun, [])
  assert.equal(s.planVersion('december', manager), 1)
  assert.equal(s.stats(manager).occupied, 198)
  finish(s, 'item0')
  finish(s, 'item1')
  finish(s, 'item2')
  assert.equal(s.dispatch(split).status, 'rejected')
  assert.equal(s.list(manager).length, 198)
})

test('T71 quarantine is limited to the authorized waiting batch and cannot raise capacity', t => {
  const { s, review } = setup(t, { capacity: 1, authorize: a => a.action !== 'quarantine' || a.actorId === 'controller' })
  s.dispatch(plan([spec('a')]))
  s.dispatch(plan([spec('b')], 'b'))
  assert.throws(() => s.restrict('other', manager, 'b', 'q', 'e'), /authorized/)
  s.restrict('controller', manager, 'b', 'q', 'independent-rejection-evidence')
  finish(s, 'a')
  assert.equal(review.inspect(manager).waiting[0].reason, 'restricted')
  assert.equal(s.stats(manager).capacity, 1)
  s.dispatch(plan([spec('c')], 'another'))
  assert.equal(s.get('c', author).admitted, true)
  s.unrestrict('controller', manager, 'b', 'wrong')
  finish(s, 'c')
  assert.equal(s.get('b', author).admitted, false)
  s.unrestrict('controller', manager, 'b', 'q')
  s.unrestrict('controller', manager, 'b', 'q')
  assert.equal(s.get('b', author).admitted, true)
})

test('P03, HX03 and AR08 durable waits are scoped to task, branch, operation and revision', t => {
  const root = mkdtempSync(join(tmpdir(), 'tasks-'))
  const path = join(root, 'durable.sqlite')
  let store = new SqliteStore(path)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  let s = new TaskScheduler(store, opts)
  s.dispatch(plan([spec('a'), spec('b')]))
  const manual = { id: 'pause', revision: 1 }
  const approval = { id: 'approval', step: 'review', revision: 2, operationId: 'V2' }
  const input = { id: 'missing-file', revision: 1 }
  s.pause('b', manager, approval)
  s.suspend(s.claim('a', author, 'run1'), [manual, approval, input, input], 'ref:cursor')
  assert.equal(s.stats(manager).occupied, 0)
  store.close()
  store = new SqliteStore(path)
  s = new TaskScheduler(store, opts)
  s.resume('b', manager, approval)
  s.resume('b', manager, approval)
  s.resume('a', manager, input)
  s.resume('a', manager, { ...approval, revision: 1 })
  s.resume('a', manager, { ...approval, operationId: 'V1' })
  assert.equal(s.get('a', manager).waits.length, 2)
  s.resume('a', manager, approval)
  s.pause('a', manager, approval)
  assert.equal(s.get('a', manager).status, 'PAUSED')
  s.resume('a', manager, manual)
  s.resume('a', manager, manual)
  assert.equal(s.get('a', manager).checkpoint, 'ref:cursor')
  assert.equal(s.claim('a', author, 'run2').attempt, 2)
  assert.throws(() => s.claim('a', author, 'another'), /not ready/)
})

test('P12 handoff fences stale submissions; new owner checks missing and late evidence', t => {
  const { s } = setup(t)
  const inputs = [{ sourceId: 'source', ...result('source') }]
  s.dispatch(plan([spec('a', { inputVersions: inputs })]))
  const first = s.claim('a', author, 'run1')
  const update = { id: 'proof-20', part: '20', inputs, result: result('20'), evidence: 'checked' }
  s.saveProgress(first, update)
  s.reassign('a', manager, 'new', 1)
  assert.throws(() => s.submit(first, result('old')), /attempt/)
  assert.throws(() => s.reassign('a', manager, 'another', 1), /assignment/)
  const fresh = s.claim('a', 'new', 'run2')
  const late = { ...update, id: 'proof-21', part: '21', actorId: author, result: result('21'), inputRevision: 1 }
  assert.throws(() => s.adopt(fresh, { ...late, inputs: [] }), /input revision/)
  s.adopt(fresh, late)
  s.adopt(fresh, late)
  assert.equal(s.get('a', manager).progress.length, 2)
  s.adopt(fresh, { ...late, id: 'another-proof', result: result('conflict') })
  assert.equal(s.get('a', manager).status, 'PAUSED')
  assert.equal(s.get('a', manager).progress.length, 3)
})

test('acceptance, final effect, late receipt and rework have separate identities', t => {
  const { s } = setup(t)
  const delivery = { target: 'folder/reports', baseline: 'file-v0' }
  s.dispatch(plan([spec('a', { acceptance: true, delivery }), spec('b', after('a'))]))
  const intent = { ...delivery, ...result('a'), operationId: 'release1' }
  finish(s, 'a')
  assert.throws(() => s.beginDelivery('a', manager, intent), /not authorized/)
  s.accept('a', manager, 'v1', 'accepted')
  assert.equal(s.get('b', manager).status, 'BLOCKED')
  assert.throws(() => s.beginDelivery('a', manager, { ...intent, baseline: 'different' }), /not authorized/)
  s.beginDelivery('a', manager, intent)
  s.receipt('a', manager, { ...intent, state: 'unknown', evidence: 'lost' })
  assert.equal(s.get('a', manager).status, 'CHECKING')
  assert.throws(() => s.beginDelivery('a', manager, intent), /not authorized/)
  const confirmed = { ...intent, state: 'confirmed' as const, evidence: 'receipt', result: result('delivered') }
  s.receipt('a', manager, confirmed)
  s.receipt('a', manager, confirmed)
  assert.equal(s.get('a', manager).status, 'DONE')
  assert.equal(s.get('b', manager).status, 'CONFIRMED')

  s.dispatch(plan([spec('early', { acceptance: true, delivery })], 'early'))
  finish(s, 'early')
  s.receipt('early', manager, { ...confirmed, ...result('early'), operationId: 'release2' })
  assert.equal(s.get('early', manager).status, 'WAITING_ACCEPT')
  assert.equal(s.accept('early', manager, 'v1', 'accepted').status, 'DONE')

  s.dispatch(plan([spec('change', { acceptance: true }), spec('later', after('change'))], 'change'))
  finish(s, 'change')
  s.requestChanges('change', manager, 'v1', 'wrong unit')
  assert.equal(s.get('later', manager).status, 'BLOCKED')
  s.rework('change', manager, 'v1', 'fix')
  const ticket = s.claim('change', author, 'run2')
  assert.throws(() => s.submit(ticket, result('change')), /already used/)
  s.submit(ticket, result('change', 'v2'))
  assert.throws(() => s.accept('change', manager, 'v1', 'stale'), /version mismatch/)
  s.accept('change', manager, 'v2', 'accepted')
  assert.equal(s.get('later', manager).status, 'CONFIRMED')
})

test('ANY pins the actual consumed result; an authorized equivalent is an explicit input revision', t => {
  let revoked = false
  const { s } = setup(t, { validity: t => t.id === 'a' && revoked ? 'invalid' : 'valid' })
  s.dispatch(plan([spec('a'), spec('b'), spec('use', {
    dependencies: [{ taskId: 'a', needsResult: true, substitutes: ['b'] }, { taskId: 'b', needsResult: true }],
    mode: 'ANY',
  }), spec('wait', { dependencies: [{ taskId: 'a', outcome: 'FINISHED' }] })]))
  finish(s, 'a')
  const first = s.claim('use', author, 'run1')
  finish(s, 'b')
  assert.equal(s.get('use', author).selections[0].taskId, 'a')
  assert.deepEqual(affectedTasks(s.list(manager), [{ sourceId: 'a', version: 'v1' }]), ['use'])
  revoked = true
  assert.throws(() => s.submit(first, result('invalid')), /attempt|Blocked/)
  s.stopped('use', manager, first.attempt, 'checkpoint-1')
  s.replaceInput('use', manager, 1, 'b', 'equivalent and approved')
  assert.equal(s.get('use', author).selections[0].taskId, 'b')
  assert.equal(s.claim('use', author, 'run2').inputRevision, 2)
})

test('active resource and concurrency limits, aggregate and cancellation stay independent', t => {
  const { s } = setup(t, { concurrency: 2 })
  s.dispatch(plan([spec('parent', { container: true }),
    spec('a', { parentId: 'parent', readResources: ['file'] }),
    spec('b', { parentId: 'parent', readResources: ['file'] }),
    spec('c', { writeResources: ['file'] }), spec('other'),
    spec('shared', { parentId: 'parent', sharedWith: ['other'] })]))
  assert.equal(s.stats(manager).occupied, 5)
  const first = s.claim('a', author, 'r1')
  assert.throws(() => s.claim('c', author, 'write'), /resource/)
  s.claim('b', author, 'r2')
  assert.throws(() => s.claim('other', author, 'r3'), /limit/)
  s.cancel('parent', manager, 'stop')
  assert.throws(() => s.submit(first, result('stale')), /attempt/)
  assert.equal(s.get('b', manager).status, 'CANCELLED')
  assert.equal(s.get('shared', manager).parentId, 'other')
  assert.equal(s.get('shared', manager).status, 'CONFIRMED')
  assert.equal(s.stats(manager).running, 0)
})

test('default policy denies, stale leases fail closed, and scopes never share records', t => {
  let now = 0
  const { db, s } = setup(t, { now: () => now, leaseMs: 5 })
  s.dispatch(plan([spec('x')]))
  const denied = new TaskScheduler(db, { scopeId: 'project' })
  assert.deepEqual(denied.list(manager), [])
  assert.throws(() => denied.dispatch(plan([spec('x')])), /authorized/)
  const other = new TaskScheduler(db, { ...opts, scopeId: 'other' })
  assert.deepEqual(other.list(manager), [])
  const ticket = s.claim('x', author, 'r')
  now = 5
  assert.throws(() => s.submit(ticket, result('x')), /attempt/)
  s.stopped('x', manager, 1, 'host-confirmed')
  assert.equal(finish(s, 'x').status, 'DONE')
})

test('P29 clarification binds the original request only after scope is known', t => {
  const { s } = setup(t)
  const clarify = plan([spec('reportA.chapter3', { requirement: '译甲报告第三章' })], 'question1/part1')
  assert.throws(() => s.dispatch({ ...clarify, origin: 'echo' }), /Echo/)
  assert.deepEqual(s.list(manager), [])
  s.dispatch(clarify)
  s.dispatch({ ...clarify, origin: 'review' })
  assert.deepEqual(s.ready(author).map(t => t.id), ['reportA.chapter3'])
})

test('grouping excludes independent responsibilities, counts only conflicted whole ranges', t => {
  const { s, review } = setup(t)
  const divided = (id: string, range: TaskComparison['range'], independentResult?: string) => spec(id, {
    comparison: { object: 'sheet', version: '3', range, operation: 'sum', output: 'delta', division: {
      planItem: id, independentResult,
    } },
  })
  s.dispatch(plan([
    ...batch(10).map(t => divided(t.id, t.id)),
    divided('a', 'same'), divided('b', 'same'),
    divided('x', { first: 1, last: 100 }), divided('y', { first: 81, last: 180 }),
    divided('i', 'verify', 'A'), divided('j', 'verify', 'B'),
  ]))
  const rows = review.groups(manager, 'december')
  assert.deepEqual(rows.map(g => g.items.map(t => t.id)), [['a', 'b'], ['x'], ['y']])
})

test('same round counts independent completed tasks, >10 only reports; model cannot stall execution', async t => {
  const { s, review } = setup(t)
  let calls = 0
  const model = async () => {
    calls++
    return { suspects: ['item0', 'item1'], reason: 'possible duplicate' }
  }
  s.dispatch(plan(batch(10)))
  for (const row of s.list(manager)) finish(s, row.id)
  s.dispatch(plan([spec('different', { requirement: '核对 本月销售额' })], 'other'))
  assert.deepEqual(await review.review(manager, 'december', model), [])
  assert.equal(calls, 0)
  s.dispatch(plan([spec('extra', { requirement: '\r\n 核对本月销售额  \n' })], 'eleventh'))
  const first = review.review(manager, 'december', model)
  const competing = review.review(manager, 'december', model)
  assert.equal(finish(s, 'extra').status, 'DONE')
  assert.equal((await first)[0].count, 11)
  assert.deepEqual(await competing, [])
  await review.review(manager, 'december', model)
  assert.equal(calls, 1)
  s.dispatch(plan([spec('new')], 'next', 'january'))
  assert.equal((await review.review(manager, 'january', model)).length, 0)
  assert.equal(review.reports(manager, 'december').length, 1)
})

test('evidence or authorization changed during review cannot produce a stale report', async t => {
  let allow = true
  const { s, review } = setup(t, { authorize: a => a.action !== 'report' || allow })
  s.dispatch(plan(batch(11)))
  const result = await review.review(manager, 'december', async () => {
    allow = false
    return { reason: 'old', suspects: ['item0'] }
  })
  assert.deepEqual(result, [])
  assert.equal(s.ready(author).length, 11)
  allow = true
  assert.deepEqual(await review.review(manager, 'december', async () => { throw Error('offline') }), [])
  assert.deepEqual(await review.review(manager, 'december', async () => {
    s.dispatch({ ...plan([], 'clarify'), expectedPlanVersion: 1, amendments: [{
      taskId: 'item0', revision: 1, basis: 'clarified scope', replace: { requirement: 'only store 10' },
    }] })
    return { reason: 'stale', suspects: ['item0'] }
  }), [])
  assert.equal(s.ready(author).length, 11)
  assert.equal(review.reports(manager, 'december').length, 0)
})

test('periodic catch-up is opt-in, records each missing period once and preserves prior evidence', t => {
  const { s, goals } = setup(t)
  goals.create({ id: 'weekly', requirement: 'weekly report', owner: manager, type: 'MAINTENANCE',
    criteria: ['amount', 'source'], autonomy: 3, cadence: { firstDue: 100, everyMs: 100 } })
  const schedule = { through: 200, plan: (p: { id: string }) => [spec('report:' + p.id)] }
  assert.equal(goals.catchUp('weekly', manager, schedule).missing.length, 2)
  assert.equal(s.list(manager).length, 0)
  const planned = goals.catchUp('weekly', manager, { ...schedule, policy: 'all' })
  assert.equal(planned.dispatched.length, 2)
  assert.equal(goals.catchUp('weekly', manager, { ...schedule, policy: 'all' }).dispatched.length, 0)
  finish(s, 'report:100')
  const pending = goals.evaluate('weekly', manager, '100', 1, [
    { id: 'x', criterion: 'amount', met: true, evidence: ['amount:v1'] },
  ])
  assert.deepEqual(pending.gaps, ['source'])
  const done = goals.evaluate('weekly', manager, '100', 1, [
    { id: 'y', criterion: 'source', met: true, evidence: ['evidence:v1'] },
  ])
  assert.equal(done.status, 'done')
  goals.cancel('weekly', manager, '200', 'skip by user')
  assert.equal(goals.catchUp('weekly', manager, { ...schedule, policy: 'all' }).dispatched.length, 0)
  assert.equal(goals.period('weekly', manager, '200').status, 'cancelled')
  assert.equal(goals.catchUp('weekly', manager, { ...schedule, policy: 'all', through: 300 }).dispatched.length, 1)
})

test('P30 same-version conflicting proposals suspend affected branches only, decision retires old work', t => {
  const { s, goals } = setup(t)
  goals.create({ id: 'report', requirement: 'bilingual', owner: manager,
    criteria: ['zh', 'en'], type: 'ACHIEVEMENT', autonomy: 3 })
  goals.catchUp('report', manager, { plan: () => [spec('zh'), spec('en'), spec('bundle', after('zh', 'en'))] })
  const proposal = { basedOn: 1, basis: 'new audience', affected: ['en', 'bundle'] }
  goals.propose('report', 'first', 'once', { ...proposal, id: 'one', requirement: 'Chinese', criteria: ['zh'] })
  goals.propose('report', 'second', 'once', { ...proposal, id: 'two', requirement: 'both', criteria: ['zh', 'en'] })
  assert.equal(s.get('en', manager).waits.length, 2)
  assert.equal(finish(s, 'zh').status, 'DONE')
  assert.throws(() => goals.decide('report', manager, 'once',
    { revision: 1, proposals: ['one'], select: 'one', basis: 'decision' }), /all current/)
  goals.decide('report', manager, 'once', { revision: 1, proposals: ['one', 'two'], select: 'one',
    basis: 'mandate', tasks: [spec('publish', after('zh'))] })
  assert.equal(s.get('en', manager).status, 'CANCELLED')
  assert.equal(s.get('bundle', manager).retired, true)
  assert.equal(s.get('zh', manager).status, 'DONE')
  assert.deepEqual(s.ready(author).map(t => t.id), ['publish'])
  assert.throws(() => goals.evaluate('report', manager, 'once', 1, []), /Stale/)
  finish(s, 'publish')
  goals.evaluate('report', manager, 'once', 2, [
    { id: 'pass', criterion: 'zh', met: true, evidence: ['A'] },
    { id: 'fail', criterion: 'zh', met: false, evidence: ['B'] },
  ])
  assert.deepEqual(goals.period('report', manager, 'once').gaps, ['zh'])
  goals.evaluate('report', manager, 'once', 2, [
    { id: 'resolution', criterion: 'zh', met: true, evidence: ['verified'], resolves: ['pass', 'fail'] },
  ])
  assert.equal(goals.get('report', manager).status, 'DONE')
})

test('P24 scheduler snapshot carries early evidence, progress and checking effects without reviving a claim', t => {
  const { s, goals } = setup(t)
  const target = setup(t)
  const delivery = { target: 'dest', baseline: 'file:v1' }
  goals.create({ id: 'g', owner: manager, type: 'MAINTENANCE', criteria: ['matches'], autonomy: 3, requirement: 'report' })
  goals.append('g', manager, { id: '12', dueAt: 100 }, 'first', [
    spec('approve'), spec('wait'), spec('send', { acceptance: true, delivery }),
  ])
  const wait = { id: 'confirmation', step: 'step-1', operationId: 'op1', revision: 1 }
  const evidence = { id: 'approved', revision: 1, assignmentRev: 1, inputRevision: 1, wait, proof: 'signed' }
  s.recordCondition('approve', manager, evidence)
  s.pause('wait', manager, wait)
  const ticket = s.claim('send', author, 'r0')
  assert.throws(() => s.exportState(manager), /Quiesce/)
  s.submit(ticket, result('send'))
  s.accept('send', manager, 'v1', 'approved')
  const intent = { operationId: 'op2', ...result('send'), ...delivery }
  s.beginDelivery('send', manager, intent)
  const image = s.exportState(manager)
  const damaged = structuredClone(image)
  damaged.records.pop()
  assert.throws(() => target.s.importState(manager, damaged, image.head.digest), /Incomplete/)
  assert.deepEqual(target.s.list(manager), [])
  assert.throws(() => target.s.importState(manager, image, 'wrong'), /Unverified/)
  assert.equal(target.s.importState(manager, image, image.head.digest), 'imported')
  assert.equal(target.s.importState(manager, image, image.head.digest), 'unchanged')
  assert.equal(target.s.get('send', author).status, 'CHECKING')
  assert.throws(() => target.s.beginDelivery('send', manager, intent), /not authorized/)
  assert.equal(target.s.get('wait', author).status, 'PAUSED')
  assert.equal(target.goals.period('g', manager, '12').taskIds.length, 3)

  s.receipt('send', manager, { ...intent, state: 'confirmed', evidence: 'proof', result: result('file') })
  s.resume('wait', manager, wait)
  const delta = s.exportState(manager, image.head)
  assert.ok(delta.records.length < image.records.length)
  assert.equal(target.s.importState(manager, delta, delta.head.digest), 'imported')
  assert.equal(target.s.get('send', manager).status, 'DONE')
  assert.equal(target.s.get('wait', manager).status, 'CONFIRMED')
  assert.throws(() => target.s.importState(manager, image, image.head.digest), /empty target/)
  assert.equal(target.s.pause('approve', manager, wait).status, 'CONFIRMED')
  target.s.recordCondition('approve', manager, evidence)
  assert.equal(target.s.pause('approve', manager, { ...wait, revision: 2 }).status, 'PAUSED')
  assert.equal(target.s.get('approve', manager).conditions.length, 1)
})

test('a pause without a confirmed stop cannot reclaim slots or quietly resume the old attempt', t => {
  let released = false
  const { s } = setup(t, { canRelease: () => released, capacity: 1 })
  s.dispatch(plan([spec('a')]))
  const old = s.claim('a', author, 'run')
  const hold = { id: 'manual', revision: 1 }
  s.pause('a', manager, hold)
  assert.equal(s.stats(manager).occupied, 1)
  assert.throws(() => s.submit(old, result('early')), /attempt/)
  assert.throws(() => s.resume('a', manager, hold), /handoff/)
  assert.throws(() => s.stopped('a', manager, old.attempt, 'cursor'), /released/)
  released = true
  s.stopped('a', manager, old.attempt, 'cursor')
  assert.equal(s.stats(manager).occupied, 0)
  s.resume('a', manager, hold)
  assert.throws(() => s.submit(old, result('late')), /attempt/)
  assert.equal(s.claim('a', author, 'fresh').attempt, 2)
})

test('group reserve is bounded and only applies while independent work can still release slots', t => {
  let now = 0
  const { s } = setup(t, { now: () => now, capacity: 3, reserveAfterMs: 10, reserveForMs: 5 })
  s.dispatch(plan([spec('a'), spec('b')]))
  s.claim('a', author, 'r1')
  s.dispatch(plan([spec('x'), spec('y')], 'whole'))
  now = 10
  assert.equal(s.dispatch(plan([spec('small')], 'small')).status, 'queued')
  assert.equal(s.stats(manager).occupied, 2)
  now = 16
  s.refresh(manager)
  assert.equal(s.get('small', author).admitted, true)
  assert.equal(s.stats(manager).occupied, 3)
})

test('goal review traces actual references, conflict resolution retains unaffected evidence only', t => {
  const { s, goals } = setup(t)
  goals.create({ id: 'scope', owner: manager, type: 'ACHIEVEMENT', requirement: 'national',
    criteria: ['coverage'], autonomy: 3 })
  goals.catchUp('scope', manager, { plan: () => [
    spec('data'),
    spec('chart', { inputVersions: [{ sourceId: 'data', ...result('data') }] }),
    spec('summary', { inputVersions: [{ sourceId: 'chart', ...result('chart') }] }),
    spec('layout', { dependencies: [{ taskId: 'data', outcome: 'FINISHED' }] }),
  ] })
  finish(s, 'data')
  const proposal = { basedOn: 1, id: 'region', basis: 'new requirement', affected: ['data'],
    requirement: 'south', criteria: ['coverage'] }
  const record = goals.propose('scope', 'requester', 'once', proposal)
  assert.deepEqual(record.expanded, ['data', 'chart', 'summary'])
  assert.deepEqual(goals.propose('scope', 'requester', 'once', proposal), record)
  assert.equal(s.get('chart', manager).status, 'PAUSED')
  assert.equal(s.get('summary', manager).status, 'PAUSED')
  assert.equal(s.get('layout', manager).status, 'CONFIRMED')
  goals.decide('scope', manager, 'once', { revision: 1, proposals: ['region'], select: 'region',
    basis: 'retain facts, replace charts', retain: ['data'], tasks: [spec('southChart', after('data'))] })
  assert.equal(s.get('data', manager).status, 'DONE')
  assert.equal(s.get('summary', manager).status, 'CANCELLED')
  assert.equal(s.get('southChart', manager).status, 'CONFIRMED')
})

test('maintenance goal revision applies from the chosen period and termination stops future catch-up', t => {
  const { goals } = setup(t)
  goals.create({ id: 'audit', owner: manager, type: 'MAINTENANCE', cadence: { firstDue: 100, everyMs: 100 },
    requirement: 'A', criteria: ['test'], autonomy: 3 })
  const build = (p: { id: string; requirement: string }) => [spec('step' + p.id, { requirement: p.requirement })]
  goals.catchUp('audit', manager, { through: 100, policy: 'all', plan: build })
  goals.propose('audit', manager, '100', { id: 'B', basedOn: 1, affected: ['step100'],
    requirement: 'B', criteria: ['test2'], basis: 'policy changed' })
  goals.decide('audit', manager, '100', { revision: 1, proposals: ['B'], select: 'B', effectiveFrom: 300,
    basis: 'this and future', tasks: [spec('replacement')] })
  goals.catchUp('audit', manager, { through: 500, policy: 'all', plan: build })
  assert.equal(goals.period('audit', manager, '100').requirement, 'B')
  assert.equal(goals.period('audit', manager, '200').requirement, 'A')
  assert.equal(goals.period('audit', manager, '300').requirement, 'B')
  assert.throws(() => goals.period('audit', manager, '400'), /unavailable/)
  goals.terminate('audit', manager, 'finished')
  assert.equal(goals.get('audit', manager).status, 'TERMINATED')
  assert.equal(goals.period('audit', manager, '200').status, 'cancelled')
  assert.equal(goals.catchUp('audit', manager, { periods: [{ id: 'extra', dueAt: 105 }],
    policy: 'all', plan: build }).dispatched.length, 0)
})

test('whole-scope moves reject stale, unverified, cross-project or incomplete state and retain manual waits', t => {
  const { s } = setup(t)
  const target = setup(t).s
  const wrong = setup(t, { scopeId: 'other' }).s
  const denied = setup(t, { authorize: a => a.action !== 'recover' }).s
  const delivery = { target: 'folder', baseline: 'b1' }
  s.dispatch(plan([spec('active'), spec('paused'), spec('send', { delivery, acceptance: true })]))
  const active = s.claim('active', author, 'r1')
  assert.throws(() => s.exportScope(manager), /Quiesce/)
  s.submit(active, result('active'))
  s.pause('paused', manager, { id: 'manual', revision: 1 })
  finish(s, 'send')
  s.accept('send', manager, 'v1', 'checked')
  const intent = { operationId: 'delivery', ...delivery, ...result('send') }
  s.beginDelivery('send', manager, intent)
  assert.throws(() => s.exportScope(manager), /Outstanding/)
  assert.throws(() => target.importScope(manager, s.exportState(manager)), /Outstanding/)
  s.receipt('send', manager, { ...intent, state: 'confirmed', result: result('written'), evidence: 'signed' })
  const image = JSON.parse(JSON.stringify(s.exportScope(manager))) as unknown
  assert.throws(() => wrong.importScope(manager, image), /scope/)
  assert.throws(() => denied.importScope(manager, image), /Unverified/)
  target.importScope(manager, image)
  target.importScope(manager, image)
  assert.equal(target.get('send', manager).status, 'DONE')
  assert.equal(target.get('paused', manager).status, 'PAUSED')
  target.resume('paused', manager, { id: 'manual', revision: 1 })
  assert.throws(() => target.importScope(manager, image), /empty target/)
  assert.equal(target.get('paused', manager).status, 'CONFIRMED')
})

test('revalidation blocks revoked input and final delivery while independent work and late evidence can finish', t => {
  let grant = true
  const { s, review } = setup(t, {
    authorize: a => a.action !== 'readInput' || a.subjectId !== 'sheet' || grant,
  })
  const inputVersions = [{ sourceId: 'sheet', ...result('sheet') }]
  const delivery = { target: 'ledger', baseline: 'v0' }
  s.dispatch(plan([
    spec('past', { inputVersions }), spec('active', { inputVersions }),
    spec('pending', { inputVersions, acceptance: true, delivery }),
    spec('safe'),
  ]))
  finish(s, 'past')
  finish(s, 'pending')
  s.accept('pending', manager, 'v1', 'ok')
  const live = s.claim('active', author, 'r1')
  grant = false
  assert.equal(s.usable('past', manager, 'release'), false)
  assert.throws(() => s.submit(live, result('active')), /attempt|Blocked/)
  const intent = { ...result('pending'), ...delivery, operationId: 'write' }
  assert.throws(() => s.beginDelivery('pending', manager, intent), /not authorized/)
  assert.equal(finish(s, 'safe').status, 'DONE')
  grant = true
  s.beginDelivery('pending', manager, intent)
  s.cancel('pending', manager, 'cancel')
  assert.deepEqual(review.inspect(manager).pendingActions, ['pending'])
  s.receipt('pending', manager, { ...intent, state: 'confirmed', result: result('receipt'), evidence: 'late' })
  assert.equal(s.get('pending', manager).status, 'CANCELLED')
  assert.deepEqual(review.inspect(manager).pendingActions, [])
})

test('planning advice cannot reassign, issue work, recurse, or move an active task to another store', t => {
  const { s, goals } = setup(t)
  const other = setup(t)
  assert.throws(() => new GoalManager(other.db, s), /transaction domain/)
  s.dispatch(plan([spec('task')]))
  const advice = { id: 'ask', taskId: 'task', revision: 1, chain: ['origin', author],
    plannerId: 'planner', advice: 'ask a second expert', evidence: ['input-1'] }
  goals.advice(author, advice)
  assert.throws(() => goals.advice(author, { ...advice, plannerId: 'origin' }), /Circular/)
  assert.throws(() => goals.advice('planner', advice), /Stale/)
  assert.equal(s.list(manager).length, 1)
  assert.equal(s.get('task', manager).assignee, author)
  s.cancel('task', manager, 'obsolete')
  assert.throws(() => goals.advice(author, advice), /Stale/)
})

test('revoking the first review while a later group is checking excludes it from final output', async t => {
  let first = true
  const { s, review } = setup(t, { authorize: a => a.action !== 'report' || first || a.task?.requirement === 'B' })
  s.dispatch(plan([...batch(11), ...batch(11, 'two').map(t => ({ ...t, requirement: 'B' }))]))
  const reports = await review.review(manager, 'december', async group => {
    if (group.items[0].requirement === 'B') first = false
    return { suspects: [group.items[0].id], reason: group.items[0].requirement }
  })
  assert.deepEqual(reports.map(r => r.reason), ['B'])
})

test('two independent SQLite writers deduplicate one dispatch and produce only one live claim', {
  timeout: 30000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'task-race-'))
  const path = join(root, 'race.sqlite')
  const db = new SqliteStore(path)
  const s = new TaskScheduler(db, opts)
  const workers: Worker[] = []
  t.after(async () => {
    await Promise.all(workers.map(w => w.terminate()))
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const barrier = new SharedArrayBuffer(4)
  const worker = [
    "import { workerData as data, parentPort } from 'node:worker_threads'",
    'const { SqliteStore } = await import(data.storeModule)',
    'const { TaskScheduler } = await import(data.taskModule)',
    'const store = new SqliteStore(data.path)',
    'const s = new TaskScheduler(store, {scopeId: data.scopeId, authorize: () => true, now: () => 300})',
    'const gate = new Int32Array(data.barrier)',
    'if (Atomics.add(gate, 0, 1) === 0) Atomics.wait(gate, 0, 1, 8000)',
    'else Atomics.notify(gate, 0)',
    'const batch = s.dispatch(data.plan)',
    'let won = false',
    'try { s.claim("contended", data.actor, data.run); won = true }',
    'catch (err) { if (!String(err).includes("not ready")) throw err }',
    'store.close()',
    'parentPort.postMessage({won, id: batch.id})',
  ].join('\n')
  const run = (run: string) => new Promise<{ won: boolean; id: string }>((resolve, reject) => {
    const w = new Worker(new URL('data:text/javascript;charset=utf-8,' + encodeURIComponent(worker)), {
      workerData: {
        path, run, barrier, scopeId: opts.scopeId, actor: author,
        plan: plan([spec('contended')]),
        storeModule: new URL('../src/kernel/store/index.ts', import.meta.url).href,
        taskModule: new URL('../src/harness/tasks/index.ts', import.meta.url).href,
      },
    })
    workers.push(w)
    w.once('message', resolve)
    w.once('error', reject)
    w.once('exit', code => { if (code) reject(new Error('Worker exited ' + code)) })
  })
  const races = await Promise.all([run('one'), run('two')])
  assert.equal(races[0].id, races[1].id)
  assert.equal(races.filter(r => r.won).length, 1)
  assert.equal(s.facts(manager).filter(f => f.kind === 'claim').length, 1)
  assert.equal(s.stats(manager).running, 1)
})

test('archived rounds remain queryable and their replay cannot overbook a live scope', t => {
  const { s } = setup(t, { capacity: 1 })
  for (let n = 0; n < 20; n++) {
    const id = 'history:' + n
    s.dispatch(plan([spec(id)], id, id))
    finish(s, id)
  }
  s.dispatch(plan([spec('active')], 'active', 'active'))
  const prior = plan([spec('history:0')], 'history:0', 'history:0')
  assert.equal(s.dispatch(prior).status, 'admitted')
  assert.equal(s.dispatch(plan([spec('new')], 'append', 'history:0')).status, 'queued')
  assert.throws(() => s.dispatch(plan([spec('history:1')], 'collision', 'active')), /identity conflict/)
  assert.equal(s.stats(manager).occupied, 1)
  finish(s, 'active')
  assert.deepEqual(s.list(manager, 'history:0').map(t => t.status), ['DONE', 'CONFIRMED'])
  assert.equal(s.stats(manager).occupied, 1)
})

test('R-02 a paused or returned predecessor cannot be boxed out by 200 waiting descendants', t => {
  const { s } = setup(t)
  s.dispatch(plan([spec('A', { acceptance: true }),
    ...batch(199).map(task => spec(task.id, after('A')))]))
  const first = s.claim('A', author, 'r1')
  const hold = { id: 'manual', revision: 1 }
  s.suspend(first, [hold], 'durable')
  s.dispatch({ ...plan([spec('last', after('item0'))], 'last'), priority: 9999 })
  assert.equal(s.stats(manager).occupied, 0)
  s.resume('A', manager, hold)
  assert.equal(s.stats(manager).occupied, 1)
  assert.equal(finish(s, 'A').status, 'WAITING_ACCEPT')
  assert.equal(s.stats(manager).occupied, 0)
  s.requestChanges('A', manager, 'v1', 'must correct')
  s.rework('A', manager, 'v1', 'confirmed')
  const ticket = s.claim('A', author, 'r3')
  s.submit(ticket, result('A', 'v2'))
  s.accept('A', manager, 'v2', 'ok')
  assert.equal(s.stats(manager).occupied, 199)
  assert.equal(s.get('last', manager).admitted, false)
  finish(s, 'item0')
  assert.equal(s.get('last', manager).admitted, true)
})

test('R-02 197 - 1 + 4, non-simultaneous child releases still guarantee parent re-entry', t => {
  const { s } = setup(t)
  s.dispatch(plan(batch(197)))
  s.claim('item0', author, 'parent')
  const children = batch(4, 'child')
  s.dispatch({ ...plan(children, 'split'), expectedPlanVersion: 1,
    amendments: [{ taskId: 'item0', revision: 1, waitFor: children.map(t => t.id),
      basis: 'approved split', checkpoint: 'handed off' }] })
  assert.equal(s.stats(manager).occupied, 200)
  for (let i = 0; i < 4; i++) {
    s.dispatch({ ...plan([spec('follower' + i, after('item0'))], 'inbound' + i), priority: 9999 })
    finish(s, children[i].id)
    assert.equal(s.get('follower' + i, manager).admitted, false)
  }
  assert.equal(s.claim('item0', author, 'parent-resume').attempt, 2)
  assert.equal(s.stats(manager).occupied, 197)
})

test('R-06 the responsible workspace can submit an approved candidate after the author is offline', t => {
  let offline = false
  const { s } = setup(t, { capacity: 1, concurrency: 1, authorize: a => !offline || a.actorId !== author })
  const destination = { target: 'annual-report', baseline: 'old' }
  s.dispatch(plan([spec('report', { delivery: { ...destination, writerId: 'workspace' }, acceptance: true,
    inputVersions: [{ sourceId: 'table', version: 'v1', ref: 'record' }] })]))
  const old = s.claim('report', author, 'writer')
  s.submit(old, result('report'))
  offline = true
  s.dispatch(plan([spec('unrelated', { assignee: 'another' })], 'more'))
  s.claim('unrelated', 'another', 'unrelated')
  assert.equal(s.stats(manager).free, 0)
  s.accept('report', manager, 'v1', 'approved')
  const intent = { ...destination, ...result('report'), operationId: 'write' }
  assert.throws(() => s.beginDelivery('report', 'unrelated-user', intent), /not authorized/)
  assert.throws(() => s.verify(old, 'deliver'), /authorization/)
  assert.equal(s.beginDelivery('report', 'workspace', intent).status, 'CHECKING')
  assert.throws(() => s.beginDelivery('report', 'workspace', intent), /not authorized/)
  s.receipt('report', 'workspace', { ...intent, state: 'confirmed', evidence: 'receipt', result: result('official') })
  assert.equal(s.get('report', manager).status, 'DONE')
  assert.equal(s.stats(manager).running, 1)
  assert.equal(s.get('report', manager).attempt, 1)
})

test('R-08 rework after 32 real hops uses a separately authorized template without refreshing the root budget', t => {
  const { s, db } = setup(t)
  const bus = new EventBus(db, { spaceId: 'account', authorize: () => true, maxHops: 32 })
  bus.start()
  bus.openScope('project')
  for (const [id, type] of [['a', 'a'], ['b', 'b'], ['confirm', 'checkpoint'], ['dispatch', 'checkpoint'], ['redo', 'redo']]) {
    bus.subscribe({ scopeId: 'project', id, type, endpoint: id })
  }
  const next = (binding: string) => {
    const lease = bus.claim({ ready: [binding] })
    assert.ok(lease)
    const receipt = bus.accept(lease)
    assert.ok(bus.ack(lease, receipt.id))
    return bus.read(lease.deliveryId)
  }
  s.dispatch(plan([spec('work', { acceptance: true })]))
  const transitions = new TaskTransitions(db, s, bus)
  const root = bus.eventKey('host', 'start')
  const allowed = [
    { kind: 'internal' as const, from: 'checkpoint', to: 'a', confirmer: 'confirm' },
    { kind: 'rework' as const, from: 'checkpoint', to: 'redo', confirmer: 'confirm' },
  ]
  transitions.register(manager, 'work', root, [allowed])
  bus.publish({ id: 'start', scopeId: 'project', source: 'host', type: 'a', data: null })
  for (let i = 0; i < 32; i++) {
    const item = next(i % 2 ? 'b' : 'a')
    const type = i === 31 ? 'checkpoint' : i % 2 ? 'a' : 'b'
    bus.commit(item, { outbox: [{ id: 'hop' + i, type, data: i, requireTarget: true }] })
  }
  const checkpoint = next('dispatch')
  assert.equal(checkpoint.cause.hops, 32)
  finish(s, 'work')
  s.requestChanges('work', manager, 'v1', 'return')
  s.rework('work', manager, 'v1', 'fix')
  const choice = { taskId: 'work', revision: 2, expectedPlanRev: 1, segment: 0,
    kind: 'rework' as const, evidence: 'return recorded' }
  assert.throws(() => transitions.select(author, choice), /Independent/)
  assert.throws(() => transitions.select(manager, { ...choice, kind: 'split' }), /outside template/)
  const transition = transitions.select(manager, choice)
  const proof = next('confirm')
  bus.commit(proof, { confirmProgress: true })
  const result = bus.commit(checkpoint, {
    advance: { root, segment: 0, planRev: transition.planRev, from: 'checkpoint',
      to: 'redo', receiptId: proof.receipt.id, eventId: 'redo-work' },
    outbox: [{ id: 'redo-work', type: 'redo', data: 'return' }],
  })
  assert.equal(result.publications[0].cause.totalHops, 33)
  assert.equal(result.publications[0].cause.hops, 0)
  assert.equal(next('redo').cause.segment, 1)
  assert.throws(() => transitions.select(manager, { ...choice, segment: 1 }), /exhausted/)
  assert.throws(() => transitions.register(manager, 'work', root, [allowed, allowed]), /reset/)
})

test('R-13 superseding a completed ANY choice invalidates transitive use, never reopens DONE or skipped branches', t => {
  let revoked = false
  const { s } = setup(t, { validity: t => t.id === 'A' && revoked ? 'invalid' : 'valid' })
  const actual = (taskId: string) => ({ taskId, needsResult: true })
  s.dispatch(plan([
    spec('A'), spec('B'), spec('chart', { mode: 'ANY', dependencies: [actual('A'), actual('B')] }),
    spec('summary', { dependencies: [actual('chart')] }),
    spec('pending', { dependencies: [actual('summary')] }),
    spec('header', { dependencies: [{ taskId: 'chart', outcome: 'FINISHED' }] }),
    spec('failure', { dependencies: [{ taskId: 'chart', outcome: 'FAILED' }] }),
  ]))
  finish(s, 'A')
  const original = finish(s, 'chart')
  finish(s, 'B')
  finish(s, 'summary')
  finish(s, 'header')
  assert.equal(s.usable('summary', manager, 'release'), true)
  revoked = true
  assert.equal(s.usable('summary', manager, 'release'), false)
  assert.throws(() => s.claim('pending', author, 'stale'), /not ready/)
  assert.throws(() => s.replaceInput('chart', manager, 1, 'B', 'override'), /outside/)
  const correction = plan([
    spec('chart2', { supersedes: 'chart', dependencies: [actual('B')] }),
    spec('summary2', { supersedes: 'summary', dependencies: [actual('chart2')] }),
  ], 'revision')
  s.dispatch(correction)
  const ticket = s.claim('chart2', author, 'corrected')
  assert.equal(ticket.workId, original.workId)
  assert.equal(ticket.attempt, original.attempt + 1)
  s.submit(ticket, result('chart2'))
  finish(s, 'summary2')
  revoked = false
  assert.equal(s.usable('summary', manager, 'release'), false)
  assert.equal(s.usable('summary2', manager, 'release'), true)
  assert.equal(s.usable('header', manager, 'release'), true)
  assert.deepEqual(s.get('chart', manager), original)
  assert.equal(s.get('failure', manager).status, 'SKIPPED')
  assert.equal(s.get('pending', manager).status, 'BLOCKED')
  assert.throws(() => s.dispatch(plan([spec('sibling', { supersedes: 'chart' })], 'sibling')), /Conflicting/)
  assert.equal(s.facts(manager).filter(f => f.taskId === 'chart' && f.status === 'DONE').length, 1)
})

test('R-13 losing access to the original external material blocks every actual downstream user', t => {
  let available = true
  const { s } = setup(t, {
    authorize: a => a.action !== 'readInput' || a.subjectId !== 'ledger.csv' || available,
  })
  const actual = (taskId: string) => ({ dependencies: [{ taskId, needsResult: true }] })
  const delivery = { baseline: 'old', target: 'annual.docx', writerId: 'owner' }
  s.dispatch(plan([
    spec('source', { inputVersions: [{ sourceId: 'ledger.csv', ...result('ledger') }] }),
    spec('chapter', actual('source')),
    spec('report', { ...actual('chapter'), acceptance: true, delivery }),
    spec('in-flight', actual('chapter')),
    spec('independent', after('chapter')),
  ]))
  finish(s, 'source')
  finish(s, 'chapter')
  finish(s, 'report')
  s.accept('report', manager, 'v1', 'checked')
  const attempt = s.claim('in-flight', author, 'building')
  const intent = { operationId: 'publish', ...result('report'), ...delivery }
  available = false
  assert.equal(s.usable('chapter', manager, 'release'), false)
  assert.throws(() => s.submit(attempt, result('late')), /attempt|Blocked/)
  assert.throws(() => s.beginDelivery('report', 'owner', intent), /not authorized/)
  assert.equal(finish(s, 'independent').status, 'DONE')
  assert.equal(s.get('report', manager).status, 'BLOCKED')
  available = true
  assert.equal(s.beginDelivery('report', 'owner', intent).status, 'CHECKING')
})

test('R-08 moving only task state cannot restart an event chain with a fresh segment budget', t => {
  function services() {
    const { db, s } = setup(t)
    const bus = new EventBus(db, { spaceId: 'account', authorize: () => true })
    bus.start()
    bus.openScope('project')
    bus.subscribe({ scopeId: 'project', id: 'review', type: 'position', endpoint: 'review' })
    return { bus, s, transitions: new TaskTransitions(db, s, bus) }
  }
  const source = services()
  const target = services()
  source.s.dispatch(plan([spec('work')]))
  const root = source.bus.eventKey('host', 'initial')
  const choice = { taskId: 'work', revision: 1, expectedPlanRev: 1, segment: 0,
    kind: 'split' as const, evidence: 'recorded change' }
  source.transitions.register(manager, 'work', root, [[
    { from: 'position', to: 'next', confirmer: 'review', kind: 'internal' },
    { from: 'position', to: 'split', confirmer: 'review', kind: 'split' },
  ]])
  source.bus.publish({ id: 'initial', scopeId: 'project', type: 'position', source: 'host', data: {} })
  target.s.importScope(manager, source.s.exportScope(manager))
  const head = target.s.exportScope(manager).head
  assert.throws(() => target.transitions.select(manager, choice))
  assert.deepEqual(target.s.exportScope(manager).head, head)
  assert.equal(source.transitions.select(manager, choice).planRev, 2)
})
