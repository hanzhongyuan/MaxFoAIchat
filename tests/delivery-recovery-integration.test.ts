import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs, { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync,
  renameSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Workspace } from '../src/app/workspace/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import type { RecoveryInventory } from '../src/shared/recovery-inventory.ts'

const stops = { beforeInstall: 71, deliveryReceipt: 72, ownerReceipt: 73 }
type Stop = keyof typeof stops
const filename = '月报.md'
const credentials = () => ({ username: '交付恢复', password: randomUUID() })
const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })

function replaceDirectory(workspace: string) {
  // Use siblings of the physical directory. The Windows temp alias can use another drive letter.
  const sibling = () => join(dirname(workspace), randomUUID())
  const removed = sibling()
  renameSync(workspace, removed)
  mkdirSync(workspace)
  return () => {
    assert.deepEqual(readdirSync(workspace), [])
    renameSync(workspace, sibling())
    renameSync(removed, workspace)
  }
}

// Only the child can exit inside a real file installation or an uncommitted SQLite transaction.
// The next session uses the same account and service files, with no synthetic rows or receipts.
if (process.argv[2] === '--delivery-recovery-child') {
  const { home, login, at, input } = JSON.parse(readFileSync(0, 'utf8')) as {
    home: string, login: Input, at: Stop, input: Input
  }
  assert.equal(dirname(realpathSync(home)), realpathSync(tmpdir()))
  const service = createCloud(new SqliteStore(join(home, 'service.sqlite')))
  const session = new Session(installation(join(home, 'author'), 'embedded'), service)
  await session.call('login', login)
  const { data } = await call(session, 'open', { conversationId: input.conversationId })
  const target = join(realpathSync.native(data.settings!.workspace), filename)
  if (at === 'beforeInstall') {
    const link = fs.linkSync
    fs.linkSync = (from, to) => {
      if (to === target) process.exit(stops.beforeInstall)
      link(from, to)
    }
    syncBuiltinESMExports()
  } else {
    const write = SqliteStore.prototype.set
    SqliteStore.prototype.set = function (bucket, key, value) {
      write.call(this, bucket, key, value)
      if (!this.inTransaction) return
      if (at === 'deliveryReceipt' && bucket.startsWith('app.workspace.') && bucket.endsWith('.delivery')) {
        process.exit(stops.deliveryReceipt)
      }
      if (at === 'ownerReceipt' && bucket === 'app.automation.commands' &&
        key === JSON.stringify([input.conversationId, input.requestId])) process.exit(stops.ownerReceipt)
    }
  }
  await session.call(at === 'ownerReceipt' ? 'project.abandonCreate' : 'project.deliver', input)
  assert.fail('未到达指定的交付中断点')
}

async function fixture(t: TestContext, at: Exclude<Stop, 'ownerReceipt'>, text: string) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'p34-'))
  const home = dir.path
  const db = new SqliteStore(join(home, 'service.sqlite'))
  const service = createCloud(db)
  const login = credentials()
  const files: { action: string, id: unknown, index: unknown }[] = []
  let loseAck = false
  const network: Cloud = { ...service, async call(action, input, token) {
    if (action.startsWith('files.')) files.push({ action, id: input.id, index: input.index })
    const response = await service.call(action, input, token)
    if (loseAck && action === 'files.put') {
      loseAck = false
      throw new Error('CLOUD_UNAVAILABLE')
    }
    return response
  } }
  const start = (name = 'author') => new Session(installation(join(home, name), 'embedded'), network)
  let session = start()
  let peer: Session | undefined, account: SqliteStore | undefined
  t.after(async () => {
    await peer?.close()
    await session.close()
    account?.close()
    db.close()
    assert.equal(dirname(realpathSync(home)), realpathSync(tmpdir()))
    dir.remove()
  })
  const { data, result } = await session.call('register', login)
  const ownerId = data.session!.accountId
  const workspace = realpathSync.native(data.settings!.workspace)
  assert.equal(dirname(dirname(workspace)), realpathSync.native(join(home, 'author')))
  const target = join(workspace, filename)
  const assigneeId = (await call(session, 'agent.create', { name: '小程', role: '撰稿' })).data.agents[0].id
  const conversationId = (await call(session, 'create', {
    kind: 'project', title: '核对月报', agentIds: [assigneeId],
  })).data.activeId!
  const taskId = 'report'
  const task = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)!
    .tasks.find(row => row.id === taskId)!
  const steps = [{ id: taskId, title: '编写月报', assigneeId }]
  let state = (await call(session, 'project.plan', { conversationId, steps })).data
  const deadline = performance.now() + 20_000
  while (task(state).status !== 'submitted' && performance.now() < deadline) {
    await delay(40)
    state = (await session.call('state', {})).data
  }
  assert.equal(task(state).status, 'submitted')
  await call(session, 'project.revise', { conversationId, taskId, version: 'v1', text })
  const scope = { conversationId, taskId, version: 'v2' }
  await call(session, 'project.accept', scope)
  const publish = { ...scope, filename, requestId: randomUUID(), backup: true }
  function interrupt(point: Stop, input: Input) {
    const child = spawnSync(process.execPath, [import.meta.filename, '--delivery-recovery-child'], {
      input: JSON.stringify({ home, login, at: point, input }), windowsHide: true, encoding: 'utf8', timeout: 45_000,
    })
    assert.ifError(child.error)
    assert.equal(child.status, stops[point], child.stderr)
  }
  await session.close()
  interrupt(at, publish)
  account = SqliteStore.forAccount(join(home, 'author', 'accounts'), ownerId)
  const ws = new Workspace(account, { ownerId, projectId: conversationId })
  const [intent] = ws.pending()
  assert.equal(intent.requestId, publish.requestId)
  assert.equal(intent.phase, 'installing')
  assert.equal(intent.backup, true)
  assert.deepEqual(ws.deliveries(), [])
  const decide = { ...scope, operationId: intent.id, requestId: randomUUID(), confirmed: true,
    evidence: '检查原目录及暂存副本，人工文件已另存，原操作结果仍未知' }
  const restart = async (decision?: typeof decide) => {
    await session.close()
    if (decision) interrupt('ownerReceipt', decision)
    session = start()
    await session.call('login', login)
    return task((await call(session, 'open', { conversationId })).data)
  }
  const swap = () => replaceDirectory(workspace)
  const run = (action: string, input: Input = {}) => call(session, action, input)
  const check = { ...scope, requestId: randomUUID() }
  const otherDevice = async () => {
    peer = start('peer')
    await peer.call('login', login)
    await peer.call('unlock', { recoveryKey: (result as { recoveryKey: string }).recoveryKey })
    return peer
  }
  return { run, restart, swap, task, scope, publish, decide, check, target, workspace, otherDevice, ws, intent,
    files, loseFirstAck: () => { loseAck = true } }
}

test('P34 · 落盘后回执中断，换目录和同文换件都不能补回执，找回原件后续传已验收版本', async t => {
  // Span two transfer chunks, making a lost acknowledgement distinguishable from a full restart.
  const text = '正式月报\n' + '核'.repeat(70_000)
  const { run, restart, swap, task, scope, publish, decide, check, target, workspace, otherDevice,
    ws, intent, files, loseFirstAck } = await fixture(t, 'deliveryReceipt', text)
  assert.equal(readFileSync(target, 'utf8'), text)
  const reconnect = swap()
  const pending = await restart()
  assert.equal(pending.reason, '原交付待核对')
  assert.deepEqual(pending.pendingCreate, { operationId: intent.id, path: filename })
  await assert.rejects(run('project.reconcile', check), /工作区|原盘/)
  await assert.rejects(run('project.deliver', publish), /工作区|介质/)
  await assert.rejects(run('project.abandonCreate', decide), /工作区|原盘/)
  await assert.rejects(run('project.backup', scope), /仅能备份已交付/)
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
  reconnect()

  const original = join(workspace, '原操作文件.md')
  const manual = join(workspace, '人工另存.md')
  renameSync(target, original)
  writeFileSync(target, text, { flag: 'wx' })
  await assert.rejects(run('project.reconcile', check), /确认文件/)
  await assert.rejects(run('project.abandonCreate', decide), /占用/)
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(readFileSync(target, 'utf8'), text)
  renameSync(target, manual)
  renameSync(original, target)
  const { data, result } = await run('project.reconcile', check)
  assert.deepEqual(result, { taskId: scope.taskId, version: scope.version, path: filename,
    deliveryId: intent.id, backup: 'queued' })
  assert.equal(task(data).status, 'delivered')
  assert.deepEqual(task(data).history, [{ version: scope.version, path: filename }])
  assert.deepEqual((await run('project.deliver', publish)).result, result)
  assert.deepEqual(ws.pending(), [])
  assert.equal(ws.delivery(intent.id).receipt.object, intent.object)
  const local = (await run('restore.inventory')).result as RecoveryInventory
  assert.deepEqual(local.items.map(i => [i.kind, i.id, i.status, i.version, i.sha256]),
    [['delivery', intent.id, 'version-only', scope.version, digest(text)]])
  assert.equal(files.length, 0)

  const returnOriginal = swap()
  const blocked = await run('project.backup', scope)
  assert.equal(task(blocked.data).reason, '本地已交付，备份需重试')
  assert.equal(files.length, 0)
  returnOriginal()
  writeFileSync(target, '交付后人工改写')
  loseFirstAck()
  const retry = await run('project.backup', scope)
  assert.equal(task(retry.data).reason, '本地已交付，备份需重试')
  assert.equal(ws.delivery(intent.id).backup, 'retry')
  assert.deepEqual(files.map(f => f.action), ['files.begin', 'files.put'])
  assert.deepEqual((await run('backup.list')).result, [])
  const restoreForRetry = swap()
  assert.equal((await restart()).reason, '本地已交付，备份需重试')
  const held = await run('project.backup', scope)
  assert.equal(task(held.data).reason, '本地已交付，备份需重试')
  assert.deepEqual(files.map(f => f.action), ['files.begin', 'files.put'])
  restoreForRetry()
  writeFileSync(target, '重启后再次人工改写')
  const backup = { ...scope, requestId: randomUUID() }
  const verified = await run('project.backup', backup)
  assert.equal(task(verified.data).reason, '备份已核验')
  const { backupReceipt } = ws.delivery(intent.id)
  assert.ok(backupReceipt)
  assert.equal(ws.deliveries().length, 1)
  assert.deepEqual(files.filter(f => f.action === 'files.put').map(f => f.index), [0, 1])
  assert.equal(files.filter(f => f.action === 'files.complete').length, 1)
  assert.ok(files.every(f => f.id === backupReceipt))
  const count = files.length
  assert.deepEqual((await run('project.backup', backup)).result, verified.result)
  assert.equal(files.length, count)
  assert.equal(readFileSync(target, 'utf8'), '重启后再次人工改写')
  assert.equal(readFileSync(manual, 'utf8'), text)
  const inventory = (await run('restore.inventory')).result as RecoveryInventory
  assert.deepEqual(inventory.items.map(i => [i.kind, i.id, i.projectVersion, i.sha256]),
    [['backup', backupReceipt, scope.version, digest(text)]])
  const peer = await otherDevice()
  assert.deepEqual((await call(peer, 'backup.list')).result, [
    { id: backupReceipt, name: filename, version: digest(text), size: Buffer.byteLength(text) },
  ])
  const downloaded = await call(peer, 'backup.download', { id: backupReceipt })
  assert.deepEqual(downloaded.result, { name: filename, base64: Buffer.from(text).toString('base64') })
  assert.deepEqual(readdirSync(downloaded.data.settings!.workspace), [])
})

test('P34 · 安装前中断，人工占位拒绝放弃，另存后群主决定跨第二次中断保留，新交付单独选备份', async t => {
  const text = '已验收的月报'
  const { run, restart, swap, task, scope, publish, decide, check, target, workspace, ws, intent, files } =
    await fixture(t, 'beforeInstall', text)
  const stage = join(workspace, '.maxfo-' + intent.id + '.tmp')
  assert.equal(existsSync(target), false)
  assert.equal(readFileSync(stage, 'utf8'), text)
  const reconnect = swap()
  assert.equal((await restart()).pendingCreate?.operationId, intent.id)
  await assert.rejects(run('project.abandonCreate', decide), /工作区|原盘/)
  reconnect()
  writeFileSync(target, '群主手写稿', { flag: 'wx' })
  await assert.rejects(run('project.reconcile', check), /确认文件/)
  await assert.rejects(run('project.abandonCreate', decide), /占用/)
  assert.equal(readFileSync(stage, 'utf8'), text)
  assert.equal(readFileSync(target, 'utf8'), '群主手写稿')
  assert.deepEqual(ws.pending(), [intent])
  const manual = join(workspace, '手写稿.md')
  renameSync(target, manual)
  const pending = await restart(decide)
  assert.equal(pending.reason, '原交付待核对')
  assert.equal(pending.pendingCreate, undefined)
  const decision = ws.abandonedRequest(publish.requestId)
  assert.equal(decision?.operationId, intent.id)
  assert.equal(decision?.outcome, 'unknown')
  assert.equal(decision?.backup, true)
  assert.equal(decision?.evidence, decide.evidence)
  assert.deepEqual(ws.pending(), [])
  assert.equal(existsSync(stage), false)
  assert.equal(existsSync(target), false)
  const closed = await run('project.reconcile', check)
  assert.deepEqual(closed.result, { taskId: scope.taskId, version: scope.version, status: 'abandoned' })
  assert.equal(task(closed.data).status, 'accepted')
  assert.deepEqual(task(closed.data).history, [])
  assert.deepEqual(ws.deliveries(), [])
  await assert.rejects(run('project.deliver', publish), /已放弃/)
  const next = { ...scope, filename: '确认稿.md', backup: false }
  const completed = await run('project.deliver', next)
  assert.equal(task(completed.data).reason, '仅本地')
  assert.equal((await restart()).status, 'delivered')
  const replay = await run('project.reconcile', check)
  assert.deepEqual(replay.result, closed.result)
  assert.deepEqual(task(replay.data).history, [{ version: scope.version, path: next.filename }])
  assert.equal(replay.data.projects.find(p => p.conversationId === scope.conversationId)!
    .events.filter(e => e.text.includes('写入结果未知')).length, 1)
  await assert.rejects(run('project.deliver', publish), /已放弃/)
  const [delivery] = ws.deliveries()
  assert.equal(ws.deliveries().length, 1)
  assert.notEqual(delivery.candidateId, intent.candidateId)
  assert.equal(delivery.backup, 'local')
  assert.deepEqual(ws.abandonedRequest(publish.requestId), decision)
  assert.equal(readFileSync(join(workspace, next.filename), 'utf8'), text)
  assert.equal(readFileSync(manual, 'utf8'), '群主手写稿')
  assert.equal(existsSync(target), false)
  assert.equal(files.length, 0)
  assert.deepEqual((await run('backup.list')).result, [])
})

test('P34 · 预授权清单第二项回执失败，换目录后保留首项，人工改写须另存并重新验收', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'p34-batch-'))
  const database = join(dir.path, 'batch.sqlite')
  const root = join(realpathSync.native(dir.path), 'official')
  mkdirSync(root)
  const ownerId = randomUUID()
  const options = { ownerId, projectId: randomUUID() }
  const first = '摘要.md'
  const second = '明细.md'
  const target = join(root, second)
  writeFileSync(target, '旧明细')
  class FailSecondReceipt extends SqliteStore {
    override set<T>(bucket: string, key: string, value: T) {
      super.set(bucket, key, value)
      if (bucket.endsWith('.delivery') && this.inTransaction && (value as { path?: string }).path === second) {
        throw new Error('第二项回执事务中断')
      }
    }
  }
  let store: SqliteStore = new FailSecondReceipt(database)
  t.after(() => { store.close(); dir.remove() })
  let ws = new Workspace(store, options)
  ws.bind(root, ownerId)
  const create = ws.preauthorize({ directory: '.', operation: 'create', type: 'md' }, ownerId)
  const replace = ws.preauthorize({ directory: '.', operation: 'replace', type: 'md' }, ownerId)
  const propose = (path: string, content: string) =>
    ws.propose({ path, content, taskId: 'report', authorId: ownerId }).id
  const ids = [propose(first, '已核实摘要'), propose(second, '已核实明细')]
  for (const id of ids) ws.accept(id, ownerId, '已核对原表')
  const submit = () => ws.commitBatch('monthly', ids, ownerId, { backup: true })
  const partial = submit()
  assert.equal(partial.status, 'partial')
  assert.equal(partial.files[1].error, 'pending')
  const [receipt] = ws.deliveries()
  assert.equal(receipt.grantId, create.id)
  assert.equal(partial.files[0].deliveryId, receipt.id)
  const [intent] = ws.pending()
  assert.equal(intent.grantId, replace.id)
  assert.equal(readFileSync(target, 'utf8'), '已核实明细')
  const restart = () => {
    store.close()
    store = new SqliteStore(database)
    ws = new Workspace(store, options)
  }
  const reconnect = replaceDirectory(root)
  restart()
  assert.equal(submit().files[1].error, 'root-changed')
  const restore = () => ws.restoreOriginal(ids[1], intent.id, ownerId)
  assert.throws(restore, { code: 'root-changed' })
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [receipt])
  reconnect()

  writeFileSync(target, '人工改写明细')
  assert.equal(submit().files[1].error, 'pending')
  assert.throws(restore, { code: 'conflict' })
  const manual = join(root, '人工版.md')
  renameSync(target, manual)
  restore()
  assert.equal(readFileSync(target, 'utf8'), '旧明细')
  assert.equal(ws.candidate(ids[1]).acceptance, undefined)
  assert.equal(ws.preview(ids[1]).toString(), '已核实明细')
  writeFileSync(target, '群主补充后的旧明细')
  restart()
  restore()
  assert.equal(readFileSync(target, 'utf8'), '群主补充后的旧明细')
  const replay = submit()
  assert.equal(replay.status, 'partial')
  assert.equal(replay.files[0].deliveryId, receipt.id)
  assert.equal(replay.files[1].error, 'acceptance')
  assert.deepEqual(ws.deliveries(), [receipt])
  const revised = propose(second, '含群主补充的修订明细')
  assert.throws(() => ws.commit(revised, ownerId), { code: 'acceptance' })
  ws.accept(revised, ownerId, '已重新核对群主补充及另存的人工版')
  const final = ws.commit(revised, ownerId)
  assert.equal(final.grantId, replace.id)
  assert.equal(final.priorVersion, digest('群主补充后的旧明细'))
  assert.equal(final.backup, 'local')
  assert.equal(ws.deliveries().length, 2)
  assert.deepEqual(ws.pending(), [])
  assert.equal(readFileSync(join(root, first), 'utf8'), '已核实摘要')
  assert.equal(readFileSync(target, 'utf8'), '含群主补充的修订明细')
  assert.equal(readFileSync(manual, 'utf8'), '人工改写明细')
})
