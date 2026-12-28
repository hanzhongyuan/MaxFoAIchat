import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore, type Store } from '../src/kernel/store/index.ts'
import { SlotPool, WorkEngine } from '../src/kernel/work/index.ts'
import { digest } from '../src/host/config.ts'
import { GenerationJobs, generationId, type GenerationRequest } from '../src/host/jobs.ts'

const message = { actorId: 'assistant', requestId: 'M1', scopeId: 'project', prompt: 'private input sample' }
const generated = 'private output sample'

function record(db: Store, r: GenerationRequest, text = generated) {
  db.set('app.replies', generationId(r), { digest: digest(JSON.stringify([r.prompt, r.taskId])), text })
  return text
}

function work(db: Store, request = message) {
  const link = db.get<{ workRef: string }>('app.generationJobs', generationId(request))
  assert.ok(link)
  return new WorkEngine(db).get(link.workRef)
}

test('long generation releases admission, redeliveries share one runtime and cache returns a verified reference', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let now = 1
  const jobs = new GenerationJobs(db, { now: () => now })
  let calls = 0
  let unlock!: () => void
  const gate = new Promise<void>(resolve => { unlock = resolve })
  const generate = async () => {
    calls++
    assert.equal(db.inTransaction, false)
    assert.equal(work(db).status, 'waiting')
    assert.equal(work(db).requestId, digest(JSON.stringify(['assistant', 'project', 'M1'])))
    assert.equal(new WorkEngine(db).pendingChildren().length, 0)
    assert.deepEqual(new SlotPool(db, { name: 'host.generation' }).inspect().running, [])
    await gate
    return record(db, message)
  }
  const first = jobs.execute(message, generate)
  const replay = jobs.execute({ ...message }, generate)
  await assert.rejects(jobs.execute({ ...message, prompt: 'changed' }, generate), /不一致/)
  await assert.rejects(new GenerationJobs(db, { now: () => now }).execute(message, generate), /已受理/)
  now += 90000
  unlock()
  assert.deepEqual(await Promise.all([first, replay]), [generated, generated])
  const done = work(db)
  assert.equal(done.status, 'completed')
  assert.equal(done.attempt, 2)
  assert.equal(done.waitRev, 1)
  assert.deepEqual(done.result, { replyRef: generationId(message), textDigest: digest(generated) })
  assert.equal(JSON.stringify(done).includes(message.prompt), false)
  assert.equal(JSON.stringify(done).includes(generated), false)
  assert.equal(await jobs.execute(message, generate), generated)
  await assert.rejects(jobs.execute({ ...message, isolated: true }, generate), /不一致/)
  await assert.rejects(jobs.execute({ ...message, privateOnly: true }, generate), /不一致/)
  record(db, message, 'replaced')
  await assert.rejects(jobs.execute(message, generate), /不一致/)
  assert.equal(calls, 1)
})

test('SQLite restart after reply commit and before runtime handoff recovers without a second model request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-model-job-'))
  const path = join(root, 'user.sqlite')
  let db = new SqliteStore(path)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const jobs = new GenerationJobs(db)
  let calls = 0
  const generate = async () => {
    calls++
    record(db, message)
    throw new Error('reply callback lost')
  }
  await assert.rejects(jobs.execute(message, generate), /callback lost/)
  const ref = work(db).workRef
  db.close()
  db = new SqliteStore(path)
  const restarted = new GenerationJobs(db)
  assert.equal(await restarted.execute(message, generate), generated)
  assert.equal(work(db).workRef, ref)
  assert.equal(work(db).status, 'completed')
  assert.equal(calls, 1)
})

test('unknown outcome does not blindly restart or lock a distinct request', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const jobs = new GenerationJobs(db)
  let calls = 0
  const unknown = async () => { calls++; throw new Error('aborted connection') }
  await assert.rejects(jobs.execute(message, unknown), /aborted connection/)
  await assert.rejects(jobs.execute(message, unknown), /已受理/)
  await assert.rejects(new GenerationJobs(db).execute(message, unknown), /已受理/)
  const next = { ...message, requestId: 'M2' }
  assert.equal(await jobs.execute(next, async () => record(db, next)), generated)
  assert.equal(calls, 1)
  assert.equal(work(db).status, 'waiting')
  assert.equal(work(db, next).status, 'completed')
})

test('denial before admission, during generation and on cache reads cannot disclose a reply', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let allowed = false
  const jobs = new GenerationJobs(db, { authorize: () => allowed })
  let calls = 0
  const generate = async () => { calls++; allowed = false; return record(db, message) }
  await assert.rejects(jobs.execute(message, generate), /执行权限/)
  assert.deepEqual(db.list('app.generationJobs'), [])
  allowed = true
  await assert.rejects(jobs.execute(message, generate), /执行权限/)
  await assert.rejects(jobs.execute(message, generate), /执行权限/)
  allowed = true
  assert.equal(await jobs.execute(message, generate), generated)
  assert.equal(calls, 1)
})

test('an uncommitted or conflicting answer is not accepted as a new durable result', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const jobs = new GenerationJobs(db)
  await assert.rejects(jobs.execute(message, async () => generated), /已保存的答复/)
  assert.equal(work(db).status, 'waiting')
  const next = { ...message, requestId: 'M3' }
  await assert.rejects(jobs.execute(next, async () => {
    record(db, next)
    return 'different result'
  }), /不一致/)
  assert.equal(work(db, next).status, 'waiting')
})

test('late generation keeps a receipt after expiry and never reopens the work', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let now = 10
  const jobs = new GenerationJobs(db, { now: () => now, durationMs: 100 })
  const invoke = async () => {
    now += 101
    return record(db, message)
  }
  await assert.rejects(jobs.execute(message, invoke), /到期/)
  const expired = work(db)
  assert.equal(expired.status, 'expired')
  assert.deepEqual(new WorkEngine(db).evidence(expired.workRef, expired.waitRev, 'answer'), {
    value: { replyRef: generationId(message), textDigest: digest(generated) }, late: true,
  })
  await assert.rejects(jobs.execute(message, invoke), /到期/)
  assert.equal(now, 111)
})

test('a hung long call receives its own deadline signal and cannot renew by redelivery', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let now = 1
  const jobs = new GenerationJobs(db, { now: () => now, durationMs: 10 })
  let deadline!: AbortSignal
  await assert.rejects(jobs.execute(message, signal => {
    deadline = signal
    now = 11
    return new Promise(() => {})
  }), /到期/)
  assert.equal(deadline.aborted, true)
  assert.equal(work(db).status, 'expired')
  await assert.rejects(jobs.execute(message, async () => assert.fail('unexpected replay')), /已受理/)
})

test('process exit after dispatch, on each side of the reply commit, cannot send a second request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-job-exit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const storeModule = new URL('../src/kernel/store/index.ts', import.meta.url).href
  const hostModule = new URL('../src/host/jobs.ts', import.meta.url).href
  const receipt = { digest: digest(JSON.stringify([message.prompt, null])), text: generated }
  for (const committed of [false, true]) {
    const path = join(root, String(committed) + '.sqlite')
    const script = [
      'import { SqliteStore } from ' + JSON.stringify(storeModule),
      'import { GenerationJobs } from ' + JSON.stringify(hostModule),
      'const db = new SqliteStore(' + JSON.stringify(path) + ')',
      'await new GenerationJobs(db).execute(' + JSON.stringify(message) + ', async () => {',
      committed ? "db.set('app.replies'," + JSON.stringify(generationId(message)) + ',' + JSON.stringify(receipt) + ')' : '',
      'process.exit(73)',
      '})',
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
      windowsHide: true, encoding: 'utf8', timeout: 15000,
    })
    assert.equal(child.status, 73, child.stderr)
    const db = new SqliteStore(path)
    try {
      const jobs = new GenerationJobs(db)
      const replay = jobs.execute(message, async () => assert.fail('invoked after crash'))
      if (committed) assert.equal(await replay, generated)
      else await assert.rejects(replay, /已受理/)
      assert.equal(work(db).status, committed ? 'completed' : 'waiting')
    } finally {
      db.close()
    }
  }
})
