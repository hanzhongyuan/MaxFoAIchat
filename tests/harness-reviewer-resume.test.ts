import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { TaskReviewer, TaskScheduler } from '../src/harness/tasks/index.ts'
import type { ReviewResult } from '../src/harness/tasks/index.ts'

const manager = 'manager'
const round = 'december'
const evidence = 'provider:confirmed-stopped'

function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-review-resume-'))
  const file = join(dir.path, 'tasks.sqlite')
  const stores: SqliteStore[] = []
  t.after(() => {
    for (const db of stores) db.close()
    dir.remove()
  })
  function open(time = 100) {
    const db = new SqliteStore(file)
    stores.push(db)
    const now = () => time
    const scheduler = new TaskScheduler(db, {
      scopeId: 'project', now,
      authorize: a => a.action !== 'recover' || (a.actorId === manager && a.detail === evidence),
    })
    const reviewer = new TaskReviewer(db, scheduler, { now })
    return { db, scheduler, reviewer }
  }
  return { file, open }
}

function dispatch(scheduler: TaskScheduler, batch: string, count: number, roundId = round) {
  scheduler.dispatch({
    sourceId: manager, requestId: batch, roundId,
    tasks: Array.from({ length: count }, (_, i) => ({
      id: batch + i, requirement: '核对本月销售额', assignee: 'writer',
    })),
  })
}

test('a crash during review leaves the request pending across restart and group revisions until reconciled', async t => {
  const { file, open } = fixture(t)
  const initial = open()
  dispatch(initial.scheduler, 'item', 10)
  dispatch(initial.scheduler, 'other', 1, 'january')
  let calls = 0
  const model = async () => {
    calls++
    return { suspects: ['item0', 'item1'], reason: 'possible duplicate' }
  }
  assert.deepEqual(await initial.reviewer.review(manager, round, model), [])
  assert.equal(calls, 0)
  const ticket = initial.scheduler.claim('item0', 'writer', 'first')
  initial.scheduler.submit(ticket, { ref: 'item0-result', version: '1' })
  dispatch(initial.scheduler, 'extra', 1)
  const [original] = initial.reviewer.groups(manager, round)
  initial.db.close()

  // Exit inside the provider callback, after SQLite committed the reservation and before any reply.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { SqliteStore } from '${new URL('../src/kernel/store/index.ts', import.meta.url).href}'
    import { TaskReviewer, TaskScheduler } from '${new URL('../src/harness/tasks/index.ts', import.meta.url).href}'
    const db = new SqliteStore(process.argv[1])
    const scheduler = new TaskScheduler(db, { scopeId: 'project', authorize: () => true })
    const reviewer = new TaskReviewer(db, scheduler, { now: () => 100 })
    await reviewer.review('manager', 'december', async group => {
      process.exit(group.items.length === 11 && !db.inTransaction ? 73 : 74)
    })
  `, file], { windowsHide: true, encoding: 'utf8', timeout: 15_000 })
  assert.equal(child.status, 73, child.error?.message ?? child.stderr)

  const { scheduler, reviewer } = open(100 + 86_400_000)
  assert.deepEqual(await reviewer.review(manager, round, model), [])
  dispatch(scheduler, 'later', 1)
  const [current] = reviewer.groups(manager, round)
  assert.equal(current.id, original.id)
  assert.notEqual(current.revision, original.revision)
  assert.deepEqual(await reviewer.review(manager, round, model), [])
  assert.equal(calls, 0)
  assert.equal(scheduler.ready('writer').length, 12)
  const tasks = scheduler.list(manager)
  assert.throws(() => reviewer.releaseInterrupted('other', current.id, evidence), /Unverified/)
  assert.throws(() => reviewer.releaseInterrupted(manager, current.id, ' '), /Unverified/)
  reviewer.releaseInterrupted(manager, current.id, evidence)
  const reports = await reviewer.review(manager, round, model)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].revision, current.revision)
  assert.equal(reports[0].count, 12)
  assert.deepEqual(await reviewer.review(manager, round, model), [])
  assert.equal(calls, 1)
  assert.deepEqual(scheduler.list(manager), tasks)
})

test('releasing an interrupted review fences out a late reply even before the next reservation', async t => {
  const { open } = fixture(t)
  const first = open()
  dispatch(first.scheduler, 'item', 11)
  const [group] = first.reviewer.groups(manager, round)
  const reply = Promise.withResolvers<ReviewResult>()
  const pending = first.reviewer.review(manager, round, () => reply.promise)
  const { reviewer } = open()
  reviewer.releaseInterrupted(manager, group.id, evidence)
  reply.resolve({ reason: 'obsolete reply', suspects: ['item0'] })
  assert.deepEqual(await pending, [])
  assert.deepEqual(reviewer.reports(manager, round), [])
  const reports = await reviewer.review(manager, round, async () => ({ reason: 'fresh', suspects: ['item1'] }))
  assert.deepEqual(reports.map(report => report.reason), ['fresh'])
})

test('a late reply cannot overwrite a newly reviewed revision after takeover', async t => {
  const { open } = fixture(t)
  const first = open()
  dispatch(first.scheduler, 'item', 11)
  const [original] = first.reviewer.groups(manager, round)
  const reply = Promise.withResolvers<ReviewResult>()
  const pending = first.reviewer.review(manager, round, () => reply.promise)
  const { scheduler, reviewer } = open()
  dispatch(scheduler, 'later', 1)
  reviewer.releaseInterrupted(manager, original.id, evidence)
  const [current] = reviewer.groups(manager, round)
  assert.notEqual(current.revision, original.revision)
  await reviewer.review(manager, round, async () => ({ reason: 'fresh', suspects: ['later0'] }))
  reply.resolve({ reason: 'obsolete reply', suspects: ['item0'] })
  assert.deepEqual(await pending, [])
  const reports = first.reviewer.reports(manager, round)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].revision, current.revision)
  assert.equal(reports[0].reason, 'fresh')
})
