import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Workspace, digest } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { workbook } from './fixtures/p09-workbook.ts'

test('P09 / Q-17 同一工作簿分改不同表，保留两份完整候选和原件，重开后仍可逐版核对', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-p09-'))
  const home = realpathSync.native(temp.path)
  const db = join(home, 'workspace.sqlite')
  let store = new SqliteStore(db)
  t.after(() => {
    store.close()
    temp.remove()
  })
  const root = join(home, 'official')
  const scratch = join(home, 'scratch')
  const path = '分区销量.xlsx'
  const file = join(root, path)
  const original = workbook(100, 200)
  const baseline = digest(original)
  const variants = [
    { taskId: 'east', content: workbook(110, 200) },
    { taskId: 'west', content: workbook(100, 220) },
  ]
  assert.equal(new Set([baseline, ...variants.map(v => digest(v.content))]).size, 3)
  mkdirSync(root)
  mkdirSync(scratch)
  writeFileSync(file, original)
  const before = statSync(file, { bigint: true })
  const owner = 'owner'
  const options = { ownerId: owner, projectId: 'sales' }
  const ws = new Workspace(store, options)
  ws.bind(root, owner)
  ws.preauthorize({ directory: '.', operation: 'replace', type: 'xlsx' }, owner)

  // Both tasks start with the same file. Only their tool output and exit evidence are simulated.
  const views = variants.map(({ taskId }) => ws.prepareInputs({
    taskId, actorId: owner, scratch, inputs: [{ path, version: baseline }],
  }))
  const ids = views.map((view, i) => {
    assert.deepEqual(readFileSync(join(view.inputDirectory, path)), original)
    const { content } = variants[i]
    writeFileSync(join(view.outputDirectory, path), content)
    const imported = view.finish({ reaped: true, exitCode: 0,
      outputs: [{ path, expectedVersion: baseline, version: digest(content) }] })
    assert.equal(imported.length, 1)
    return imported[0].id
  })
  assert.deepEqual(readdirSync(scratch), [])
  assert.notEqual(ids[0], ids[1])

  function check(current: Workspace) {
    assert.deepEqual(current.candidates().map(c => c.id).sort(), ids.toSorted())
    for (const [i, { taskId, content }] of variants.entries()) {
      const c = current.candidate(ids[i])
      assert.equal(c.taskId, taskId)
      assert.equal(c.path, path)
      assert.equal(c.type, 'xlsx')
      assert.equal(c.operation, 'replace')
      assert.equal(c.baseline?.version, baseline)
      assert.equal(c.version, digest(content))
      assert.equal(c.supersededBy, undefined)
      assert.equal(c.deliveryId, undefined)
      assert.deepEqual(current.preview(c.id), content)
      assert.deepEqual(current.read(path, taskId), content)
    }
    assert.deepEqual(current.pending(), [])
    assert.deepEqual(current.deliveries(), [])
    assert.deepEqual(current.read(path, 'other'), original)
    assert.deepEqual(current.read(path), original)
    assert.deepEqual(readdirSync(root), [path])
    assert.deepEqual(readFileSync(file), original)
    const after = statSync(file, { bigint: true })
    assert.equal(after.ino, before.ino)
    assert.equal(after.mtimeNs, before.mtimeNs)
  }

  check(ws)
  assert.throws(() => ws.merge(ids, owner), { code: 'merge' })
  assert.throws(() => ws.commitBatch('same-path', ids, owner), { code: 'batch' })
  for (const id of ids) assert.throws(() => ws.commit(id, owner), { code: 'acceptance' })
  check(ws)
  store.close()
  store = new SqliteStore(db)
  const reopened = new Workspace(store, options)
  check(reopened)
  assert.throws(() => reopened.merge(ids.toReversed(), owner), { code: 'merge' })
  check(reopened)

  // Optional independent reader. The normal Node suite needs no Python or Office installation.
  if (process.argv[2] === '--openpyxl') {
    const books = [reopened.read(path), ...ids.map(id => reopened.preview(id))]
    const input = JSON.stringify(books.map(b => b.toString('base64')))
    const result = execFileSync('python', ['-I', '-c', `
import base64, io, json, openpyxl, sys, zipfile
rows = []
for data in json.load(sys.stdin):
    file = io.BytesIO(base64.b64decode(data))
    with zipfile.ZipFile(file) as package:
        assert package.testzip() is None
    book = openpyxl.load_workbook(file, read_only=True)
    rows.append({sheet.title: sheet['A1'].value for sheet in book})
    book.close()
print(json.dumps(rows))
`], { windowsHide: true, encoding: 'utf8', timeout: 15_000, input })
    assert.deepEqual(JSON.parse(result), [
      { 东区: 100, 西区: 200 }, { 东区: 110, 西区: 200 }, { 东区: 100, 西区: 220 },
    ])
    t.diagnostic('openpyxl 已读回原件和两份候选的 6 个数值')
  }
})
