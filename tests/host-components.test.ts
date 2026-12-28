import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { AssemblyHost } from '../src/kernel/assembly/index.ts'
import { MemoryManager } from '../src/harness/memory/index.ts'
import { openReceiptRole, type ReceiptOptions } from '../src/host/components/index.ts'

const accountId = 'temporary-owner'
const scopeId = 'annual-report'
const work = (workId: string) => ({ scopeId, workId, attempt: 1 })

async function fixture(t: TestContext, overrides: Partial<ReceiptOptions> = {}) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-components-'))
  const options = { accountId, authorize: () => true, ...overrides }
  let db = SqliteStore.forAccount(dir.path, accountId)
  let role: Awaited<ReturnType<typeof openReceiptRole>>
  t.after(async () => {
    try { await role?.close() } finally { db.close(); dir.remove() }
  })
  role = await openReceiptRole(db, options)
  return {
    get db() { return db },
    get role() { return role },
    second: () => openReceiptRole(db, options),
    async reopen() {
      await role.close()
      db.close()
      db = SqliteStore.forAccount(dir.path, accountId)
      return role = await openReceiptRole(db, options)
    },
  }
}

test('P24 · the next call really changes order, preserves early receipts and rolls back with new data', async t => {
  const local = await fixture(t)
  const settings = { workspace: 'unchanged', retryCount: 3 }
  local.db.set('app.settings', 'current', settings)
  const role = local.role
  const old = await local.second()
  const ordinary = work('chapter-1'), urgent = work('chapter-2')
  const early = { ...urgent, ref: 'evidence:2' }
  const first = role.receive('early', early)
  role.wait('first', { ...ordinary, ref: 'checkpoint:1' })
  role.receive('answer', { ...ordinary, ref: 'evidence:1' })
  role.wait('second', { ...urgent, ref: 'checkpoint:2', priority: 8 })
  const oldChoice = await role.next(scopeId)
  assert.equal(oldChoice?.workId, ordinary.workId)
  const before = role.inspect()
  const after = await role.replace('priority', before.bindingId)
  assert.equal(after.generation, 2)
  assert.equal(after.position, before.position)
  assert.equal((await role.next(scopeId))?.workId, urgent.workId)
  assert.throws(() => role.consume('stale', oldChoice!), /Stale/)
  assert.throws(() => old.receive('late-writer', { ...work('old'), ref: 'ignored' }), /Stale/)
  await old.close()
  await assert.rejects(role.replace('scan', before.bindingId), /Stale/)
  const restored = await local.reopen()
  assert.deepEqual(restored.inspect(), after)
  const selected = await restored.next(scopeId)
  assert.deepEqual(selected, { ...urgent, bindingId: after.bindingId, waitRef: 'checkpoint:2', receiptRef: early.ref })
  assert.throws(() => restored.consume('tampered', { ...selected!, receiptRef: 'other' }), /Mismatched/)
  assert.deepEqual(restored.consume('finish', selected!), { position: 5, duplicate: false })
  assert.deepEqual(restored.consume('finish', selected!), { position: 5, duplicate: true })
  assert.deepEqual(restored.receive('early', early), { ...first, duplicate: true })
  assert.throws(() => restored.receive('early', { ...early, ref: 'other' }), /operation changed/)
  assert.throws(() => restored.consume('different-operation', selected!), /Stale/)
  restored.receive('new-reply', { ...work('chapter-3'), ref: 'evidence:3' })
  const back = await restored.replace('scan', after.bindingId)
  assert.equal(back.generation, 3)
  assert.equal(back.position, 6)
  const reopened = await local.reopen()
  assert.deepEqual(reopened.inspect(), back)
  reopened.wait('third', { ...work('chapter-3'), ref: 'checkpoint:3', priority: 20 })
  const next = await reopened.next(scopeId)
  assert.equal(next?.workId, ordinary.workId)
  reopened.consume('done-first', next!)
  assert.equal((await reopened.next(scopeId))?.workId, 'chapter-3')
  assert.deepEqual(local.db.get('app.settings', 'current'), settings)
})

test('P24 · a closed record survives a lost projection, late retries, swap and restart', async t => {
  const local = await fixture(t)
  const wait = { ...work('deleted'), ref: 'removed-checkpoint' }
  const role = local.role
  role.wait('wait', wait)
  role.receive('receipt', { ...wait, ref: 'reply' })
  assert.ok(await role.next(scopeId))
  role.withdraw('removed', wait, 'wait', 'deletion:1')
  // Interrupt reconstruction after the durable deletion. The active index still
  // points to the old pair but must never serve it when the rebuild failed.
  const get = local.db.get.bind(local.db)
  const read = t.mock.method(local.db, 'get', (bucket: string, id: string) => {
    if (bucket.startsWith('host.components.receipts.')) throw new Error('projection offline')
    return get(bucket, id)
  })
  await assert.rejects(role.next(scopeId), /projection offline/)
  read.mock.restore()
  const recovered = await local.reopen()
  assert.equal(await recovered.next(scopeId), null)
  await recovered.replace('priority', recovered.inspect().bindingId)
  assert.deepEqual(recovered.wait('wait', wait), { position: 1, duplicate: true })
  assert.throws(() => recovered.wait('replay', wait), /Stale/)
  const again = await local.reopen()
  assert.equal(await again.next(scopeId), null)
  assert.equal(again.inspect().position, 3)
  assert.deepEqual(again.withdraw('removed', wait, 'wait', 'deletion:1'), { position: 3, duplicate: true })
})

test('P24 · unregistered entries, a failed trial and incompatible state keep the usable implementation', async t => {
  let time = 100
  const local = await fixture(t, { now: () => time })
  const role = local.role
  const job = work('old')
  role.wait('wait', { ...job, ref: 'checkpoint' })
  role.receive('receipt', { ...job, ref: 'reply' })
  const before = role.inspect()
  for (const name of ['../plugin.mjs', 'cmd /c echo', '__proto__', 'constructor']) {
    await assert.rejects(role.replace(name as 'scan', before.bindingId), /Unknown receipt implementation/)
  }
  const original = AssemblyHost.prototype.start
  const startup = t.mock.method(AssemblyHost.prototype, 'start', async function (this: AssemblyHost) {
    if (this.trial) throw new Error('trial initialization interrupted')
    return original.call(this)
  })
  await assert.rejects(role.replace('priority', before.bindingId), /trial initialization interrupted/)
  startup.mock.restore()
  assert.deepEqual(role.inspect(), before)
  assert.equal((await role.next(scopeId))?.workId, job.workId)
  const recovered = await local.reopen()
  assert.deepEqual(recovered.inspect(), before)
  await recovered.replace('priority', before.bindingId)
  const delayed = work('delayed')
  recovered.wait('delay', { ...delayed, ref: 'deferred', priority: 100, notBefore: 200 })
  recovered.receive('reply:2', { ...delayed, ref: 'newer' })
  const current = recovered.inspect()
  assert.equal((await recovered.next(scopeId))?.workId, job.workId)
  await assert.rejects(recovered.replace('scan', current.bindingId), /Unsupported role schema work:2/)
  assert.deepEqual(recovered.inspect(), current)
  time = 200
  const reopened = await local.reopen()
  assert.equal((await reopened.next(scopeId))?.workId, delayed.workId)
})

test('P24 · isolate scope and attempt and recheck replacement authority at commit', async t => {
  let permission = true, replaceChecks = 0
  const local = await fixture(t, { authorize: action => {
    if (action === 'replace') return ++replaceChecks !== 4
    return permission
  } })
  const role = local.role
  const job = work('same')
  role.wait('a', { ...job, ref: 'checkpoint' })
  role.receive('b', { ...job, attempt: 2, ref: 'other-attempt' })
  role.receive('c', { ...job, scopeId: 'other', ref: 'other-scope' })
  assert.equal(await role.next(scopeId), null)
  const before = role.inspect()
  await assert.rejects(role.replace('priority', before.bindingId), /access denied/)
  assert.deepEqual(role.inspect(), before)
  role.receive('d', { ...job, ref: 'correct' })
  const pending = role.next(scopeId)
  permission = false
  await assert.rejects(pending, /access denied/)
  permission = true
  await role.replace('priority', before.bindingId)
  assert.equal((await role.next(scopeId))?.receiptRef, 'correct')
  assert.equal(await role.next('other'), null)
})

test('P24 · trial keeps the old endpoint visible and the activation transaction includes intervening writes', async t => {
  const local = await fixture(t)
  const role = local.role
  const first = work('before-trial'), late = work('during-trial')
  role.wait('first', { ...first, ref: 'first' })
  role.receive('early', { ...first, ref: 'early' })
  role.wait('second', { ...late, priority: 5, ref: 'second' })
  const before = role.inspect()
  const publication = role.replace('priority', before.bindingId)
  assert.deepEqual(role.inspect(), before)
  role.receive('during', { ...late, ref: 'intervening-receipt' })
  await assert.rejects(role.replace('priority', before.bindingId), /in progress/)
  assert.equal((await publication).position, 4)
  const selected = await role.next(scopeId)
  assert.equal(selected?.receiptRef, 'intervening-receipt')
  const reopened = await local.reopen()
  assert.deepEqual(await reopened.next(scopeId), selected)
})

test('P24 · migration rejects a missing operation receipt even when all role records are readable', async t => {
  const local = await fixture(t)
  const role = local.role
  const job = work('with-evidence')
  role.wait('wait', { ...job, ref: 'checkpoint' })
  role.receive('reply', { ...job, ref: 'receipt' })
  const before = role.inspect()
  const list = local.db.list.bind(local.db)
  const partial = t.mock.method(local.db, 'list', (bucket: string) =>
    bucket.startsWith('harness.roles.') && bucket.includes('"receipts"') ? list(bucket).slice(1) : list(bucket))
  await assert.rejects(role.replace('priority', before.bindingId), /Role receipts incomplete/)
  partial.mock.restore()
  assert.deepEqual(role.inspect(), before)
  const chosen = await role.next(scopeId)
  assert.equal(chosen?.workId, job.workId)
  assert.deepEqual(role.consume('done', chosen!), { position: 3, duplicate: false })
  assert.equal(await (await local.reopen()).next(scopeId), null)
})

test('P24 · a pending memory correction and its early confirmation share one account transaction', async t => {
  const local = await fixture(t)
  const ctx = { actorId: accountId, scopeId, purpose: 'annual-report' }
  const policy = { authorize: () => true }
  const memory = new MemoryManager(local.db, policy)
  memory.ensureScope(ctx)
  const draft = memory.propose(ctx, { text: '金额按元列示' })
  const first = memory.confirm(ctx, draft.id, draft.version)
  const pending = memory.edit(ctx, first.id, first.version, { text: '金额按万元列示' })
  const job = work(pending.id)
  const receipt = { ...job, ref: 'confirmation:2026' }
  local.role.receive('early', receipt)
  local.role.wait('review', { ...job, ref: first.id })
  await local.role.replace('priority', local.role.inspect().bindingId)
  const role = await local.reopen()
  const current = new MemoryManager(local.db, policy)
  assert.deepEqual(current.pending(ctx), [pending])
  const match = await role.next(scopeId)
  assert.equal(match?.waitRef, first.id)
  assert.equal(match?.receiptRef, receipt.ref)
  const apply = (version: number) => local.db.transaction(() => {
    role.consume('apply', match!)
    return current.confirm(ctx, match!.workId, version)
  })
  assert.throws(() => apply(pending.version + 1), { code: 'changed' })
  assert.deepEqual(await role.next(scopeId), match)
  assert.equal(apply(pending.version).version, 2)
  assert.equal(apply(pending.version).version, 2)
  await role.replace('scan', role.inspect().bindingId)
  const reopened = await local.reopen()
  assert.equal(reopened.receive('early', receipt).duplicate, true)
  assert.equal(await reopened.next(scopeId), null)
  assert.deepEqual(new MemoryManager(local.db, policy).history(ctx, first.id).map(r => r.text),
    ['金额按元列示', '金额按万元列示'])
})
