import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { AssemblyError, AssemblyHost, Publication, preflight, type AssemblySpec, type Loaders,
  type Proposal, type SwitchOptions } from '../src/kernel/assembly/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const id = 'demo.publication'
const version = '1.0.0'
const host = { partitionId: 'room-1', trust: () => true }

function spec(setting: string, planRev = 2): AssemblySpec {
  return {
    profileId: 'local', planRev,
    contracts: [{ id, version, kind: 'single', methods: {
      read: { input: true, output: true },
      admit: { input: true, output: true, effect: 'write', idempotent: true },
    } }],
    bundles: [{
      bundle: id, publisher: id, version, digest: 'a'.repeat(64),
      plugins: [{ id, version, modes: ['A'], provides: [{ name: 'svc', contract: id + '@' + version }] }],
    }],
    plugins: { [id]: { enabled: true, mode: 'A', start: 'auto', phase: 2, config: { setting } } },
  }
}

async function fixture(t: TestContext, failCleanup = false) {
  const db = new SqliteStore()
  const journal = new Publication(db, 'local')
  const job = Promise.withResolvers<void>()
  const starts: string[] = []
  const loaders: Loaders = { [id]: ctx => {
    if (ctx.planRev !== 1) starts.push((ctx.trial ? 'trial:' : 'live:') + ctx.config.setting)
    return {
      services: { svc: () => ({
        read: () => ctx.config.setting,
        admit: (_, call) => { call.trackJob('existing', () => job.promise); return true },
      }) },
      dispose() { if (ctx.trial && failCleanup) throw new Error('trial cleanup failed') },
    }
  } }
  const old = new AssemblyHost(spec('old', 1), loaders, host)
  t.after(async () => { job.resolve(); await old.stop(); db.close() })
  await old.start()
  const reader = await old.resolve(id)
  t.after(() => reader.release())
  const initial = journal.initial(old.plan, 'data-old')
  const a = spec('A')
  const approved = journal.preview(old.plan, preflight(a), 'data-A')
  // preview() freezes its result. A caller may also pass an equivalent, deserialized proposal.
  const input = structuredClone(approved)
  async function publish(next: AssemblySpec, overrides: Partial<SwitchOptions> = {}) {
    const destination = await journal.publish(old, input, next, {
      approvedId: approved.id, host, trial: loaders, live: loaders, verifyData: () => true, ...overrides,
    })
    t.after(() => destination.stop())
    return destination
  }
  async function assertOldServing() {
    assert.deepEqual(journal.read(), initial)
    assert.equal(old.status, 'SERVING')
    assert.equal(old.preparing, false)
    assert.equal(old.frozen, false)
    assert.equal(await reader.invoke('read', null), 'old')
  }
  return { journal, old, reader, job, starts, a, approved, input, publish, assertOldServing }
}

test('STAGED cannot authorize a different trial by changing the nested candidate digest', async t => {
  const { input, approved, publish, starts, assertOldServing } = await fixture(t)
  const b = spec('B')
  const digest = preflight(b).digest
  assert.notEqual(digest, approved.candidate.digest)
  await assert.rejects(publish(b, {
    onPhase(phase) {
      if (phase === 'STAGED') Reflect.set(input.candidate, 'digest', digest)
    },
  }), { code: 'REV_CONFLICT' })
  await assertOldServing()
  assert.deepEqual(starts, [])
})

test('draining admitted jobs cannot transfer approval to another staged proposal', async t => {
  const { journal, old, job, input, approved, publish, starts, assertOldServing } = await fixture(t)
  const b = spec('B')
  const other = journal.preview(old.plan, preflight(b), 'data-B')
  await old.invoke(id, 'admit', null)
  assert.equal(old.activeJobs, 1)
  const result = publish(b).then(() => 'accepted', error => error instanceof AssemblyError ? error.code : String(error))
  // Let the STAGED callback finish and waitForJobs block on the actual tracked job.
  await setImmediate()
  if (!Object.isFrozen(input)) Object.assign(input, other)
  job.resolve()
  assert.deepEqual({
    outcome: await result, starts, otherPhase: journal.history(other.id)?.phase,
    dataGen: journal.read().dataGen, old: old.status,
  }, {
    outcome: 'REV_CONFLICT', starts: [], otherPhase: 'STAGED',
    dataGen: approved.expected.dataGen, old: 'SERVING',
  })
  await assertOldServing()
})

test('identical plan digests cannot redirect verification or commit to an unapproved data generation', async t => {
  const { journal, old, input, approved, a, publish, assertOldServing } = await fixture(t)
  const other = journal.preview(old.plan, preflight(a), 'data-B')
  assert.equal(other.candidate.digest, approved.candidate.digest)
  const verified: Proposal[] = []
  const next = await publish(a, {
    onPhase(phase) { if (phase === 'STAGED' && !Object.isFrozen(input)) Object.assign(input, other) },
    verifyData(proposal) { verified.push(structuredClone(proposal)); return true },
  }).catch(error => {
    if (error instanceof AssemblyError && ['REV_CONFLICT', 'DENIED'].includes(error.code)) return undefined
    throw error
  })
  for (const proposal of verified) assert.deepEqual(proposal, approved)
  assert.equal(journal.history(other.id)?.phase, 'STAGED')
  if (!next) return assertOldServing()
  assert.equal(verified.length, 1)
  assert.deepEqual(journal.read(), approved.candidate)
  assert.equal(journal.history(approved.id)?.phase, 'VERIFIED')
})

test('a committed switch activates the approved revision and invalidates old handles', async t => {
  const { journal, old, reader, approved, a, publish, starts } = await fixture(t)
  const next = await publish(a)
  assert.deepEqual(journal.read(), approved.candidate)
  assert.equal(journal.history(approved.id)?.phase, 'VERIFIED')
  assert.deepEqual(starts, ['trial:A', 'live:A'])
  assert.equal(next.partitionId, old.partitionId)
  assert.equal(next.plan.planRev, approved.candidate.planRev)
  assert.equal(old.status, 'STOPPED')
  assert.equal(await next.invoke(id, 'read', null), 'A')
  await assert.rejects(reader.invoke('read', null), { code: 'STALE_HANDLE' })
})

test('failure after COMMITTED reports the original recovery ID even if the caller edits its copy', async t => {
  const { journal, old, input, approved, a, publish } = await fixture(t)
  await assert.rejects(publish(a, {
    onPhase(phase) {
      if (phase !== 'COMMITTED') return
      Reflect.set(input, 'id', 'changed-after-commit')
      throw new Error('lost reply')
    },
  }), { code: 'RECOVERY_REQUIRED', detail: approved.id })
  assert.equal(old.status, 'STOPPED')
  assert.deepEqual(journal.read(), approved.candidate)
  assert.equal(journal.history(approved.id)?.phase, 'COMMITTED')
})

test('wrong approval, partition or revision cannot start a trial', async t => {
  for (const reason of ['approval', 'partition', 'revision']) {
    const { a, publish, starts, assertOldServing } = await fixture(t)
    const options = reason === 'approval' ? { approvedId: 'wrong' }
      : reason === 'partition' ? { host: { ...host, partitionId: 'room-2' } } : {}
    await assert.rejects(publish(reason === 'revision' ? spec('A', 3) : a, options),
      { code: reason === 'approval' ? 'DENIED' : 'REV_CONFLICT' })
    assert.deepEqual(starts, [])
    await assertOldServing()
  }
})

for (const code of ['PROBE_FAILED', 'CLEANUP_FAILED']) {
  test(code + ' cancels only the approved attempt and restores the old service', async t => {
    const { journal, approved, a, publish, starts, assertOldServing } = await fixture(t, code === 'CLEANUP_FAILED')
    await assert.rejects(publish(a, { probe: () => code !== 'PROBE_FAILED' }), { code })
    assert.deepEqual(starts, ['trial:A'])
    assert.equal(journal.history(approved.id)?.phase, 'CANCELLED')
    await assertOldServing()
  })
}
