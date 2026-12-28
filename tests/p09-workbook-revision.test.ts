import assert from 'node:assert/strict'
import {
  mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Workspace, digest } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { workbook } from './fixtures/p09-workbook.ts'

test('P09 / P19 工作簿修订在审批前遇人工改动，重开后保留旧版和候选，重新验收批准后另存', t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-revision-'))
  const home = realpathSync.native(temp.path)
  const db = join(home, 'workspace.sqlite')
  let store = new SqliteStore(db)
  t.after(() => {
    store.close()
    temp.remove()
  })
  const root = join(home, 'official')
  mkdirSync(root)
  const owner = 'owner'
  const options = { ownerId: owner, projectId: 'sales' }
  const ws = new Workspace(store, options)
  ws.bind(root, owner)
  const path = '分区销量.xlsx'
  const file = join(root, path)
  const original = workbook(100, 200)
  const first = ws.propose({ taskId: 'sales', authorId: owner, path, content: original, expectedVersion: null })
  ws.accept(first.id, owner, '已核对两区销量')
  ws.approve(first.id, owner)
  const published = ws.commit(first.id, owner, { backup: true })
  assert.deepEqual(readFileSync(file), original)

  const draft = workbook(110, 200)
  const revision = { taskId: 'correct', authorId: owner, revisionOf: published.id, reason: '东区销量更正为 110' }
  const stale = ws.propose({ ...revision, path, content: draft, expectedVersion: published.version })
  ws.accept(stale.id, owner, '已核对东区更正')
  const manual = workbook(100, 220)
  writeFileSync(file, manual)
  const before = statSync(file, { bigint: true })
  assert.throws(() => ws.approve(stale.id, owner), { code: 'baseline' })
  assert.equal(ws.candidate(stale.id).approval, undefined)

  store.close()
  store = new SqliteStore(db)
  const reopened = new Workspace(store, options)
  const grant = reopened.preauthorize({ directory: '.', type: 'xlsx', operation: 'replace' }, owner)
  assert.throws(() => reopened.commit(stale.id, owner, { grantId: grant.id }), { code: 'baseline' })
  assert.throws(() => reopened.accept(stale.id, owner, '重新核对'), { code: 'baseline' })
  const current = reopened.snapshot(path)
  assert.deepEqual(current.content, manual)
  assert.throws(() => reopened.propose({ ...revision, path, content: draft, expectedVersion: current.version }),
    { code: 'baseline' })
  assert.deepEqual(reopened.deliveries().map(d => d.id), [published.id])
  assert.deepEqual(reopened.pending(), [])
  assert.deepEqual(readdirSync(root), [path])

  // The owner supplies a new complete workbook after reviewing both changes.
  const corrected = workbook(110, 220)
  const copy = '分区销量-修订.xlsx'
  const next = reopened.propose({ ...revision, path: copy, content: corrected, expectedVersion: null,
    sources: [{ path, version: current.version }] })
  assert.throws(() => reopened.commit(next.id, owner), { code: 'acceptance' })
  reopened.accept(next.id, owner, '已核对东区 110 和西区 220')
  assert.throws(() => reopened.commit(next.id, owner), { code: 'approval' })
  reopened.approve(next.id, owner)
  const result = reopened.commit(next.id, owner)
  assert.equal(result.revisionOf, published.id)
  assert.equal(result.version, digest(corrected))
  assert.equal(result.backup, 'local')
  assert.equal(reopened.delivery(published.id).backup, 'queued')
  assert.deepEqual(reopened.history(published.id), original)
  assert.deepEqual(reopened.preview(stale.id), draft)
  assert.deepEqual(reopened.history(result.id), corrected)
  assert.deepEqual(readFileSync(join(root, copy)), corrected)
  assert.deepEqual(readFileSync(file), manual)
  const after = statSync(file, { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
  assert.deepEqual(readdirSync(root).sort(), [path, copy].sort())
  assert.deepEqual(reopened.pending(), [])
})
