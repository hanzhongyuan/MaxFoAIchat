import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { DomainStore, SqliteStore, type DomainHead, type DomainSnapshot } from '../src/kernel/store/index.ts'

function withDomain<T>(path: string, run: (domain: DomainStore) => T): T {
  const db = new SqliteStore(path)
  try {
    const domain = new DomainStore(db, 'team', 'reports', 1)
    try { return run(domain) } finally { domain.close() }
  } finally { db.close() }
}

function snapshots(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-domain-replay-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const target = join(root, 'target.sqlite')
  return withDomain(join(root, 'source.sqlite'), source => {
    source.set('doc', 'key', 'A')
    const a = source.snapshot()
    source.set('doc', 'key', 'B')
    return { target, a, b: source.snapshot(), bAfterA: source.snapshot(a.manifest.source) }
  })
}

function stage(domain: DomainStore, snapshot: DomainSnapshot) {
  domain.beginImport(snapshot.manifest, snapshot.digest)
  for (const [index, rows] of snapshot.chunks.entries()) domain.stageChunk(snapshot.digest, index, rows)
}

function assertCurrentB(domain: DomainStore, digest: string, receipt: DomainHead) {
  assert.deepEqual(domain.publication(digest), receipt)
  assert.deepEqual(domain.head(), receipt)
  assert.equal(domain.get('doc', 'key'), 'B')
  assert.equal(domain.revision('doc', 'key'), 2)
}

test('replaying A after restart returns its historical receipt without reactivating A or authorizing a write', t => {
  const { target, a, bAfterA } = snapshots(t)
  const { first, second } = withDomain(target, domain => {
    stage(domain, a)
    const first = domain.publish(a.digest)
    stage(domain, bAfterA)
    const second = domain.publish(bAfterA.digest)
    assert.notEqual(first.dataGen, second.dataGen)
    assert.equal(domain.collect(first.dataGen), 'done')
    return { first, second }
  })

  withDomain(target, domain => {
    assertCurrentB(domain, bAfterA.digest, second)
    domain.beginImport(a.manifest, a.digest)
    const replay = domain.publish(a.digest)
    assert.deepEqual(replay, first)
    assertCurrentB(domain, bAfterA.digest, second)
    assert.throws(() => domain.commit(replay, [
      { kind: 'set', bucket: 'doc', id: 'key', value: 'stale', expectedRevision: 2 },
    ]), /Domain version conflict/)
  })
  withDomain(target, domain => {
    assert.deepEqual(domain.publication(a.digest), first)
    assertCurrentB(domain, bAfterA.digest, second)
  })
})

test('a second connection publishing B during validation prevents A from switching the head or leaving a receipt', t => {
  const { target, a, b } = snapshots(t)
  const winner = withDomain(target, old => withDomain(target, newer => {
    stage(old, a)
    stage(newer, b)
    let receipt: DomainHead | undefined
    assert.throws(() => old.publish(a.digest, view => {
      assert.equal(view.get('doc', 'key'), 'A')
      // Both imports began at the same root. B commits before A takes its write lock.
      receipt = newer.publish(b.digest)
      assertCurrentB(newer, b.digest, receipt)
      assert.equal(view.get('doc', 'key'), 'A')
    }), /Domain version conflict/)
    assert.ok(receipt)
    assert.equal(old.publication(a.digest), undefined)
    assertCurrentB(old, b.digest, receipt)
    return receipt
  }))

  withDomain(target, domain => {
    assert.throws(() => domain.publish(a.digest), /Domain version conflict/)
    assert.equal(domain.publication(a.digest), undefined)
    assertCurrentB(domain, b.digest, winner)
  })
})

test('a concurrent duplicate of A completed during validation stays historical once B is active', t => {
  const { target, a, bAfterA } = snapshots(t)
  withDomain(target, waiting => withDomain(target, writer => {
    stage(waiting, a)
    let first: DomainHead | undefined
    let second: DomainHead | undefined
    const replay = waiting.publish(a.digest, view => {
      assert.equal(view.get('doc', 'key'), 'A')
      first = writer.publish(a.digest)
      stage(writer, bAfterA)
      second = writer.publish(bAfterA.digest)
    })
    assert.ok(first && second)
    assert.deepEqual(replay, first)
    assertCurrentB(waiting, bAfterA.digest, second)
  }))
})
