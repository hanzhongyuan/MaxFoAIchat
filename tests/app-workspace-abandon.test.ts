import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync,
  renameSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Workspace, WorkspaceError } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const owner = 'owner'
const options = { ownerId: owner, projectId: 'workspace-abandon' }
const evidence = '已核实原目录和暂存副本，保留历史结果未知'
const content = '人工验收的版本'
const requestId = 'first-release'
const hasCode = (...codes: string[]) => (e: unknown) => e instanceof WorkspaceError && codes.includes(e.code)
const stops = { before: 71, after: 72, rollback: 73, live: 74, fallback: 75 }
type Stop = keyof typeof stops

function interrupt(point: Stop, database: string, id: string, request = requestId) {
  const child = spawnSync(process.execPath, [
    import.meta.filename, '--workspace-abandon-child', point, database, id, request,
  ], { windowsHide: true, encoding: 'utf8', timeout: 15000 })
  assert.ifError(child.error)
  assert.equal(child.status, stops[point], child.stderr)
}

// Stop only the child. The actual SQLite file, staging object and (where applicable)
// installed hard link survive the exit, with no opportunity to run the publisher's catch.
if (process.argv[2] === '--workspace-abandon-child') {
  const [, , , point, database, id, request] = process.argv
  class InterruptibleStore extends SqliteStore {
    override set<T>(bucket: string, key: string, value: T) {
      super.set(bucket, key, value)
      if (point === 'rollback' && bucket.endsWith('.abandoned-create') && this.inTransaction) {
        process.exit(stops.rollback)
      }
    }
  }
  const store = new InterruptibleStore(database)
  const ws = new Workspace(store, options)
  if (point === 'rollback') ws.abandonCreate(id, ws.pending()[0].id, owner, evidence)
  if (point === 'live') {
    const [intent] = ws.pending()
    assert.equal(intent.phase, 'installing')
    assert.throws(() => ws.abandonCreate(id, intent.id, owner, evidence), hasCode('pending'))
    assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
    assert.deepEqual(ws.pending(), [intent])
    process.exit(stops.live)
  }
  const link = fs.linkSync
  fs.linkSync = (from, to) => {
    if (point === 'before') process.exit(stops.before)
    if (point === 'fallback') throw Object.assign(new Error('no hard links'), { code: 'EPERM' })
    interrupt('live', database, id)
    link(from, to)
    process.exit(stops.after)
  }
  if (point === 'fallback') fs.unlinkSync = () => process.exit(stops.fallback)
  syncBuiltinESMExports()
  ws.commit(id, owner, { requestId: request, backup: true })
  assert.fail('未执行指定的中断')
}

function fixture(t: TestContext, point: Stop = 'before', replace = false) {
  const folder = mkdtempDisposableSync(join(tmpdir(), 'maxfo-abandon-'))
  const base = realpathSync.native(folder.path)
  const database = join(base, 'workspace.sqlite')
  const root = join(base, 'official')
  const parent = join(root, '子目录')
  const path = '子目录/报告.md'
  const target = join(root, path)
  mkdirSync(parent, { recursive: true })
  if (replace) writeFileSync(target, '原件')
  let store = new SqliteStore(database)
  t.after(() => { store.close(); folder.remove() })
  const ws = new Workspace(store, options)
  ws.bind(root, owner)
  const { id } = ws.propose({ taskId: 'report', authorId: owner, path, content })
  ws.accept(id, owner, '第一次验收')
  ws.approve(id, owner)
  store.close()
  interrupt(point, database, id)
  store = new SqliteStore(database)
  const restart = new Workspace(store, options)
  const [intent] = restart.pending()
  assert.equal(intent.candidateId, id)
  assert.equal(intent.phase, 'installing')
  assert.deepEqual(restart.deliveries(), [])
  const temp = join(parent, '.maxfo-' + intent.id + '.tmp')
  assert.equal(readFileSync(temp, 'utf8'), content)
  const close = () => restart.abandonCreate(id, intent.id, owner, evidence)
  return { ws: restart, store, database, root, parent, target, id, intent, temp, close }
}

test('新建在安装前中断，重试和核对均不发布，群主记录未知结果后须重新验收和批准', t => {
  const { ws, database, target, id, intent, temp, close } = fixture(t)
  assert.throws(() => ws.commit(id, owner, { requestId }), hasCode('pending'))
  assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(existsSync(target), false)
  interrupt('rollback', database, id)
  assert.equal(ws.abandonedCreate(intent.id), undefined)
  assert.equal(ws.abandonedRequest(requestId), undefined)
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(readFileSync(temp, 'utf8'), content)
  assert.ok(ws.candidate(id).approval)

  const recorded = close()
  assert.equal(recorded.operationId, intent.id)
  assert.equal(recorded.candidateId, id)
  assert.equal(recorded.object, intent.object)
  assert.equal(recorded.version, ws.candidate(id).version)
  assert.equal(recorded.actorId, owner)
  assert.equal(recorded.requestId, requestId)
  assert.equal(recorded.evidence, evidence)
  assert.equal(recorded.observedTarget, 'absent')
  assert.equal(recorded.outcome, 'unknown')
  assert.equal(recorded.backup, true)
  assert.deepEqual(ws.pending(), [])
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(existsSync(temp), false)
  assert.equal(existsSync(target), false)
  assert.equal(ws.candidate(id).acceptance, undefined)
  assert.equal(ws.candidate(id).approval, undefined)
  assert.equal(ws.preview(id).toString(), content)
  const other = new SqliteStore(database)
  try {
    const next = new Workspace(other, options)
    assert.deepEqual(next.abandonedCreate(intent.id), recorded)
    assert.deepEqual(next.abandonedRequest(requestId), recorded)
    assert.equal(next.abandonedRequest('unrelated'), undefined)
    assert.deepEqual(next.abandonCreate(id, intent.id, owner, evidence), recorded)
    assert.throws(() => next.abandonCreate(id, intent.id, owner, '不同核对记录'), hasCode('request'))
    assert.throws(() => next.commit(id, owner), hasCode('acceptance'))
    next.accept(id, owner, '第二次验收')
    assert.throws(() => next.commit(id, owner), hasCode('approval'))
    next.approve(id, owner)
    assert.throws(() => next.commit(id, owner, { requestId }), hasCode('abandoned'))
    assert.equal(existsSync(target), false)
    const delivery = next.commit(id, owner, { requestId: 'second-release' })
    assert.notEqual(delivery.id, intent.id)
    assert.equal(delivery.evidence, '第二次验收')
    assert.equal(delivery.backup, 'local')
    assert.deepEqual(close(), recorded)
    assert.equal(ws.candidate(id).deliveryId, delivery.id)
    assert.equal(readFileSync(target, 'utf8'), content)
  } finally { other.close() }
})

test('群主身份、实时授权、核对依据、操作号和事务边界均为必要条件', t => {
  const { ws, store, target, id, intent, temp, close } = fixture(t)
  const permissive = new Workspace(store, { ...options, authorize: () => true })
  assert.throws(() => permissive.abandonCreate(id, intent.id, 'helper', evidence), hasCode('access'))
  const revoked = new Workspace(store, { ...options, authorize: req => {
    assert.equal(req.action, 'abandon')
    assert.equal(req.operation, 'create')
    assert.equal(req.operationId, intent.id)
    assert.equal(req.candidateId, id)
    assert.equal(req.version, ws.candidate(id).version)
    return false
  } })
  assert.throws(() => revoked.abandonCreate(id, intent.id, owner, evidence), hasCode('access'))
  assert.throws(() => ws.abandonCreate(id, intent.id, owner, '  '), hasCode('invalid'))
  assert.throws(() => ws.abandonCreate(id, requestId, owner, evidence), hasCode('pending'))
  assert.throws(() => store.transaction(close), hasCode('transaction'))
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(existsSync(target), false)
  assert.equal(readFileSync(temp, 'utf8'), content)
  close()
  assert.throws(() => revoked.abandonCreate(id, intent.id, owner, evidence), hasCode('access'))
  assert.throws(() => permissive.abandonedCreate(intent.id, 'helper'), hasCode('access'))
})

test('目录被换、同名文件占位、暂存件缺失、同文换件、硬链接及原对象改写均保留现场', t => {
  const { ws, root, parent, target, intent, temp, close } = fixture(t)
  const moved = join(root, '已移走')
  renameSync(parent, moved)
  mkdirSync(parent)
  assert.throws(close, hasCode('baseline'))
  renameSync(parent, join(root, '空目录'))
  renameSync(moved, parent)
  writeFileSync(target, content, { flag: 'wx' })
  assert.throws(close, hasCode('conflict'))
  assert.equal(readFileSync(target, 'utf8'), content)
  renameSync(target, join(parent, '人工文件.md'))
  const kept = join(parent, '保留副本')
  renameSync(temp, kept)
  assert.throws(close, hasCode('pending'))
  writeFileSync(temp, content, { flag: 'wx' })
  assert.throws(close, hasCode('pending'))
  assert.equal(readFileSync(temp, 'utf8'), content)
  renameSync(temp, join(parent, '同文副本'))
  renameSync(kept, temp)
  fs.linkSync(temp, kept)
  assert.throws(close, hasCode('link'))
  assert.equal(readFileSync(kept, 'utf8'), content)
  fs.unlinkSync(kept)
  writeFileSync(temp, '保留人工改动')
  assert.throws(close, hasCode('pending'))
  assert.equal(readFileSync(temp, 'utf8'), '保留人工改动')
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(ws.abandonedCreate(intent.id), undefined)
})

test('写入进程仍在运行时另一进程不得结束操作，已安装文件只能按原操作补回执', t => {
  const { ws, id, intent, target, temp, close } = fixture(t, 'after')
  assert.throws(close, hasCode('link', 'conflict'))
  assert.equal(readFileSync(temp, 'utf8'), content)
  assert.equal(readFileSync(target, 'utf8'), content)
  assert.equal(ws.reconcile(id, owner).id, intent.id)
  assert.equal(existsSync(temp), false)
  assert.throws(close, hasCode('pending'))
  assert.equal(ws.deliveries().length, 1)
})

test('曾经安装后目标又消失，仍需人工核对，记录中不得断言从未写入', t => {
  const { ws, id, intent, target, close } = fixture(t, 'after')
  assert.equal(readFileSync(target, 'utf8'), content)
  fs.unlinkSync(target)
  assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(close().outcome, 'unknown')
  assert.equal(existsSync(target), false)
  assert.deepEqual(ws.deliveries(), [])
})

test('硬链接安装后被人工改写，普通核对和显式结束都不移除暂存名或目标', t => {
  const { ws, id, intent, target, temp, close } = fixture(t, 'after')
  writeFileSync(target, '人工接手修改')
  assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
  assert.throws(close, hasCode('conflict'))
  assert.equal(readFileSync(target, 'utf8'), '人工接手修改')
  assert.equal(readFileSync(temp, 'utf8'), '人工接手修改')
  assert.deepEqual(ws.pending(), [intent])
})

test('不支持硬链接时独占写入有不同对象，不能用遗留暂存文件替代该对象', t => {
  const { ws, id, parent, intent, target, temp, close } = fixture(t, 'fallback')
  const kept = join(parent, '另存的正式文件.md')
  renameSync(target, kept)
  assert.throws(() => ws.reconcile(id, owner), hasCode('pending'))
  assert.throws(close, hasCode('pending'))
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(readFileSync(kept, 'utf8'), content)
  assert.equal(readFileSync(temp, 'utf8'), content)
})

test('替换中断时不能套用新建文件的人工结束流程', t => {
  const { ws, parent, id, intent, target, close } = fixture(t, 'before', true)
  assert.throws(close, hasCode('pending'))
  assert.equal(readFileSync(join(parent, intent.before), 'utf8'), '原件')
  ws.restoreOriginal(id, intent.id, owner)
  assert.equal(readFileSync(target, 'utf8'), '原件')
})

class ContendingStore extends SqliteStore {
  before?: () => void
  after?: () => void
  override transaction<T>(fn: () => T): T {
    const { before, after } = this
    this.before = this.after = undefined
    before?.()
    const result = super.transaction(fn)
    after?.()
    return result
  }
}

test('两连接交错，旧核对请求与旧回执重放都不能清除新一轮待核对记录', t => {
  const { ws, database, id, intent, target, close } = fixture(t)
  const other = new ContendingStore(database)
  try {
    const stale = new Workspace(other, options)
    other.before = () => {
      close()
      ws.accept(id, owner, '第二次验收')
      ws.approve(id, owner)
      interrupt('before', database, id, 'new-request')
    }
    assert.throws(() => stale.abandonCreate(id, intent.id, owner, evidence), hasCode('pending'))
    const [current] = ws.pending()
    assert.notEqual(current.id, intent.id)
    assert.equal(close().operationId, intent.id)
    assert.deepEqual(ws.pending(), [current])
    assert.equal(ws.candidate(id).acceptance?.evidence, '第二次验收')
    assert.equal(existsSync(target), false)
    assert.equal(ws.abandonCreate(id, current.id, owner, evidence).operationId, current.id)
  } finally { other.close() }
})

test('核对事务提交后暂存文件被同名替换，清理与重放均不得触碰它', t => {
  const { ws, database, id, intent, target, temp, close } = fixture(t)
  const other = new ContendingStore(database)
  try {
    other.after = () => {
      renameSync(temp, temp + '.saved')
      writeFileSync(temp, content, { flag: 'wx' })
    }
    const decision = new Workspace(other, options).abandonCreate(id, intent.id, owner, evidence)
    assert.deepEqual(close(), decision)
    assert.deepEqual(ws.pending(), [])
    assert.equal(readFileSync(temp, 'utf8'), content)
    assert.equal(readFileSync(temp + '.saved', 'utf8'), content)
    assert.equal(existsSync(target), false)
  } finally { other.close() }
})
