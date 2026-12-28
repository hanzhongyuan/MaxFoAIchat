import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation } from '../src/shared/api.ts'

const owner = 'temporary-owner'
const room: Conversation = {
  id: 'project', kind: 'project', title: '本地测试项目', ownerId: owner, memberIds: [owner, 'member'],
  managerId: 'manager', agentIds: ['writer', 'manager'], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: owner, ownerName: '临时账号', manager: id === 'manager', shared: false,
}))
const task = { conversationId: room.id, taskId: 'report', version: 'v1' }
const publish = { ...task, requestId: 'publish', filename: '报告.md', backup: true }
const review = { ...task, requestId: 'review' }
const evidence = '已检查本机目录和操作号，旧写入结果无法确认'
const abandon = (operationId: string) => ({ ...task, requestId: 'abandon', confirmed: true, operationId, evidence })
const outcome = { taskId: task.taskId, version: task.version, status: 'abandoned' }
const wsOptions = { ownerId: owner, projectId: room.id }
const interrupts = { before: 71, installed: 72, receipt: 73 }

function start(store: SqliteStore, workspace: string, extra: Partial<AutomationOptions> = {}) {
  const app = new ProjectAutomation(store, {
    accountId: owner, workspace, generate: async () => '已验收的候选', post: async () => {}, ...extra,
  })
  app.ensure(room, roster)
  return app
}

// Interrupt a real file publication only in a child process. A second exit can
// also interrupt the application transaction after workspace abandonment.
if (process.argv[2] === '--automation-create-child') {
  const [, , , point, database, workspace] = process.argv
  class Interrupted extends SqliteStore {
    override set<T>(bucket: string, key: string, value: T) {
      super.set(bucket, key, value)
      if (point === 'receipt' && bucket === 'app.automation.commands' && this.inTransaction) {
        process.exit(interrupts.receipt)
      }
    }
  }
  const store = new Interrupted(database)
  const app = start(store, workspace)
  if (point === 'receipt') {
    const [intent] = new Workspace(store, wsOptions).pending()
    await app.command('project.abandonCreate', abandon(intent.id))
    assert.fail('未中断放弃命令的回执事务')
  }
  await app.command('project.plan', { conversationId: room.id, requestId: 'plan',
    steps: [{ id: task.taskId, title: '本地报告', assigneeId: 'writer' }] })
  await app.idle()
  await app.command('project.accept', { ...task, requestId: 'accept' })
  const link = fs.linkSync
  fs.linkSync = (from, to) => {
    if (point === 'before') process.exit(interrupts.before)
    link(from, to)
    process.exit(interrupts.installed)
  }
  syncBuiltinESMExports()
  await app.command('project.deliver', publish)
  assert.fail('未中断新建文件')
}

function fixture(t: TestContext, point: keyof typeof interrupts = 'before', extra: Partial<AutomationOptions> = {}) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-automation-abandon-'))
  const base = realpathSync.native(temp.path)
  const database = join(base, 'session.sqlite')
  const workspace = join(base, 'files')
  const target = join(workspace, publish.filename)
  mkdirSync(workspace)
  function interrupt(at: keyof typeof interrupts) {
    const child = spawnSync(process.execPath, [
      import.meta.filename, '--automation-create-child', at, database, workspace,
    ], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    assert.ifError(child.error)
    assert.equal(child.status, interrupts[at], child.stderr)
  }
  interrupt(point === 'receipt' ? 'before' : point)
  if (point === 'receipt') interrupt('receipt')
  const store = new SqliteStore(database)
  const ws = new Workspace(store, wsOptions)
  const app = start(store, workspace, extra)
  const view = () => app.view(room.id)!.tasks[0]
  const operationId = ws.pending()[0]?.id ?? ws.abandonedRequest(publish.requestId)!.operationId
  const decision = abandon(operationId)
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
    temp.remove()
  })
  return { app, ws, store, target, workspace, decision, view }
}

test('仅群主在当前设备获交付授权并明确核对同一新建操作后，方可放弃', async t => {
  let allowed = false
  const { app, store, ws, workspace, target, decision, view } = fixture(t, 'before', {
    authorize: async (_, kind) => kind !== 'deliver' || allowed,
  })
  const [intent] = ws.pending()
  assert.deepEqual(view().pendingCreate, { operationId: intent.id, path: publish.filename })
  const member = start(store, workspace, { accountId: 'member' })
  assert.equal(member.view(room.id), undefined)
  await assert.rejects(member.command('project.abandonCreate', decision), /不是该项目的调度方/)
  member.stop()
  await assert.rejects(app.command('project.abandonCreate', decision), /调度资格/)
  allowed = true
  app.ensure({ ...room, asAgentId: 'writer' }, roster)
  await assert.rejects(app.command('project.abandonCreate', decision), /不是该项目的调度方/)
  app.ensure(room, roster)
  for (const invalid of [
    { confirmed: false }, { confirmed: 'true' }, { evidence: '   ' }, { evidence: '核'.repeat(1001) },
    { operationId: 'other' }, { version: undefined }, { version: 'v2' }, { taskId: 'other' },
    { filename: '新路径.md' }, { backup: true }, { actorId: 'member' }, { requestId: publish.requestId },
  ]) {
    await assert.rejects(app.command('project.abandonCreate', { ...decision, ...invalid }))
  }
  await assert.rejects(app.command('project.reconcile', review), /确认文件/)
  await assert.rejects(app.command('project.deliver', { ...publish, requestId: 'other' }), /待核对/)
  assert.throws(() => app.snapshot(room.id), /待核对/)
  await app.suspendForTransfer(room.id)
  await assert.rejects(app.command('project.abandonCreate', decision), /暂停调度/)
  assert.deepEqual(ws.pending(), [intent])
  assert.equal(ws.abandonedRequest(publish.requestId), undefined)
  assert.equal(existsSync(target), false)
})

test('放弃只保留结果未知的记录，旧请求在本机和交接后都不能再次提交', async t => {
  const posts: string[] = []
  let backups = 0
  const { app, ws, workspace, target, decision, view } = fixture(t, 'before', {
    post: async (_, text) => { posts.push(text) }, backup: async () => { backups++ },
  })
  const [intent] = ws.pending()
  const submit = () => app.command('project.abandonCreate', decision)
  assert.deepEqual(await Promise.all([submit(), submit()]), [outcome, outcome])
  assert.deepEqual(await submit(), outcome)
  await assert.rejects(app.command('project.abandonCreate', { ...decision, evidence: '改口' }), /同一请求/)
  await assert.rejects(app.command('project.abandonCreate', { ...decision, requestId: 'second' }), /没有待核对/)
  await assert.rejects(app.command('project.deliver', publish), /已放弃/)
  await assert.rejects(app.command('project.deliver', { ...publish, filename: '其他.md' }), /同一请求/)
  await assert.rejects(app.command('project.backup', { ...task, requestId: 'backup' }), /仅能备份已交付/)
  assert.deepEqual(posts, [])
  assert.equal(backups, 0)
  assert.deepEqual(ws.pending(), [])
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(ws.abandonedRequest(publish.requestId)?.evidence, evidence)
  assert.equal(ws.candidate(intent.candidateId).approval, undefined)
  assert.equal(existsSync(target), false)
  assert.equal(view().status, 'accepted')
  assert.equal(view().pendingCreate, undefined)
  assert.deepEqual(view().history, [])
  assert.equal(view().path, undefined)
  assert.equal(app.view(room.id)!.events.filter(e => e.text.includes('写入结果未知')).length, 1)

  const snapshot = app.snapshot(room.id)
  assert.ok(!JSON.stringify(snapshot).includes(evidence))
  const next = new SqliteStore()
  const other = join(workspace, 'other')
  mkdirSync(other)
  const targetDevice = start(next, other)
  try {
    targetDevice.restore(room.id, snapshot)
    await assert.rejects(targetDevice.command('project.deliver', publish), /已放弃/)
    assert.deepEqual(new Workspace(next, wsOptions).candidates(), [])
    assert.equal(existsSync(join(other, publish.filename)), false)
  } finally {
    targetDevice.stop()
    next.close()
  }
  await app.command('project.deliver', { ...publish, requestId: 'new-confirmation', backup: false })
  assert.equal(view().status, 'delivered')
  assert.equal(ws.deliveries().length, 1)
  assert.notEqual(ws.deliveries()[0].candidateId, intent.candidateId)
  assert.equal(readFileSync(target, 'utf8'), '已验收的候选')
  await assert.rejects(app.command('project.deliver', publish), /已放弃/)
})

for (const method of ['reconcile', 'abandonCreate']) {
  test('工作区已放弃、应用回执事务中断后，仅补记原决定 / ' + method, async t => {
    const { app, ws, decision, target, view } = fixture(t, 'receipt')
    const original = ws.abandonedRequest(publish.requestId)
    assert.equal(original?.outcome, 'unknown')
    assert.deepEqual(ws.pending(), [])
    assert.equal(view().reason, '原交付待核对')
    assert.equal(view().pendingCreate, undefined)
    await assert.rejects(app.command('project.deliver', publish), /已放弃/)
    await assert.rejects(app.command('project.abandonCreate', { ...decision, evidence: '改口' }), /不同的核对/)
    const confirm = () => app.command('project.' + method, method === 'reconcile' ? review : decision)
    assert.deepEqual(await confirm(), outcome)
    assert.deepEqual(await confirm(), outcome)
    assert.equal(view().status, 'accepted')
    assert.equal(view().reason, undefined)
    assert.equal(existsSync(target), false)
    assert.deepEqual(ws.deliveries(), [])
    assert.deepEqual(ws.abandonedRequest(publish.requestId), original)
    await assert.rejects(app.command('project.deliver', publish), /已放弃/)
    assert.ok(app.snapshot(room.id))
  })
}

test('已安装文件的待核对记录不能被放弃，只能核实原交付', async t => {
  const { app, ws, decision, target, view } = fixture(t, 'installed')
  await assert.rejects(app.command('project.abandonCreate', decision))
  assert.equal(ws.abandonedRequest(publish.requestId), undefined)
  assert.equal(readFileSync(target, 'utf8'), '已验收的候选')
  const reply = await app.command('project.reconcile', review)
  assert.equal(view().status, 'delivered')
  assert.equal(ws.deliveries()[0].id, decision.operationId)
  assert.deepEqual(await app.command('project.deliver', publish), reply)
  await assert.rejects(app.command('project.abandonCreate', decision), /已交付/)
})

test('已在等待设备授权的旧交付重试不能在放弃后恢复候选审批', async t => {
  const permit = Promise.withResolvers<boolean>()
  let delay = true
  const { app, ws, decision, target, view } = fixture(t, 'before', {
    authorize: async (_, kind) => {
      if (kind !== 'deliver' || !delay) return true
      delay = false
      return permit.promise
    },
  })
  const [intent] = ws.pending()
  const retry = assert.rejects(app.command('project.deliver', publish), /已放弃/)
  try {
    assert.equal(delay, false)
    assert.deepEqual(await app.command('project.abandonCreate', decision), outcome)
  } finally {
    permit.resolve(true)
    await retry
  }
  const candidate = ws.candidate(intent.candidateId)
  assert.equal(candidate.acceptance, undefined)
  assert.equal(candidate.approval, undefined)
  assert.equal(existsSync(target), false)
  assert.deepEqual(ws.pending(), [])
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(view().status, 'accepted')
})
