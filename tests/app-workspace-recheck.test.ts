import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Workspace, WorkspaceError } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const owner = 'owner'
const options = { ownerId: owner, projectId: 'workspace-recheck' }
const name = '报告.md'
const request = { requestId: 'publish-once', backup: true }
const hasCode = (...codes: string[]) => (e: unknown) => e instanceof WorkspaceError && codes.includes(e.code)
type Point = 'edit' | 'occupy' | 'revoke' | 'exit-after-move' | 'exit-in-receipt'

// Only the child intercepts rename. The real filesystem operation still runs, and abrupt
// exits bypass both the commit error handler and normal SQLite connection cleanup.
if (process.argv[2] === '--workspace-recheck-child') {
  const [, , , database, target, id, grant, point] = process.argv
  class InterruptibleStore extends SqliteStore {
    override set<T>(bucket: string, key: string, value: T) {
      super.set(bucket, key, value)
      if (point === 'exit-in-receipt' && bucket.endsWith('.delivery') && this.inTransaction) process.exit(73)
    }
  }
  const store = new InterruptibleStore(database)
  const ws = new Workspace(store, options)
  const other = new SqliteStore(database)
  const reviewer = new Workspace(other, options)
  const rename = fs.renameSync
  let injected = false
  fs.renameSync = (from, to) => {
    if (from !== target || injected) return rename(from, to)
    if (point === 'edit') writeFileSync(target, '人工修改')
    rename(from, to)
    if (point === 'exit-after-move') process.exit(72)
    if (point === 'occupy') writeFileSync(target, '人工新建', { flag: 'wx' })
    if (point === 'revoke') assert.equal(reviewer.revoke(grant, owner), true)
    injected = true
  }
  syncBuiltinESMExports()
  assert.throws(() => ws.commit(id, owner, request), hasCode('pending', 'baseline', 'approval', 'access'))
  assert.ok(injected, '未执行预定的并发操作')
  other.close()
  store.close()
  process.exit(0)
}

function exercise(t: TestContext, point: Point) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'maxfo-recheck-'))
  const base = realpathSync.native(directory.path)
  const database = join(base, 'workspace.sqlite')
  const root = join(base, 'official')
  const target = join(root, name)
  let store = new SqliteStore(database)
  t.after(() => {
    store.close()
    directory.remove()
  })
  mkdirSync(root)
  writeFileSync(target, '原件')
  const initial = new Workspace(store, options)
  initial.bind(root, owner)
  const { id } = initial.propose({ authorId: owner, taskId: 'report', path: name, content: '候选' })
  initial.accept(id, owner, '已核实')
  const grant = initial.preauthorize({ directory: '.', operation: 'replace', type: 'md' }, owner)
  store.close()

  const result = spawnSync(process.execPath, [
    import.meta.filename, '--workspace-recheck-child', database, target, id, grant.id, point,
  ], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  assert.equal(result.status, point === 'exit-after-move' ? 72 : point === 'exit-in-receipt' ? 73 : 0, result.stderr)
  store = new SqliteStore(database)
  const ws = new Workspace(store, options)
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(ws.candidate(id).deliveryId, undefined)
  assert.equal(ws.preview(id).toString(), '候选')
  return { ws, root, target, id, grant }
}

test('末次基线核对后人工改写，原路径可找回修改，旧验收不能覆盖它', t => {
  const { ws, target, id } = exercise(t, 'edit')
  if (ws.pending().length) ws.restoreOriginal(id, ws.pending()[0].id, owner)
  assert.equal(readFileSync(target, 'utf8'), '人工修改')
  assert.deepEqual(ws.pending(), [])
  assert.throws(() => ws.commit(id, owner, request), hasCode('baseline', 'acceptance', 'dispute'))
  assert.equal(readFileSync(target, 'utf8'), '人工修改')
  assert.deepEqual(ws.deliveries(), [])
})

test('原件移走后另一写者占用同名路径，重试与恢复均保留人工文件和原件', t => {
  const { ws, root, target, id } = exercise(t, 'occupy')
  const [intent] = ws.pending()
  assert.throws(() => ws.commit(id, owner, request), hasCode('pending'))
  assert.throws(() => ws.restoreOriginal(id, intent.id, owner), hasCode('conflict'))
  assert.equal(readFileSync(target, 'utf8'), '人工新建')
  assert.equal(readFileSync(join(root, intent.before), 'utf8'), '原件')
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
})

test('原件移走后另一连接撤销预授权，尚未安装的候选停止交付', t => {
  const { ws, target, id } = exercise(t, 'revoke')
  if (ws.pending().length) ws.restoreOriginal(id, ws.pending()[0].id, owner)
  assert.equal(readFileSync(target, 'utf8'), '原件')
  assert.deepEqual(ws.pending(), [])
  assert.throws(() => ws.commit(id, owner, request), hasCode('approval', 'acceptance', 'dispute'))
  assert.deepEqual(ws.deliveries(), [])
})

test('移走原件即退出，重启撤权后重试不安装，群主可显式恢复原件', t => {
  const { ws, root, target, id, grant } = exercise(t, 'exit-after-move')
  const [intent] = ws.pending()
  assert.equal(intent.phase, 'installing')
  assert.equal(ws.revoke(grant.id, owner), true)
  assert.throws(() => ws.commit(id, owner, request), hasCode('pending'))
  assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
  assert.equal(existsSync(target), false)
  assert.equal(readFileSync(join(root, intent.before), 'utf8'), '原件')
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
  ws.restoreOriginal(id, intent.id, owner)
  assert.equal(readFileSync(target, 'utf8'), '原件')
  assert.deepEqual(ws.pending(), [])
  assert.throws(() => ws.commit(id, owner, request), hasCode('acceptance'))
})

test('原件保护位置出现同文不同对象，不能充当被移走的原件', t => {
  const { ws, root, target, id } = exercise(t, 'exit-after-move')
  const [intent] = ws.pending()
  const prior = join(root, intent.before)
  fs.renameSync(prior, join(root, '留存.md'))
  writeFileSync(prior, '原件', { flag: 'wx' })
  assert.throws(() => ws.restoreOriginal(id, intent.id, owner), hasCode('baseline'))
  assert.equal(existsSync(target), false)
  assert.equal(readFileSync(prior, 'utf8'), '原件')
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
})

test('落盘后在回执事务内退出，重启撤权仅补登记一次，保留原操作号和备份请求', t => {
  const { ws, target, id, grant } = exercise(t, 'exit-in-receipt')
  const [intent] = ws.pending()
  assert.equal(readFileSync(target, 'utf8'), '候选')
  assert.equal(ws.revoke(grant.id, owner), true)
  const delivery = ws.reconcile(id, owner)
  assert.equal(delivery.id, intent.id)
  assert.equal(delivery.receipt.object, intent.object)
  assert.equal(delivery.grantId, grant.id)
  assert.equal(delivery.backup, 'queued')
  const stored = ws.delivery(delivery.id)
  assert.deepEqual(ws.commit(id, owner, request), stored)
  assert.deepEqual(ws.reconcile(id, owner), stored)
  assert.deepEqual(ws.deliveries(), [stored])
  assert.deepEqual(ws.pending(), [])
})

test('回执事务退出后同文换件，恢复拒绝冒认并保留原件与人工文件', t => {
  const { ws, root, target, id } = exercise(t, 'exit-in-receipt')
  const [intent] = ws.pending()
  fs.renameSync(target, join(root, '留存.md'))
  writeFileSync(target, '候选', { flag: 'wx' })
  assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
  assert.throws(() => ws.commit(id, owner, request), hasCode('pending'))
  assert.equal(readFileSync(target, 'utf8'), '候选')
  assert.equal(readFileSync(join(root, intent.before), 'utf8'), '原件')
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
})
