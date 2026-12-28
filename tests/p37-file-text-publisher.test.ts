import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Workspace, WorkspaceError } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('P37 · 原件已保护但原发布进程仍存活，普通核对、预览和显式恢复均不得写回', t => {
  const tmp = mkdtempDisposableSync(join(import.meta.dirname, 'tmp-p37-publisher-'))
  const root = realpathSync.native(tmp.path)
  const db = new SqliteStore()
  t.after(() => { db.close(); tmp.remove() })
  const owner = 'owner', path = '原稿.md', requestId = randomUUID()
  const target = join(root, path)
  writeFileSync(target, '原稿')
  // A synchronous refusal at the last, post-rename permission check leaves
  // both witnesses in place. This process has not exited.
  const ws = new Workspace(db, { projectId: 'project', ownerId: owner,
    authorize: r => r.action !== 'commit' || existsSync(target) })
  ws.bind(root, owner)
  const { id } = ws.propose({ taskId: 'edit', authorId: owner, path, content: '修订稿' })
  ws.accept(id, owner, '内容已核对')
  ws.approve(id, owner)
  const pending = (e: unknown) => e instanceof WorkspaceError && e.code === 'pending'
  assert.throws(() => ws.commit(id, owner, { requestId, trackReplacement: true }), pending)
  const [intent] = ws.pending()
  assert.equal(intent.publisherPid, process.pid)
  assert.equal(intent.phase, 'installing')
  assert.throws(() => ws.reconcile(id, owner), pending)
  assert.throws(() => ws.previewOriginal(id, intent.id, owner, requestId), pending)
  assert.throws(() => ws.restoreOriginal(id, intent.id, owner, requestId), pending)
  assert.throws(() => ws.restoreOriginal(id, intent.id, owner), pending)
  assert.equal(existsSync(target), false)
  assert.equal(readFileSync(join(root, intent.before), 'utf8'), '原稿')
  assert.equal(readFileSync(join(root, '.maxfo-' + intent.id + '.tmp'), 'utf8'), '修订稿')
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(ws.originalRestoration(requestId, owner), undefined)
})
