import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { DomainStore, SqliteStore, WriteQueue, stageArchive, writeArchive,
  type Store, type StoreChange } from '../src/kernel/store/index.ts'

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

test('JSON snapshots and ordered bucket scans preserve arbitrary string keys', () => {
  const store: Store = new SqliteStore()
  const item = { parts: ['原文'] }
  const id = 'a\0b\ud800'
  store.set('中文', id, item)
  store.set('中文', 'a', 0)
  store.set('中文', '', null)
  item.parts.push('uncommitted')
  store.get<typeof item>('中文', id)!.parts.push('not persisted')
  assert.deepEqual(store.list('中文'), [{ parts: ['原文'] }, 0, null])
  store.set('中文', id, false)
  assert.deepEqual(store.entries('中文'), [[id, false], ['a', 0], ['', null]])
  assert.deepEqual(store.entries('中文\0'), [])
  assert.throws(() => store.set('bad', '1', undefined), /JSON/)
  assert.throws(() => store.set('bad', '1', 2n), /BigInt/)
  assert.equal(store.delete('中文', ''), true)
  assert.equal(store.delete('中文', ''), false)
  store.close()
  store.close()
  assert.throws(() => store.get('中文', 'a'), /closed/)
})

test('savepoints isolate nested failures and outer rollback discards released savepoints', () => {
  const store = new SqliteStore()
  const result = store.transaction(() => {
    store.set('root', 'write', 1)
    assert.throws(() => store.transaction(() => {
      store.set('root', 'write', 2)
      store.transaction(() => store.set('root', 'extra', true))
      throw new Error('inner')
    }), /inner/)
    assert.throws(() => store.close(), /transaction/)
    return store.list('root')
  })
  assert.deepEqual(result, [1])
  assert.throws(() => store.transaction(() => {
    store.transaction(() => store.delete('root', 'write'))
    throw new Error('outer')
  }), /outer/)
  assert.deepEqual(store.list('root'), [1])
  store.close()
})

test('an async callback or deferred continuation cannot write outside its transaction', async () => {
  const store = new SqliteStore()
  assert.throws(() => store.transaction(async () => store.set('work', 'a', 1)), /synchronous/)
  let continuation!: Promise<void>
  assert.throws(() => store.transaction(() => {
    store.set('work', 'b', 2)
    continuation = Promise.resolve().then(() => store.set('work', 'c', 3))
    return continuation
  }), /synchronous/)
  await assert.rejects(continuation, /ended/)
  assert.deepEqual(store.list('work'), [])
  store.close()
})

test('P04 account binding survives restarts and rejects substituted stores', t => {
  const dir = temp(t)
  const alice = SqliteStore.forAccount(dir, '../alice')
  const [aliceFile] = readdirSync(dir).filter(f => f.endsWith('.sqlite'))
  assert.match(aliceFile, /^[a-f\d]{64}\.sqlite$/)
  const probe = alice.verify()
  assert.equal(probe.durability, 'disk')
  assert.equal(probe.journal, 'wal')
  assert.equal(probe.synchronous, 2)
  assert.equal(probe.foreignKeys, true)
  assert.ok(probe.sizeBytes > 0)
  alice.set('draft', 'room', 'Alone')
  assert.equal(alice.flush().busy, false)
  alice.close()
  const bob = SqliteStore.forAccount(dir, '../ALICE')
  assert.equal(bob.get('draft', 'room'), undefined)
  assert.notEqual(bob.inspect().transactionDomainId, probe.transactionDomainId)
  bob.close()
  const again = SqliteStore.forAccount(dir, '../alice')
  assert.equal(again.get('draft', 'room'), 'Alone')
  assert.equal(again.inspect().transactionDomainId, probe.transactionDomainId)
  again.close()
  const bobFile = readdirSync(dir).find(f => f.endsWith('.sqlite') && f !== aliceFile)!
  copyFileSync(join(dir, aliceFile), join(dir, bobFile))
  assert.throws(() => SqliteStore.forAccount(dir, '../ALICE'), /account mismatch/)
  assert.throws(() => new SqliteStore(join(dir, aliceFile)), /account mismatch/)
  assert.throws(() => SqliteStore.forAccount(dir, ''), /account ID/)
  assert.throws(() => new SqliteStore('//other-host/share/data'), /local/)
})

test('Windows long account paths work or explain the SQLite path limitation without redirecting', {
  skip: process.platform !== 'win32',
}, t => {
  const root = temp(t)
  const dir = join(root, 'a'.repeat(95), 'b'.repeat(95))
  try {
    const db = SqliteStore.forAccount(dir, 'long-path')
    try {
      db.set('account', 'roundtrip', 1)
      assert.equal(db.get('account', 'roundtrip'), 1)
    } finally { db.close() }
  } catch (error) {
    assert.ok(error instanceof Error && error.cause instanceof Error &&
      error.message.includes('shorter local directory'), String(error))
    assert.equal(error.message.includes(root), false)
  }
  assert.deepEqual(readdirSync(root), ['a'.repeat(95)])
})

test('v1 schema is migrated atomically, future and unrelated schemas are rejected', t => {
  const dir = temp(t)
  const path = join(dir, 'legacy.sqlite')
  const legacy = new DatabaseSync(path)
  legacy.exec(`CREATE TABLE kv(bucket TEXT, id TEXT, value TEXT, PRIMARY KEY(bucket, id));
    INSERT INTO kv VALUES ('"x"', '"y"', '42'); PRAGMA user_version = 1;`)
  legacy.close()
  assert.throws(() => new SqliteStore(path, 'unproven'), /account mismatch/)
  const upgraded = new SqliteStore(path)
  assert.equal(upgraded.get('x', 'y'), 42)
  assert.equal(upgraded.verify().schemaVersion, 2)
  upgraded.close()
  const next = new DatabaseSync(path)
  next.exec('PRAGMA user_version = 999')
  next.close()
  assert.throws(() => new SqliteStore(path), /format/)
  const other = join(dir, 'other.sqlite')
  const foreign = new DatabaseSync(other)
  foreign.exec('CREATE TABLE unrelated(id INTEGER PRIMARY KEY)')
  foreign.close()
  assert.throws(() => new SqliteStore(other), /format/)
  const badPath = join(dir, 'bad.sqlite')
  const bad = new DatabaseSync(badPath)
  bad.exec(`CREATE TABLE kv(bucket TEXT, id TEXT, value TEXT, PRIMARY KEY(bucket, id));
    INSERT INTO kv VALUES ('"x"', '"y"', 'invalid'); PRAGMA user_version = 1;`)
  bad.close()
  assert.throws(() => new SqliteStore(badPath), /constraint/)
  const preserved = new DatabaseSync(badPath)
  assert.equal(preserved.prepare('PRAGMA user_version').get()!.user_version, 1)
  assert.equal(preserved.prepare('SELECT value FROM kv').get()!.value, 'invalid')
  preserved.close()
})

test('T38/T46 process termination before and after commit leaves no half-write', t => {
  const path = join(temp(t), 'cut.sqlite')
  const url = new URL('../src/kernel/store/index.ts', import.meta.url)
  for (const stage of ['write', 'outbox', 'commit']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { SqliteStore } from ${JSON.stringify(url.href)}
      const store = new SqliteStore(process.argv[1])
      store.transaction(() => {
        store.set('work', 'id', 1)
        if (process.argv[2] === 'write') process.exit(52)
        store.set('outbox', 'next', true)
        if (process.argv[2] === 'outbox') process.exit(52)
        store.set('consumed', 'id', true)
      })
      process.exit(52)
    `, path, stage], { timeout: 15000, windowsHide: true, encoding: 'utf8' })
    assert.equal(child.status, 52, child.stderr || child.error?.message)
    const store = new SqliteStore(path)
    assert.equal(store.get('work', 'id'), stage === 'commit' ? 1 : undefined)
    assert.equal(store.get('outbox', 'next'), stage === 'commit' ? true : undefined)
    assert.equal(store.get('consumed', 'id'), stage === 'commit' ? true : undefined)
    store.close()
  }
})

test('read-only transactions and paged key scans include no writes or cursor duplicates', () => {
  const db = new SqliteStore()
  for (const id of ['c', 'a', 'b']) db.set('x', id, id)
  db.readTransaction(() => {
    assert.throws(() => db.transaction(() => db.delete('x', 'a')), /Read-only/)
    assert.throws(() => db.set('x', 'a', 'new'), /Read-only/)
    assert.deepEqual(db.page('x', 2), [['a', 'a'], ['b', 'b']])
    assert.deepEqual(db.page('x', 2, 'b'), [['c', 'c']])
    assert.deepEqual(db.page('x', 1, 'c'), [])
  })
  db.close()
})

test('WAL readers keep their original cut while a second connection commits and changes the fence', t => {
  const path = join(temp(t), 'shared.sqlite')
  const first = new SqliteStore(path)
  const second = new SqliteStore(path)
  const reader = new DomainStore(first, 'team', 'reports', 1)
  const writer = new DomainStore(second, 'team', 'reports', 1)
  reader.set('doc', 'rev', 'first')
  const previous = reader.head()
  first.readTransaction(() => {
    assert.equal(reader.get('doc', 'rev'), 'first')
    writer.set('doc', 'rev', 'second')
    assert.equal(reader.get('doc', 'rev'), 'first')
  })
  assert.equal(reader.get('doc', 'rev'), 'second')
  assert.throws(() => reader.commit(previous, [
    { kind: 'set', bucket: 'doc', id: 'rev', value: 'stale', expectedRevision: 1 },
  ]), /version conflict/)
  writer.advanceFence(writer.head(), 2)
  assert.throws(() => reader.set('doc', 'rev', 'stale'), /fence/)
  assert.equal(new DomainStore(first, 'team', 'reports', 2).get('doc', 'rev'), 'second')
  reader.close()
  writer.close()
  second.close()
  first.close()
})

test('T50 compare-and-set checks the domain and every row, including tombstones', () => {
  const db = new SqliteStore()
  const domain = new DomainStore(db, 'one', 'project', 1)
  const original = domain.head()
  const next = domain.commit(original, [
    { bucket: 'items', id: 'a', kind: 'set', value: 1, expectedRevision: 0 },
    { bucket: 'items', id: 'b', kind: 'set', value: 2, expectedRevision: 0 },
  ])
  assert.equal(next.commitSeq, 1)
  assert.throws(() => domain.commit(original, [
    { bucket: 'items', id: 'a', kind: 'set', value: 9, expectedRevision: 1 },
  ]), /version conflict/)
  assert.throws(() => domain.commit(next, [
    { bucket: 'items', id: 'a', kind: 'delete', expectedRevision: 1 },
    { bucket: 'items', id: 'b', kind: 'set', value: 9, expectedRevision: 0 },
  ]), /version conflict/)
  assert.deepEqual(domain.entries('items'), [['a', 1], ['b', 2]])
  assert.deepEqual(domain.head(), next)
  domain.transaction(() => {
    assert.throws(() => domain.transaction(() => {
      domain.set('items', 'a', 7)
      throw new Error('rollback')
    }), /rollback/)
    assert.equal(domain.get('items', 'a'), 1)
    domain.delete('items', 'b')
  })
  assert.equal(domain.revision('items', 'b'), 2)
  assert.deepEqual(domain.list('items'), [1])
  assert.equal(domain.head().commitSeq, 2)
  domain.set('items', 'c', 3)
  domain.set('items', 'd', 4)
  assert.deepEqual(domain.page('items', 1, 'a'), [['c', 3]])
  assert.deepEqual(domain.page('items', 3, undefined, ['a', 'd']), [['a', 1], ['c', 3]])
  assert.deepEqual(domain.page('items', 1, 'd'), [])
  assert.throws(() => domain.transaction(() => {
    for (let i = 0; i < 257; i++) domain.set('bulk', String(i), i)
  }), /too large/)
  assert.equal(domain.list('bulk').length, 0)
  assert.equal(domain.head().commitSeq, 4)
  domain.close()
  db.close()
})

test('T53/Q-02 staged imports remain invisible across restart and switch only the affected domain', t => {
  const path = join(temp(t), 'app.sqlite')
  const sender = new SqliteStore()
  const source = new DomainStore(sender, 'team', 'X', 1)
  let local = new SqliteStore(path)
  let x = new DomainStore(local, 'team', 'X', 2)
  let y = new DomainStore(local, 'team', 'Y', 1)
  source.set('work', '0', 'old')
  const first = source.snapshot()
  x.beginImport(first.manifest, first.digest)
  x.stageChunk(first.digest, 0, first.chunks[0])
  x.publish(first.digest)
  for (let batch = 0; batch < 4; batch++) source.transaction(() => {
    for (let i = 0; i < 250; i++) {
      const index = batch * 250 + i
      source.set('work', String(index), index)
    }
  })
  const data = source.snapshot(x.head(), 250)
  assert.equal(data.chunks.length, 4)
  assert.throws(() => x.beginImport(data.manifest, first.digest), /manifest/)
  assert.throws(() => y.beginImport(data.manifest, data.digest), /incompatible/)
  x.beginImport(data.manifest, data.digest)
  const corrupt = structuredClone(data.chunks[0])
  corrupt[0].value = 'wrong'
  assert.throws(() => x.stageChunk(data.digest, 0, corrupt), /mismatch/)
  for (const index of [2, 0, 2, 1]) {
    x.stageChunk(data.digest, index, data.chunks[index])
    y.set('progress', String(index), index)
    assert.deepEqual(x.list('work'), ['old'])
    assert.throws(() => x.publish(data.digest), /Incomplete/)
  }
  x.close()
  y.close()
  local.close()
  local = new SqliteStore(path)
  x = new DomainStore(local, 'team', 'X', 2)
  y = new DomainStore(local, 'team', 'Y', 1)
  assert.deepEqual(x.list('work'), ['old'])
  assert.equal(y.head().commitSeq, 4)
  x.beginImport(data.manifest, data.digest)
  x.stageChunk(data.digest, 3, data.chunks[3])
  const old = x.pin()
  assert.throws(() => local.transaction(() => {
    x.publish(data.digest)
    throw new Error('before physical commit')
  }), /physical commit/)
  assert.deepEqual(x.list('work'), ['old'])
  const receipt = x.publish(data.digest)
  assert.deepEqual(x.publish(data.digest), receipt)
  assert.equal(x.list('work').length, 1000)
  assert.equal(x.get('work', '0'), 0)
  assert.equal(old.get('work', '0'), 'old')
  assert.equal(x.collect(old.head.dataGen), 'pinned')
  old.release()
  assert.equal(x.collect(old.head.dataGen), 'done')
  assert.throws(() => x.collect(receipt.dataGen), /Active/)
  assert.deepEqual(y.list('progress'), [0, 1, 2])
  x.close()
  y.close()
  local.close()
  for (let restart = 0; restart < 2; restart++) {
    const reopened = new SqliteStore(path)
    const recovered = new DomainStore(reopened, 'team', 'X', 2)
    assert.deepEqual(recovered.publication(data.digest), receipt)
    assert.equal(recovered.get('work', '812'), 812)
    recovered.close()
    reopened.close()
  }
  source.close()
  sender.close()
})

test('T52/T54 concurrent mutation, revocation or takeover prevents stale recovery', () => {
  const sender = new SqliteStore()
  const source = new DomainStore(sender, 'one', 'A', 1)
  source.set('data', 'key', 'record')
  const data = source.snapshot()
  for (const change of ['business', 'control', 'fence']) {
    const target = new SqliteStore()
    const x = new DomainStore(target, 'one', 'A', 1)
    x.beginImport(data.manifest, data.digest)
    x.stageChunk(data.digest, 0, data.chunks[0])
    const pin = x.pin()
    let active = x
    if (change === 'business') x.set('data', 'key', 'new')
    if (change === 'control') x.recordControl(0, 'revoked', true)
    if (change === 'fence') {
      x.advanceFence(x.head(), 2)
      assert.throws(() => x.set('data', 'key', 'old client'), /fence/)
      active = new DomainStore(target, 'one', 'A', 2)
    }
    assert.throws(() => pin.get('data', 'key'), /expired|conflict|fence/)
    pin.release()
    assert.throws(() => active.publish(data.digest), /conflict/)
    assert.equal(active.get('data', 'key'), change === 'business' ? 'new' : undefined)
    assert.equal(active.control('revoked'), change === 'control' ? true : undefined)
    active.discardImport(data.digest)
    assert.equal(active.collect(active.retired()[0]), 'done')
    active.close()
    x.close()
    target.close()
  }
  source.close()
  sender.close()
})

test('T66 host rejects incomplete business evidence before publishing, with no write authority on the view', () => {
  const from = new SqliteStore()
  const to = new SqliteStore()
  const source = new DomainStore(from, 'user', 'agent', 1)
  const target = new DomainStore(to, 'user', 'agent', 2)
  source.set('receipts', 'message', 'ACK')
  const cut = source.snapshot()
  target.beginImport(cut.manifest, cut.digest)
  target.stageChunk(cut.digest, 0, cut.chunks[0])
  const escaped = target.inspectImport(cut.digest, reader => reader)
  assert.throws(() => escaped.list('receipts'), /expired/)
  assert.throws(() => target.publish(cut.digest, reader => {
    assert.deepEqual(reader.list('receipts'), ['ACK'])
    return reader.get('inbox', 'message') !== undefined
  }), /validation/)
  assert.throws(() => target.publish(cut.digest, () => to.set('danger', 'x', true)), /Read-only/)
  assert.equal(target.head().commitSeq, 0)
  assert.equal(target.get('receipts', 'message'), undefined)
  source.set('inbox', 'message', 'content')
  const good = source.snapshot()
  target.beginImport(good.manifest, good.digest)
  target.stageChunk(good.digest, 0, good.chunks[0])
  target.publish(good.digest, reader => reader.get('inbox', 'message') === 'content')
  assert.equal(target.get('receipts', 'message'), 'ACK')
  assert.equal(target.get('inbox', 'message'), 'content')
  from.close()
  to.close()
})

test('streamed pages and receipts handle multiple manifest pages, stale readers and changed controls', () => {
  const from = new SqliteStore()
  const to = new SqliteStore()
  const source = new DomainStore(from, 'user', 'agent', 1)
  const target = new DomainStore(to, 'user', 'agent', 2)
  for (let i = 0; i < 258; i++) source.set('queue', String(i), i)
  const stream = source.snapshotStream(undefined, 1)
  assert.equal(stream.next().done, false)
  source.set('queue', 'late', 259)
  assert.throws(() => stream.next(), /version conflict/)
  source.recordControl(0, 'deleted', { object: 'private' })
  const data = source.snapshot(undefined, 1)
  assert.equal(data.chunks.length, 259)
  assert.throws(() => target.beginImport(data.manifest, data.digest), /incompatible/)
  target.recordControl(0, 'deleted', { object: 'private' })
  target.beginImport(data.manifest, data.digest)
  for (const [index, rows] of data.chunks.entries()) target.stageChunk(data.digest, index, rows)
  target.publish(data.digest)
  assert.equal(target.list('queue').length, 259)
  assert.deepEqual(target.control('deleted'), { object: 'private' })
  source.close()
  target.close()
  from.close()
  to.close()
})

test('T53 lost or inconsistent active pointers do not silently create a new writable generation', () => {
  const db = new SqliteStore()
  const domain = new DomainStore(db, 'space', 'domain', 1)
  domain.set('work', 'done', true)
  const [key] = db.entries('kernel.domain.active')[0]
  db.set('kernel.domain.active', key, { head: domain.head(), seal: 'corrupt' })
  assert.throws(() => domain.set('work', 'done', false), /Corrupt domain pointer/)
  db.delete('kernel.domain.active', key)
  assert.throws(() => new DomainStore(db, 'space', 'domain', 1), /Missing active pointer/)
  db.close()
})

test('KX07 incomplete or tampered archive stays invisible, completed staging survives removal and restart', t => {
  const root = temp(t)
  const file = join(root, 'receiver.sqlite')
  const sender = new SqliteStore()
  const source = new DomainStore(sender, 'user', 'project', 1)
  source.set('doc', 'a', 'private-draft-text')
  source.set('doc', 'b', 'evidence')
  const key = randomBytes(32)
  const ref = writeArchive(source, root, key, undefined, 1)
  source.close()
  sender.close()
  assert.ok(!readFileSync(join(root, ref.id, '0')).includes('private-draft-text'))
  const chunk = join(root, ref.id, '1')
  const intact = readFileSync(chunk)
  const broken = Buffer.from(intact)
  broken[broken.length - 1] ^= 1
  writeFileSync(chunk, broken)
  let db = new SqliteStore(file)
  let target = new DomainStore(db, 'user', 'project', 2)
  assert.throws(() => stageArchive(target, root, ref, randomBytes(32)), /authentication/)
  assert.throws(() => stageArchive(target, root, ref, key), /authentication/)
  assert.deepEqual(target.list('doc'), [])
  target.close()
  db.close()
  db = new SqliteStore(file)
  target = new DomainStore(db, 'user', 'project', 2)
  assert.throws(() => target.publish(ref.digest), /Incomplete/)
  writeFileSync(chunk, intact)
  stageArchive(target, root, ref, key)
  target.close()
  db.close()
  rmSync(chunk)
  for (let attempt = 0; attempt < 2; attempt++) {
    db = new SqliteStore(file)
    target = new DomainStore(db, 'user', 'project', 2)
    target.publish(ref.digest, r => r.list('doc').length === 2)
    assert.deepEqual(target.list('doc'), ['private-draft-text', 'evidence'])
    assert.equal(target.head().fence, 2)
    target.close()
    db.close()
  }
})

test('nested store adapters report the actual physical commit boundary', () => {
  const db = new SqliteStore()
  const domain = new DomainStore(db, 'test', 'worker', 1)
  assert.equal(db.inTransaction, false)
  db.transaction(() => {
    assert.equal(domain.inTransaction, true)
    domain.transaction(() => assert.equal(db.inTransaction, true))
    assert.equal(domain.inTransaction, true)
  })
  assert.equal(domain.inTransaction, false)
  domain.close()
  db.close()
})

function put(id: string, value: string): StoreChange {
  return { bucket: 'work', id, value, kind: 'set', expected: 'missing' }
}

test('write queue reserves control capacity, prioritizes it and finishes accepted work on close', async () => {
  const db = new SqliteStore()
  const writer = new WriteQueue(db, { capacity: 3, reserveControl: 1 })
  const background = writer.submit('background', 'bg', [put('background', 'one')])
  const work = writer.submit('business', 'work', [put('business', 'two')])
  await assert.rejects(writer.submit('business', 'overflow', [put('lost', 'x')]), /full/)
  const cancel = writer.submit('control', 'cancel', [put('control', 'three')])
  assert.equal(writer.receipt('cancel'), undefined)
  const closed = writer.close()
  await assert.rejects(writer.submit('control', 'too-late', [put('late', 'x')]), /closed/)
  await Promise.all([closed, background, work, cancel])
  assert.deepEqual(db.list('work'), ['three', 'two', 'one'])
  assert.equal(writer.metrics().highWater, 3)
  assert.equal(writer.metrics().pending, 0)
  db.close()
})

test('conflicting group rolls back completely, then commits the unaffected requests once', async () => {
  const db = new SqliteStore()
  const writer = new WriteQueue(db, { maxHoldMs: 1000 })
  db.set('work', 'taken', 'first')
  const item = [put('a', 'A')]
  const first = writer.submit('business', 'first', item)
  item.push(put('tampered', 'X'))
  const conflicting = writer.submit('business', 'second', [put('b', 'B'), put('taken', 'new')])
  const last = writer.submit('business', 'last', [put('c', 'C')])
  await assert.rejects(conflicting, /precondition/)
  assert.equal(writer.receipt('first'), undefined)
  assert.equal(db.get('work', 'a'), undefined)
  const [receipt] = await Promise.all([first, last])
  assert.equal(writer.metrics().transactions, 2)
  assert.equal(writer.metrics().conflicts, 1)
  assert.deepEqual(db.list('work'), ['first', 'A', 'C'])
  const replay = await writer.submit('business', 'first', [put('a', 'A')])
  assert.deepEqual(replay, receipt)
  await assert.rejects(writer.submit('business', 'first', [put('a', 'new')]), /content changed/)
  assert.deepEqual(db.list('work'), ['first', 'A', 'C'])
  await writer.close()
  db.close()
})
