import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { handleFiles } from '../src/cloud/files/index.ts'
import { ObjectIndex, readObject } from '../src/cloud/maintenance/objects.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const failure = {name: 'Error', message: 'OBJECT_INTEGRITY'}
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const locator = (id: string, index: number, digest: string) => hash(JSON.stringify([id, index, digest]))
type Row = readonly [string, string, string]
const row = (bucket: string, id: string, value: unknown): Row =>
  [JSON.stringify('cloud.files.' + bucket), JSON.stringify(id), JSON.stringify(value)]

function collect(...rows: Row[]) {
  const index = new ObjectIndex()
  for (const entry of rows) index.add(entry)
  return [...index.blocks()]
}

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-object-test-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return dir
}

test('maintenance reads real SQL rows, orders disk chunks by index and checks inline empty files', async t => {
  const dir = temp(t)
  const path = join(dir, 'server.db')
  const objectRoot = join(dir, 'objects')
  const store = new SqliteStore(path)
  const owner = {accountId: 'a', username: 'alice', trusted: true, deviceId: 'desktop'}
  const data = [Buffer.alloc(1052, 1), Buffer.alloc(29, 2)]
  const id = randomUUID()
  try {
    const send = (action: string, input: Record<string, unknown>, disk: boolean) =>
      handleFiles(store, 'files.' + action, input, owner, disk ? {objectRoot} : {}, () => 0)
    send('begin', {id, kind: 'backup', size: 1025, chunkSize: 1024, hashes: data.map(hash)}, true)
    for (const index of [1, 0]) send('put', {id, index, data: data[index].toString('base64')}, true)
    send('complete', {id}, true)
    send('revoke', {id}, true)
    const empty = randomUUID(), block = Buffer.alloc(28, 3)
    send('begin', {id: empty, kind: 'backup', size: 0, chunkSize: 1024, hashes: [hash(block)]}, false)
    send('put', {id: empty, index: 0, data: block.toString('base64')}, false)
    send('complete', {id: empty}, false)
    store.set('cloud.chat.messages', id, {storage: 'disk', hashes: []})
  } finally { store.close() }
  const db = new DatabaseSync(path, {readOnly: true})
  const index = new ObjectIndex()
  try {
    for (const record of db.prepare('SELECT bucket,id,value FROM kv ORDER BY rowid DESC').iterate()) {
      index.add([String(record.bucket), String(record.id), String(record.value)])
    }
  } finally { db.close() }
  const blocks = [...index.blocks()]
  assert.equal(blocks.length, 2)
  assert.deepEqual([...index.blocks()], blocks)
  for (const [i, block] of blocks.entries()) {
    assert.match(block.name, /^[a-f0-9]{64}\.chunk$/)
    assert.equal(block.bytes, data[i].length)
    assert.equal(block.sha256, hash(data[i]))
    assert.deepEqual(await readObject(objectRoot, block), data[i])
  }
})

test('partial attachments include legacy receipts and mapped chunks, skip pending blocks and preserve object order', async t => {
  const root = temp(t)
  const first = 'bbbbbbbb-0000-4000-8000-000000000000'
  const next = 'aaaaaaaa-0000-4000-8000-000000000000'
  const data = [Buffer.alloc(1052), Buffer.alloc(1052, 1), Buffer.alloc(30)]
  const hashes = data.map(hash)
  const old = locator(first, 1, hashes[1]), mapped = hash('random-location')
  const empty = Buffer.alloc(28), last = locator(next, 0, hash(empty))
  const partial = {id: first, kind: 'attachment', size: 2050, chunkSize: 1024, storage: 'disk', hashes, revokedAt: 0}
  const blocks = collect(
    row('objects', first, partial),
    row('objects', next, {...partial, id: next, size: 0, hashes: [hash(empty)], completedAt: 0}),
    row('received', next + ':0', true), row('received', first + ':1', true),
    row('locations', locator(first, 2, hashes[2]), mapped),
  )
  assert.deepEqual(blocks, [
    {name: old + '.chunk', bytes: 1052, sha256: hashes[1]},
    {name: mapped + '.chunk', bytes: 30, sha256: hashes[2]},
    {name: last + '.chunk', bytes: 28, sha256: hash(empty)},
  ])
  await assert.rejects(readObject(root, blocks[0]), failure)
  writeFileSync(join(root, old + '.chunk'), data[1])
  assert.deepEqual(await readObject(root, blocks[0]), data[1])
})

test('missing or corrupt inline data, malformed manifests and unmatched index records fail closed', () => {
  const id = randomUUID(), data = Buffer.alloc(28)
  const key = locator(id, 0, hash(data))
  const file = {id, kind: 'backup', storage: 'db', chunkSize: 1024, size: 0, hashes: [hash(data)]}
  const object = row('objects', id, file)
  const done = row('objects', id, {...file, completedAt: 0})
  const receipt = row('received', id + ':0', true)
  const embedded = row('ciphertext', key, data.toString('base64'))
  const location = row('locations', key, hash('a'))
  assert.deepEqual(collect(object), [])
  assert.deepEqual(collect(object, embedded, receipt), [])
  for (const rows of [
    [object, receipt], [done, embedded], [done, receipt], [done], [receipt], [embedded], [location],
    [object, receipt, embedded, location], [object, object], [object, embedded, embedded],
    [object, row('received', id + ':1', true)], [object, row('received', id + ':0', false)],
    [object, row('locations', key, '../escape')], [object, row('ciphertext', key, data.toString('base64') + ' ')],
    [object, receipt, row('ciphertext', key, Buffer.alloc(28, 1).toString('base64'))],
    [object, receipt, row('ciphertext', key, Buffer.alloc(29).toString('base64'))],
    [row('objects', id, {...file, size: 1}), receipt, embedded],
    [row('objects', id, {...file, storage: 'disk', completedAt: 0}), location],
  ]) assert.throws(() => collect(...rows), failure)
  for (const change of [
    {id: randomUUID()}, {size: -1}, {size: 1025}, {chunkSize: 0}, {chunkSize: 524289}, {hashes: []},
    {hashes: ['bad']}, {kind: 'other'}, {storage: 'other'}, {completedAt: null}, {revokedAt: '1'},
  ]) assert.throws(() => collect(row('objects', id, {...file, ...change})), failure)
  assert.throws(() => collect([object[0], object[1], '{']), failure)
  const other = randomUUID()
  const disk = {...file, storage: 'disk'}
  assert.throws(() => collect(row('objects', id, disk), row('objects', other, {...disk, id: other}),
    location, row('locations', locator(other, 0, hash(data)), hash('a'))), failure)
})

test('object reads reject paths, hard links, missing files, directories and altered bytes', async t => {
  const dir = temp(t)
  const root = join(dir, 'objects')
  mkdirSync(root)
  const data = Buffer.alloc(28)
  const block = {name: hash('name') + '.chunk', bytes: data.length, sha256: hash(data)}
  const file = join(root, block.name)
  writeFileSync(join(dir, block.name), data)
  await assert.rejects(readObject(root, {...block, name: '../' + block.name}), failure)
  await assert.rejects(readObject(root, block), failure)
  writeFileSync(file, data)
  assert.deepEqual(await readObject(root, block), data)
  await assert.rejects(readObject(root, {...block, bytes: 29}), failure)
  const directory = hash('folder') + '.chunk'
  mkdirSync(join(root, directory))
  await assert.rejects(readObject(root, {...block, name: directory}), failure)
  writeFileSync(file, Buffer.alloc(28, 1))
  await assert.rejects(readObject(root, block), failure)
  writeFileSync(file, data)
  linkSync(file, join(dir, 'hardlink'))
  await assert.rejects(readObject(root, block), failure)
})

test('object reads refuse a redirected root or symbolic link', async t => {
  const dir = temp(t)
  const root = join(dir, 'objects'), alias = join(dir, 'alias')
  mkdirSync(root)
  const data = Buffer.alloc(28)
  const block = {name: hash('name') + '.chunk', bytes: data.length, sha256: hash(data)}
  const file = join(root, block.name)
  writeFileSync(file, data)
  try { symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    return t.skip('This environment cannot create directory links')
  }
  await assert.rejects(readObject(alias, block), failure)
  if (process.platform !== 'win32') {
    const link = hash('link') + '.chunk'
    symlinkSync(file, join(root, link))
    await assert.rejects(readObject(root, {...block, name: link}), failure)
  }
})
