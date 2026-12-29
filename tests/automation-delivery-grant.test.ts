import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { hash, taskKey, type Reply } from '../src/app/automation/contracts.ts'
import { details, receipts, type Stored } from '../src/app/automation/transfer.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'owner'
const room: Conversation = {
  id: 'sales', kind: 'project', title: '月报', ownerId: owner, memberIds: [owner, 'member'],
  managerId: 'manager', agentIds: ['writer', 'manager'], unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, role: id, ownerId: owner, ownerName: '群主', manager: id === 'manager', shared: false,
}))
const draft = { taskId: 'report', version: 'v1' }
const directory = '已核定文稿'
const filename = '报告-' + hash([room.id, draft.taskId, draft.version]).slice(0, 12) + '.txt'
const content = '本月完成 12 项工作。'

class InterruptibleStore extends SqliteStore {
  failCommand?: string
  failDelivery = false
  override set<T>(bucket: string, id: string, value: T) {
    super.set(bucket, id, value)
    if (bucket !== receipts || !this.inTransaction) return
    if (this.failCommand === id || this.failDelivery && (value as Stored).reply.deliveryId) {
      this.failCommand = undefined
      this.failDelivery = false
      throw new Error('模拟应用回执事务中断')
    }
  }
}

async function fixture(t: TestContext, extra: Partial<AutomationOptions> = {}, empty = false) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-grant-'))
  const base = realpathSync.native(temp.path)
  const workspace = join(base, 'work')
  const folder = join(workspace, directory)
  mkdirSync(folder, { recursive: true })
  const database = join(base, 'app.sqlite')
  const posts: string[] = []
  const checks: string[] = []
  const options: AutomationOptions = {
    accountId: owner, workspace, generate: async () => content,
    post: async (_, text) => { posts.push(text) },
    ...extra,
    authorize: async (id, kind) => {
      checks.push(kind)
      return extra.authorize ? extra.authorize(id, kind) : true
    },
  }
  let store = new InterruptibleStore(database)
  let app = new ProjectAutomation(store, options)
  app.ensure(room, roster)
  const restart = async () => {
    app.stop()
    await app.idle()
    store.close()
    store = new InterruptibleStore(database)
    app = new ProjectAutomation(store, options)
    app.ensure(room, roster)
    app.recover(room.id)
    await app.idle()
  }
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
    temp.remove()
  })
  const project = () => app.view(room.id)!
  const command = (action: string, requestId: string, input: Input = {}) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...input }) as Promise<Reply>
  const setup = { workspace, directory, type: 'txt', operation: 'create', confirmed: true }
  const grant = async (id = 'grant') => {
    assert.deepEqual(await command('preauthorize', id, setup), { status: 'authorized' })
    const active = project().deliveryGrant
    assert.ok(active?.available)
    return active.id
  }
  const accept = (deliveryGrantId: string) => command('accept', 'accept', { ...draft, deliveryGrantId })
  if (!empty) {
    await command('plan', 'plan', { steps: [{ id: draft.taskId, assigneeId: 'writer', title: '核对进度' }] })
    await app.idle()
    assert.equal(project().tasks[0].status, 'submitted')
  }
  return {
    get app() { return app }, get store() { return store },
    get ws() { return new Workspace(store, { ownerId: owner, projectId: room.id }) },
    base, workspace, folder, target: join(folder, filename), setup, command, grant, accept, posts, checks, restart,
    project, task: () => project().tasks[0],
  }
}

test('目录授权只用于明确指定的验收，走新建授权且只写一次，重启和交接不复制写权', async t => {
  let uploads = 0
  const events: string[] = []
  const f = await fixture(t, { backup: async () => { uploads++ },
    onFlow: (_, __, e) => { if (e.kind === 'delivery') events.push(e.title) },
  })
  const grant = await f.grant()
  assert.equal(await f.grant(), grant)
  assert.deepEqual(readdirSync(f.folder), [])
  const [first, duplicate] = await Promise.all([f.accept(grant), f.accept(grant)])
  assert.deepEqual(duplicate, first)
  assert.deepEqual(events, ['已保存到工作区'])
  assert.deepEqual(f.checks.slice(-3), ['deliver', 'dispatch', 'deliver'])
  const [delivery] = f.ws.deliveries()
  assert.deepEqual(first, { ...draft, deliveryId: delivery.id, path: directory + '/' + filename, backup: 'local' })
  assert.equal(delivery.grantId, grant)
  assert.equal(delivery.operation, 'create')
  assert.equal(f.ws.candidate(delivery.candidateId).approval, undefined)
  assert.equal(readFileSync(f.target, 'utf8'), content)
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.task().history?.length, 1)
  assert.equal(uploads, 0)
  assert.match(f.posts.at(-1)!, /已验收并正式交付/)
  assert.ok(!f.posts.join('').includes(directory))
  const writes = f.store.entries<Stored>(receipts).filter(([, r]) => r.reply.deliveryId === delivery.id)
  assert.equal(writes.length, 2)
  assert.ok(writes.some(([key]) => key === taskKey(room.id, 'accept')))
  const priorChecks = [...f.checks]
  writeFileSync(f.target, '交付后群主另行修改')
  await f.restart()
  assert.deepEqual(await f.accept(grant), first)
  assert.deepEqual(events, ['已保存到工作区'])
  assert.deepEqual(f.checks, priorChecks)
  await assert.rejects(f.command('accept', 'different', { ...draft, deliveryGrantId: grant }), /待验收/)
  assert.equal(f.ws.deliveries().length, 1)
  assert.equal(readFileSync(f.target, 'utf8'), '交付后群主另行修改')

  await f.app.suspendForTransfer(room.id)
  const packet = f.app.snapshot(room.id)
  for (const privateValue of [grant, directory, f.workspace]) assert.ok(!JSON.stringify(packet).includes(privateValue))
  const other = await fixture(t, {}, true)
  other.app.restore(room.id, packet)
  assert.equal(other.project().deliveryGrant, undefined)
  assert.equal((await other.accept(grant)).deliveryId, first.deliveryId)
  assert.equal((await other.command('preauthorize', 'grant', f.setup)).status, 'authorized')
  assert.equal(other.project().deliveryGrant, undefined)
  assert.deepEqual(other.ws.deliveries(), [])
  assert.deepEqual(readdirSync(other.folder), [])
})

test('预授权及撤销与命令回执一起提交，失去本机交付资格时不能新授权', async t => {
  let allowed = false
  const f = await fixture(t, { authorize: async (_, kind) => kind !== 'deliver' || allowed })
  await assert.rejects(f.command('preauthorize', 'grant', f.setup), /调度资格/)
  allowed = true
  f.store.failCommand = taskKey(room.id, 'grant')
  await assert.rejects(f.grant(), /事务中断/)
  assert.equal(f.project().deliveryGrant, undefined)
  const grant = await f.grant()
  const revoke = () => f.command('revokeDelivery', 'revoke', { deliveryGrantId: grant })
  f.store.failCommand = taskKey(room.id, 'revoke')
  await assert.rejects(revoke(), /事务中断/)
  assert.equal(f.project().deliveryGrant?.id, grant)
  assert.deepEqual(await revoke(), { status: 'revoked' })
  assert.equal(f.project().deliveryGrant, undefined)
  const next = await f.grant('new')
  assert.notEqual(next, grant)
  assert.deepEqual(await revoke(), { status: 'revoked' })
  assert.equal(f.project().deliveryGrant?.id, next)
  await assert.rejects(f.command('revokeDelivery', 'stale', { deliveryGrantId: grant }))
  assert.equal(f.project().deliveryGrant?.id, next)
})

test('审批信息不能混入验收，普通验收不触发目录授权，手动交付仍须确认本次文件', async t => {
  const f = await fixture(t)
  const deliveryGrantId = await f.grant()
  for (const extra of [
    { version: undefined }, { version: 'v2' }, { filename: 'x.md' }, { backup: false }, { backup: true },
    { operation: 'replace' }, { directory: '.' }, { deliveryGrantId: '' }, { deliveryGrantId: true },
  ]) {
    await assert.rejects(f.command('accept', 'review', { ...draft, deliveryGrantId, ...extra }))
  }
  assert.equal(f.task().status, 'submitted')
  assert.deepEqual(await f.command('accept', 'review', draft), draft)
  assert.equal(f.task().status, 'accepted')
  await assert.rejects(f.command('accept', 'review', { ...draft, deliveryGrantId }), /同一请求/)
  await assert.rejects(f.command('deliver', 'manual', { ...draft, deliveryGrantId }), /预授权/)
  assert.deepEqual(f.ws.candidates(), [])
  assert.deepEqual(readdirSync(f.folder), [])
  await f.command('deliver', 'manual', { ...draft, filename: directory + '/本人确认.txt' })
  const [delivery] = f.ws.deliveries()
  assert.equal(delivery.grantId, undefined)
  assert.equal(f.ws.candidate(delivery.candidateId).approval?.actorId, owner)
})

test('验收回执回滚或仍有专业分歧时，不会进入交付阶段', async t => {
  const f = await fixture(t)
  const grant = await f.grant()
  f.store.failCommand = taskKey(room.id, 'accept')
  await assert.rejects(f.accept(grant), /事务中断/)
  assert.equal(f.task().status, 'submitted')
  await f.command('openDispute', 'dispute', { ...draft, issue: '两份统计不一致' })
  await assert.rejects(f.accept(grant), /专业分歧/)
  assert.equal(f.task().status, 'submitted')
  assert.equal(f.checks.filter(kind => kind === 'deliver').length, 1)
  assert.deepEqual(f.ws.candidates(), [])
  assert.deepEqual(readdirSync(f.folder), [])
})

test('同名文件冲突不覆盖，验收结果保留，移走原文件后重放也不重试', async t => {
  const f = await fixture(t)
  const grant = await f.grant()
  writeFileSync(f.target, '手写稿')
  assert.deepEqual(await f.accept(grant), draft)
  assert.equal(f.task().status, 'accepted')
  assert.match(f.task().reason!, /手动交付/)
  assert.match(f.project().events.at(-1)!.text, /已验收.*手动交付/)
  assert.deepEqual(f.ws.deliveries(), [])
  assert.equal(readFileSync(f.target, 'utf8'), '手写稿')
  renameSync(f.target, join(f.folder, '留存.txt'))
  await f.restart()
  assert.deepEqual(await f.accept(grant), draft)
  assert.deepEqual(readdirSync(f.folder), ['留存.txt'])
  await f.command('deliver', 'manual', { ...draft, filename: '另存.md' })
  assert.equal(f.task().reason, '仅本地')
  assert.equal(readFileSync(join(f.workspace, '另存.md'), 'utf8'), content)
})

for (const reason of ['失去交付资格', '撤销后重新授权', '项目移交', '候选已修订']) {
  test('验收已持久化，等待写入资格核对时' + reason + '不会继续写入', async t => {
    const entered = Promise.withResolvers<void>()
    const permission = Promise.withResolvers<boolean>()
    let delay = false
    const f = await fixture(t, { authorize: async (_, kind) => {
      if (kind !== 'deliver' || !delay) return true
      delay = false
      entered.resolve()
      return permission.promise
    } })
    const grant = await f.grant()
    delay = true
    const accepting = f.accept(grant)
    await entered.promise
    let transfer: Promise<void> | undefined
    try {
      assert.equal(f.store.inTransaction, false)
      assert.deepEqual(f.store.get<Stored>(receipts, taskKey(room.id, 'accept'))!.reply, draft)
      assert.equal(f.task().status, 'accepted')
      if (reason === '撤销后重新授权') {
        await f.command('revokeDelivery', 'revoke', { deliveryGrantId: grant })
        assert.notEqual(await f.grant('next'), grant)
      }
      if (reason === '项目移交') transfer = f.app.suspendForTransfer(room.id)
      if (reason === '候选已修订') await f.command('revise', 'adjust', { ...draft, text: '改为 13 项。' })
    } finally {
      permission.resolve(reason !== '失去交付资格')
    }
    assert.deepEqual(await accepting, draft)
    if (transfer) await transfer
    else if (reason === '候选已修订') assert.equal(f.task().reason, '已关联修订任务')
    else assert.match(f.task().reason!, /手动交付/)
    assert.deepEqual(await f.accept(grant), draft)
    assert.deepEqual(f.ws.deliveries(), [])
    assert.deepEqual(readdirSync(f.folder), [])
    if (reason === '候选已修订') {
      const revised = f.project().tasks[1]
      const write = await f.command('accept', 'new-accept', {
        taskId: revised.id, version: revised.version, deliveryGrantId: grant,
      })
      assert.equal(readFileSync(join(f.workspace, write.path!), 'utf8'), '改为 13 项。')
      assert.equal(f.ws.deliveries().length, 1)
    }
  })
}

test('正式文件已完成而应用回执中断，重启后只能核对原回执，不能重复写入', async t => {
  const events: string[] = []
  const f = await fixture(t, {
    onFlow: (_, __, e) => { if (e.kind === 'delivery') events.push(e.title) },
  })
  const grant = await f.grant()
  f.store.failDelivery = true
  assert.deepEqual(await f.accept(grant), draft)
  assert.equal(f.task().reason, '原交付待核对')
  const [delivery] = f.ws.deliveries()
  const pending = f.store.get<{ pending: { requestId: string } }>(details, taskKey(room.id, draft.taskId))!.pending
  assert.notEqual(pending.requestId, 'accept')
  assert.equal(delivery.grantId, grant)
  assert.equal(readFileSync(f.target, 'utf8'), content)
  assert.throws(() => f.app.snapshot(room.id), /在途/)
  await f.restart()
  assert.deepEqual(await f.accept(grant), draft)
  assert.equal(f.task().reason, '原交付待核对')
  await assert.rejects(f.command('deliver', pending.requestId, draft), /同一请求编号已有交付待核对/)
  await assert.rejects(f.command('deliver', 'different', { ...draft, filename: 'other.txt' }), /待核对/)
  assert.deepEqual(events, [])
  const result = await f.command('reconcile', 'reconcile', draft)
  assert.deepEqual(events, ['已核对工作区写入回执'])
  assert.equal(result.deliveryId, delivery.id)
  assert.deepEqual(f.store.get<Stored>(receipts, taskKey(room.id, pending.requestId))!.reply, result)
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.task().history?.length, 1)
  assert.deepEqual(f.ws.deliveries(), [delivery])
  assert.deepEqual(readdirSync(f.folder), [filename])
})

test('更换目录后原授权失效但可撤销，重新选择目录不会恢复旧验收的自动交付', async t => {
  const f = await fixture(t)
  const grant = await f.grant()
  const other = join(f.base, '另一工作区')
  const next = join(other, directory)
  mkdirSync(next, { recursive: true })
  f.app.setWorkspace(other)
  assert.equal(f.project().deliveryGrant?.available, false)
  assert.deepEqual(await f.accept(grant), draft)
  assert.match(f.task().reason!, /手动交付/)
  assert.deepEqual(readdirSync(next), [])
  assert.deepEqual(readdirSync(f.folder), [])
  await f.command('revokeDelivery', 'revoke', { deliveryGrantId: grant })
  assert.equal(f.project().deliveryGrant, undefined)
  await assert.rejects(f.command('preauthorize', 'new', f.setup), /工作区已变化/)
  await f.command('preauthorize', 'new', { ...f.setup, workspace: other })
  assert.equal(f.project().deliveryGrant?.available, true)
  assert.deepEqual(await f.accept(grant), draft)
  assert.deepEqual(readdirSync(next), [])
})

test('项目结项同时撤销本机大群和小群的目录预授权，不影响其他项目', async t => {
  const f = await fixture(t)
  const child: Conversation = { ...room, kind: 'task', id: 'department', parentId: room.id, managerId: 'other-manager' }
  const other: Conversation = { ...room, id: 'other', managerId: 'independent' }
  f.app.ensure(child, roster)
  f.app.ensure(other, roster)
  await f.grant()
  const workspace = (projectId: string) => new Workspace(f.store, { projectId, ownerId: owner })
  for (const id of [child.id, other.id]) {
    await f.command('preauthorize', 'grant', { ...f.setup, conversationId: id })
    assert.equal(workspace(id).grants(owner).length, 1)
  }
  const checklist = await f.command('checklist', 'inspect')
  await f.command('close', 'close', { checklist })
  assert.deepEqual(f.ws.grants(owner), [])
  assert.deepEqual(workspace(child.id).grants(owner), [])
  assert.equal(workspace(other.id).grants(owner).length, 1)
})
