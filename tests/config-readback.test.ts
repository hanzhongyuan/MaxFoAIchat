import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AssemblyError, AssemblyHost, preflight, Publication, type AssemblySpec, type HostOptions }
  from '../src/kernel/assembly/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const foundation = 'example.package.store'
const business = 'example.package.business'
function spec(planRev: number, body = 'private-startup-content'): AssemblySpec {
  return {
    profileId: 'office', planRev, contracts: [],
    bundles: [{
      bundle: 'example.package', publisher: 'example.package', version: '1.0.0', digest: 'a'.repeat(64),
      plugins: [foundation, business].map(id => ({ id, version: '1.0.0', modes: ['A'] })),
    }],
    plugins: {
      [foundation]: { enabled: true, mode: 'A', start: 'auto', phase: 1 },
      [business]: { enabled: true, mode: 'A', start: 'auto', phase: 2, config: { body } },
    },
  }
}

test('T03 L1 reads the published revision from disk, reports both sources and stops before L2', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-config-readback-'))
  const file = join(dir.path, 'private-storage-path.sqlite')
  const stored = spec(3, 'private-authoritative-content')
  const boot = spec(8)
  const db = new SqliteStore(file)
  t.after(() => { db.close(); dir.remove() })
  db.set('config', stored.profileId, stored)
  const published = new Publication(db, stored.profileId).initial(preflight(stored), 'private-data-generation')
  db.close()

  const events: string[] = []
  let live: SqliteStore
  const host = new AssemblyHost(boot, {
    [foundation]: () => {
      events.push('open')
      live = new SqliteStore(file)
      return { services: {}, dispose() { events.push('close'); live.close() } }
    },
    [business]: () => { events.push('L2'); return { services: {} } },
  }, {
    trust: () => true,
    restore(plan) {
      events.push('readback')
      live.verify()
      return new Publication(live, plan.profileId).read()
    },
  })
  t.after(() => host.stop())
  await host.start()
  const report = host.inspect()
  assert.equal(report.status, 'SAFE')
  assert.equal(report.reason, 'CONFIG_MISMATCH')
  assert.equal(report.planRev, boot.planRev)
  assert.equal(report.digest, preflight(boot).digest)
  await assert.rejects(host.enable(business), { code: 'NOT_READY' })
  assert.deepEqual(events, ['open', 'readback', 'close'])
  await host.stop()
  const reopened = new SqliteStore(file)
  try {
    assert.deepEqual(reopened.get('config', stored.profileId), stored)
    assert.deepEqual(new Publication(reopened, stored.profileId).read(), published)
  } finally { reopened.close() }
  assert.deepEqual(report.configMismatch, {
    startup: { source: 'startup-manifest', planRev: 8 },
    readback: { source: 'authoritative-store', planRev: 3 },
    profileMatches: true, digestMatches: false,
  })
  assert.doesNotMatch(JSON.stringify(report), /private-/)
  assert.equal(Reflect.set(report.configMismatch.readback, 'planRev', 42), false)
  assert.deepEqual(host.inspect().configMismatch, report.configMismatch)
})

function setup(restore: NonNullable<HostOptions['restore']>) {
  let starts = 0
  const host = new AssemblyHost(spec(8), {
    [foundation]: () => ({ services: {} }),
    [business]: () => { starts++; return { services: {} } },
  }, { trust: () => true, restore })
  return { host, starts: () => starts }
}

test('T03 checks revision, profile and digest separately without echoing callback data', async t => {
  const expected = preflight(spec(8))
  const changed = preflight(spec(8, 'private-changed-content'))
  for (const [record, planRev, profileMatches, digestMatches] of [
    [changed, 8, true, false],
    [{ ...expected, planRev: 9 }, 9, true, true],
    [{ ...expected, profileId: 'private-other-profile' }, 8, false, true],
    [{ ...expected, planRev: Number.MAX_SAFE_INTEGER + 1 }, null, true, true],
    [{ ...expected, digest: 'private-credential', source: 'private-connection-string' }, 8, true, false],
  ] as const) {
    const { host, starts } = setup(async () => record)
    t.after(() => host.stop())
    await host.start()
    const report = host.inspect()
    assert.equal(report.status, 'SAFE')
    assert.equal(report.reason, 'CONFIG_MISMATCH')
    assert.equal(starts(), 0)
    assert.deepEqual(report.configMismatch, {
      startup: { source: 'startup-manifest', planRev: 8 },
      readback: { source: 'authoritative-store', planRev },
      profileMatches, digestMatches,
    })
    assert.doesNotMatch(JSON.stringify(report), /private-/)
  }
})

test('T03 a legacy mismatch identifies the source without inventing a readback revision', async t => {
  const { host, starts } = setup(() => 'private-legacy-value')
  t.after(() => host.stop())
  await host.start()
  const report = host.inspect()
  assert.equal(report.status, 'SAFE')
  assert.equal(report.reason, 'CONFIG_MISMATCH')
  assert.equal(starts(), 0)
  assert.deepEqual(report.configMismatch, {
    startup: { source: 'startup-manifest', planRev: 8 },
    readback: { source: 'authoritative-store', planRev: null },
    profileMatches: null, digestMatches: false,
  })
  assert.doesNotMatch(JSON.stringify(report), /private-/)
})

test('T03 both a matching structured record and a legacy digest permit one L2 startup', async t => {
  const stored = preflight(spec(8))
  for (const result of [stored, stored.digest]) {
    const { host, starts } = setup(() => result)
    t.after(() => host.stop())
    await Promise.all([host.start(), host.start()])
    assert.equal(host.status, 'SERVING')
    assert.equal(starts(), 1)
    assert.equal(host.inspect().configMismatch, undefined)
  }
})

test('T03 read errors cannot leak arbitrary adapter error codes or pretend a record was read', async t => {
  const { host, starts } = setup(() => { throw new AssemblyError('private-token', 'private-config') })
  t.after(() => host.stop())
  await host.start()
  const report = host.inspect()
  assert.equal(report.status, 'SAFE')
  assert.equal(starts(), 0)
  assert.doesNotMatch(JSON.stringify(report), /private-/)
  assert.equal(report.reason, 'STORE_UNAVAILABLE')
  assert.equal(report.configMismatch, undefined)
})
