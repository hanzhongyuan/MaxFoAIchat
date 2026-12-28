import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { TemporaryCopies, type CopyContext, type CopyRef, type CopyResult } from '../src/harness/copies/index.ts'
import { digest } from '../src/host/config.ts'
import { HostControl } from '../src/host/control.ts'
import { UserError } from '../src/host/http.ts'
import { Rooms } from '../src/host/rooms.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { HostTemporary } from '../src/host/temporary.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, ProjectView } from '../src/shared/api.ts'

const selector = { conversationId: 'project', taskId: 'draft', actorId: 'writer' }
const local = { accountId: 'alice', deviceId: 'desktop' }
const item = { id: selector.taskId, assigneeId: selector.actorId, title: '核对', status: 'submitted' as const, dependsOn: [] }
const day = 86_400_000

function fixture(t: TestContext) {
  const db = new SqliteStore()
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-copies-'))
  const workspace = realpathSync.native(dir.path)
  const project: ProjectView = { conversationId: selector.conversationId, goal: '月报', tasks: [{ ...item }],
    status: 'active', events: [] }
  const options: ConstructorParameters<typeof HostTemporary>[1] = {
    ...local, settings: () => ({ workspace, retentionDays: 7 }), project: () => project,
    canRun: () => true, canShare: () => true, authorize: async () => true,
  }
  const host = new HostTemporary(db, options)
  const copies = new TemporaryCopies(db, { ...local, authorize: () => true })
  const tasks = new TaskModels(db, local.accountId)
  const ctx: CopyContext = { actorId: selector.actorId, workId: 'work', runId: 'run',
    taskId: tasks.key(selector.conversationId, selector.taskId) }
  const file = (name: string, body: string | Buffer) => writeFileSync(join(workspace, name), body)
  const take = (path: string, input: Input = {}) => host.command('temporary.capture',
    { ...selector, confirmed: true, from: 1, to: 1, path, ...input }) as Promise<CopyRef>
  const read = (id: string, input: Input = {}) =>
    host.command('temporary.read', { ...selector, id, ...input }) as Promise<CopyResult>
  t.after(() => { host.close(); db.close(); dir.remove() })
  return { db, workspace, host, options, project, copies, tasks, ctx, file, take, read }
}

test('单项保留期绑定本群任务，等待授权期间撤权、回执写入失败、过期或重复确认都不能误改', async t => {
  const { host, options, project, file, take, read, copies, ctx } = fixture(t)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const choice = { days: null as number | null, revision: 0, endedAt: undefined as number | undefined }
  options.copyRetention = () => ({ ...choice })
  let fail = false
  options.setCopyRetention = (room, taskId, actorId, days) => {
    assert.deepEqual({conversationId: room, taskId, actorId}, selector)
    if (fail) throw new Error('模拟回执写入失败')
    choice.days = days
    choice.revision++
  }
  const policy = async () => (await host.command('temporary.page', { ...selector, withRetention: true }) as {
    retention?: { expected: string, expiresAt?: number }
  }).retention
  const save = (expected: string, days: number) => host.command('temporary.retention',
    { ...selector, confirmed: true, expected, days })
  const first = (await policy())!
  const original = project.conversationId
  project.conversationId = 'another'
  await assert.rejects(host.command('temporary.retention', {
    ...selector, conversationId: project.conversationId, expected: first.expected, days: 1, confirmed: true,
  }), UserError)
  project.conversationId = original
  options.authorize = async () => { options.canShare = () => false; return true }
  await assert.rejects(save(first.expected, 1), UserError)
  options.canShare = () => true
  options.authorize = async () => true
  assert.equal(choice.revision, 0)
  await save(first.expected, 14)
  file('文字.txt', '本任务独立正文')
  const ref = await take('文字.txt')
  const other = copies.save({ ...ctx, taskId: 'another' }, { sourceId: 'other', version: '1', text: '独立正文' })
  assert.equal((await read(ref.id)).ref?.expiresAt, undefined)
  choice.endedAt = now - 2 * day
  project.tasks[0].status = 'delivered'
  const finished = (await policy())!
  assert.equal(finished.expiresAt, now + 12 * day)
  fail = true
  await assert.rejects(save(finished.expected, 1), /模拟回执写入失败/)
  assert.equal((await read(ref.id)).text, '本任务独立正文')
  fail = false
  await save(finished.expected, 1)
  assert.equal((await read(ref.id)).status, 'expired')
  assert.equal(await policy(), undefined)
  await assert.rejects(save(finished.expected, 14), UserError)
  assert.equal(copies.read({ ...ctx, taskId: 'another' }, other.id).text, '独立正文')
})

test('工作区摘录只接受责任端明确指定的普通文件，授权检查过程中发生变化也不读取', async t => {
  const { workspace, file, take, host, options, project } = fixture(t)
  file('报告.md', '核对文本')
  file('超限.txt', Buffer.alloc(512 * 1024 + 1, 65))
  file('错误编码.txt', Buffer.from([255, 254, 0, 1]))
  file('图像.txt', 'iVBORw0KGgoAAAANSUhEUgAA')
  const hidden = ['.env.txt', 'private_key.md', 'credentials.csv', '密码.txt']
  for (const name of hidden) file(name, '不允许读取')
  mkdirSync(join(workspace, '.hidden'))
  file('.hidden/report.txt', '隐藏正文')
  mkdirSync(join(workspace, 'notes'))
  file('notes/file.txt', '原件')
  linkSync(join(workspace, 'notes/file.txt'), join(workspace, 'link.txt'))
  file('notes/plain.txt', '普通正文')
  try {
    symlinkSync(join(workspace, 'notes'), join(workspace, 'alias'), 'junction')
    await assert.rejects(take('alias/plain.txt'), UserError)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('当前环境禁止创建目录联接，目录联接分支需在允许联接的环境核对')
  }
  for (const path of [...hidden, '.hidden/report.txt', '../报告.md', join(workspace, '报告.md'), 'link.txt',
    '超限.txt', '错误编码.txt', '图像.txt', 'notes/file.txt', 'missing.csv']) {
    await assert.rejects(take(path), UserError)
  }
  for (const bad of [{ confirmed: false }, { to: 2 }, { from: 0 }, { source: 'text' }, { taskId: 'wrong' },
    { actorId: 'other' }, { conversationId: 'other' }, { copy: true }, { text: 'forged' }]) {
    await assert.rejects(take('报告.md', bad), UserError)
  }
  options.authorize = async (_, kind) => kind !== 'deliver'
  await assert.rejects(take('报告.md'), UserError)
  options.authorize = async () => { project.tasks[0].assigneeId = 'other'; return true }
  await assert.rejects(take('报告.md'), UserError)
  project.tasks[0].assigneeId = selector.actorId
  options.authorize = async () => { options.settings = () => ({ workspace: join(workspace, 'notes'), retentionDays: 7 }); return true }
  await assert.rejects(take('报告.md'), UserError)
  assert.equal(host.snapshot(selector.conversationId), undefined)
})

test('授权等待期间不能换掉确认的路径和行号，重复提交返回相同副本', async t => {
  const { file, host, read, options } = fixture(t)
  file('当前.txt', '已确认\n未选择')
  file('替换.txt', '其他内容\n另一行')
  const request = { ...selector, requestId: randomUUID(), confirmed: true, path: '当前.txt', from: 1, to: 1 }
  const original = { ...request }
  options.authorize = async () => { request.path = '替换.txt'; request.to = 2; return true }
  const ref = await host.command('temporary.capture', request) as CopyRef
  assert.equal((await read(ref.id)).text, '已确认')
  assert.equal((await host.command('temporary.capture', original) as CopyRef).id, ref.id)
  assert.equal(host.snapshot(selector.conversationId)?.packets.length, 1)
})

test('整份逻辑记录先过凭据检查，分行选择不泄露跨行内容，普通校验串仍可复查', async t => {
  const { file, take, read, host, workspace } = fixture(t)
  const secret = 'simulated-secret-no-prefix'
  const checksum = digest('public revision')
  file('清单.txt', ['标题', 'password=' + secret, 'checksum=' + checksum, '未读内容'].join('\r\n'))
  const mixed = await take('清单.txt', { from: 2, to: 3 })
  const clean = await take('清单.txt', { from: 3, to: 3 })
  assert.equal(mixed.version, clean.version)
  assert.equal(mixed.sourceId, clean.sourceId)
  const partial = await read(mixed.id)
  assert.equal(partial.coverage, 'partial')
  assert.equal(partial.text, 'password=[已隐去]\nchecksum=' + checksum)
  assert.equal((await read(clean.id)).coverage, 'complete')
  const coverage = await host.command('temporary.coverage', { ...selector, sourceId: mixed.sourceId,
    version: mixed.version, from: 1, to: 4 }) as { missing: unknown[] }
  assert.deepEqual(coverage.missing, [{ unit: 'line', from: 1, to: 2 }, { unit: 'line', from: 4, to: 4 }])
  for (const [name, body] of [['记录.txt', '-----BEGIN PRIVATE KEY-----\n' + secret],
    ['列.csv', 'user,Password\nname,' + secret], ['表格.txt', 'name\ttoken\nowner\t' + secret],
    ['日志.txt', 'token=\n' + secret]]) {
    file(name, body)
    const ref = await take(name, { from: 2, to: 2 })
    const result = await read(ref.id)
    assert.equal(result.status, 'restricted')
    assert.equal(result.text, undefined)
  }
  const snapshot = host.snapshot(selector.conversationId)
  assert.ok(snapshot)
  const wire = JSON.stringify(snapshot)
  assert.ok(wire.includes(checksum))
  for (const value of [workspace, '未读内容', secret, '清单.txt', 'PRIVATE KEY']) assert.ok(!wire.includes(value))
  assert.throws(() => host.restore(selector.conversationId, snapshot), UserError)
  await assert.rejects(host.command('temporary.restore', { ...selector, snapshot }), UserError)
})

test('同名任务、私人会话、隔离运行与本机正文分开，分页回查与同步重新检查权限', async t => {
  const { copies, host, ctx, tasks, read, options } = fixture(t)
  for (const taskId of [undefined, tasks.key('other', selector.taskId), tasks.key('project', selector.taskId, false)]) {
    const ref = copies.save({ ...ctx, taskId }, { sourceId: 'private', version: '1', text: '私有内容' })
    assert.deepEqual(await read(ref.id), { status: 'unavailable' })
  }
  copies.save(ctx, { sourceId: 'local', version: '1', sync: 'local', text: '不得同步' })
  copies.save(ctx, { sourceId: 'file', version: '1', source: 'file', text: '编码原件' })
  for (let n = 0; n < 105; n++) copies.save(ctx, { sourceId: 'tool-' + n, source: 'tool', version: '1', text: '核对行' + n })
  const page = await host.command('temporary.page', { ...selector, limit: 10, query: '核对' }) as
    { next: string, items: CopyRef[], hasMore: boolean }
  assert.equal(page.items.length, 10)
  assert.ok(page.hasMore)
  const snapshot = host.snapshot(selector.conversationId)!
  assert.equal(snapshot.packets.length, 106)
  assert.equal(snapshot.packets[0].kind, 'reference')
  assert.equal(snapshot.packets.at(-1)?.ref.sourceId, 'tool-104')
  assert.doesNotMatch(JSON.stringify(snapshot), /不得同步|编码原件|私有内容/)
  options.canShare = () => false
  await assert.rejects(host.command('temporary.page', { ...selector, after: page.next }), UserError)
  await assert.rejects(read(page.items[0].id), UserError)
  assert.equal(host.snapshot(selector.conversationId), undefined)
})

test('结束后第七天清理正文，重复结束、定时清理及重启不延期，过期与撤销只传失效标记', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now })
  const { file, take, read, host, project, ctx, copies, db, options } = fixture(t)
  file('报告.txt', '临时文本\n另外的文本')
  const a = await take('报告.txt')
  const b = await take('报告.txt', { from: 2, to: 2 })
  assert.equal(host.snapshot(selector.conversationId)?.packets.length, 2)
  assert.ok(copies.invalidate(ctx, b.id))
  project.tasks[0].status = 'delivered'
  const expiry = now + 7 * day
  assert.equal((await read(a.id)).ref?.expiresAt, expiry)
  assert.equal((await read(b.id)).status, 'revoked')
  const bodies = 'harness.copies.' + digest(JSON.stringify(local.accountId)) + '.bodies'
  assert.ok(db.get(bodies, a.id))
  t.mock.timers.setTime(expiry - 1)
  assert.equal((await read(a.id)).ref?.expiresAt, expiry)
  t.mock.timers.tick(1)
  assert.equal((await read(a.id)).status, 'expired')
  t.mock.timers.tick(60_000)
  assert.equal(db.get(bodies, a.id), undefined)
  const snapshot = host.snapshot(selector.conversationId)!
  assert.deepEqual(snapshot.packets.map(p => p.kind), ['expired', 'revoked'])
  assert.ok(snapshot.packets.every(p => !p.body))
  host.close()
  await assert.rejects(read(a.id), UserError)
  const restart = new HostTemporary(db, options)
  try { assert.deepEqual(restart.snapshot(selector.conversationId), snapshot) }
  finally { restart.close() }
})

test('转派和移除成员不扩大正文权限，项目结项后原执行者的行仍按时过期', async t => {
  const { take, read, file, copies, ctx, host, project, options, db } = fixture(t)
  const now = Date.now()
  const first = copies.save(ctx, { sourceId: 'short', version: '1', text: '短期', expiresAt: now + day })
  file('原件.txt', '原始数字')
  const previous = await take('原件.txt')
  project.tasks[0].assigneeId = 'next'
  const next = { actorId: 'next' }
  await assert.rejects(read(previous.id), UserError)
  assert.equal((await read(previous.id, next)).status, 'unavailable')
  const current = await take('原件.txt', next)
  assert.equal((await read(current.id, next)).text, '原始数字')
  assert.deepEqual(host.snapshot(selector.conversationId)?.packets.map(p => p.ref.id), [current.id])
  options.canShare = () => false
  project.status = 'closed'
  assert.equal(host.snapshot(selector.conversationId), undefined)
  assert.equal(copies.read(ctx, first.id).ref?.expiresAt, now + day)
  const expiry = copies.read(ctx, previous.id).ref?.expiresAt
  assert.ok(expiry && expiry >= now + 7 * day && expiry <= Date.now() + 7 * day)
  assert.equal(copies.read(ctx, current.id).ref?.expiresAt, expiry)
  assert.equal(db.get('app.taskCopies', ctx.taskId!), undefined)
})

async function takeover(t: TestContext, corrupt = false, firstDelay = 301_000) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const db = new SqliteStore()
  const cloud = createCloud(db, { auth: { now: () => now } })
  const network: string[] = []
  const device = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), openStore: () => new SqliteStore(), now: () => now,
    call: async (action, input, token) => {
      if (action.startsWith('control.')) network.push(JSON.stringify(input))
      return cloud.call(action, input, token)
    },
  })
  const a = device('desktop')
  const b = device('spare')
  const disposable: { close(): void }[] = []
  t.after(() => { for (const part of disposable) part.close(); a.expire(); b.expire(); db.close() })
  const password = randomUUID()
  const account = await a.register('临时副本', password)
  const { id: actorId } = await a.call<{ id: string }>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '校对', shared: false,
  })
  const { id: conversationId } = await a.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: 'project', title: '汇总', memberIds: [], agentIds: [actorId],
  })
  await b.login(account.username, password)
  await b.unlockHistory(account.recoveryKey!)
  const prepare = async (client: SyncClient) => {
    const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
    const { accountId, deviceId } = client.session
    const store = client.store
    const copies = new TemporaryCopies(store, { accountId, deviceId, authorize: () => true })
    const ctx = { workId: 'work', runId: 'run', actorId,
      taskId: new TaskModels(store, accountId).key(conversationId, item.id) }
    const host: HostTemporary = new HostTemporary(store, {
      accountId, deviceId, settings: () => ({ workspace: '', retentionDays: 7 }),
      project: () => ({ conversationId, status: 'active', goal: '汇总', tasks: [{ ...item, assigneeId: actorId }], events: [] }),
      canRun: () => control.status(conversationId).canRun,
      canShare: (actor, group) => actor === actorId && group === conversationId,
      authorize: (id, kind) => control.authorize(id, kind),
    })
    const control: HostControl = new HostControl(client, rooms, {
      snapshot: () => ({ digest: 'stable' }),
      restore: id => store.set('test.progress', id, true),
      temporarySnapshot: id => {
        const snapshot = host.snapshot(id)
        if (corrupt && snapshot) snapshot.packets.at(-1)!.body!.text = '提交前被替换的内容'
        return snapshot
      },
      temporaryRestore: (id, snapshot) => host.restore(id, snapshot),
      suspendForTransfer: async () => {}, recover: () => {},
    })
    disposable.push(control, host)
    await control.refresh()
    const backup = (deviceId: string) => control.command('control.backup', { conversationId, deviceId, requestId: randomUUID() })
    const read = (id: string) => host.command('temporary.read', { conversationId, actorId, taskId: item.id, id }) as Promise<CopyResult>
    return { backup, read, control, host, copies, ctx, store }
  }
  const original = await prepare(a)
  const spare = await prepare(b)
  assert.ok(await original.control.authorize(conversationId, 'dispatch'))
  const save = (sourceId: string, expiresAt?: number) => original.copies.save(original.ctx, {
    source: 'tool', version: 'v1', sourceId, text: '受限核对数值 ' + sourceId, expiresAt,
  }).id
  const current = save('979')
  const expiring = save('618', now + 600_000)
  const derived = original.copies.save(original.ctx, {
    sourceId: 'summary', version: 'v1', dependencies: [expiring], text: '来源 618 的派生摘要',
  }).id
  const withdrawn = save('431')
  await original.backup('spare')
  await assert.rejects(spare.read(current), UserError)
  const expire = () => { now += 301_000 }
  now += firstDelay
  await spare.control.refresh()
  return { original, spare, conversationId, current, expiring, derived, withdrawn, expire, network }
}

test('备用端自动接管后再回原端，陈旧快照不能复活已过期或已撤销的正文', async t => {
  const { original, spare, conversationId, current, expiring, derived, withdrawn, expire, network } = await takeover(t)
  assert.equal(spare.control.status(conversationId).canRun, true)
  assert.equal((await spare.read(current)).text, '受限核对数值 979')
  assert.equal((await spare.read(expiring)).status, 'synced')
  assert.equal((await spare.read(derived)).status, 'synced')
  await assert.rejects(original.read(current), UserError)
  assert.ok(spare.copies.invalidate(spare.ctx, withdrawn))
  await spare.backup('desktop')
  expire()
  assert.equal(original.copies.cleanup(), 2)
  await original.control.refresh()
  const status = original.control.status(conversationId)
  assert.equal(status.canRun, true, status.label)
  assert.equal((await original.read(current)).text, '受限核对数值 979')
  assert.equal((await original.read(expiring)).status, 'expired')
  assert.equal((await original.read(derived)).status, 'revoked')
  assert.equal((await original.read(withdrawn)).status, 'revoked')
  assert.ok(network.every(request => !request.includes('受限核对数值')))
})

test('首次接管时上游已过期，派生摘要也不能落库，独立副本仍可读', async t => {
  const { spare, conversationId, current, expiring, derived } = await takeover(t, false, 601_000)
  assert.equal(spare.control.status(conversationId).canRun, true)
  assert.equal((await spare.read(current)).status, 'synced')
  assert.equal((await spare.read(expiring)).status, 'expired')
  assert.equal((await spare.read(derived)).status, 'revoked')
  const snapshot = spare.host.snapshot(conversationId)!
  assert.ok(snapshot.packets.filter(p => [expiring, derived].includes(p.ref.id)).every(p => !p.body))
})

test('已加密快照内的末条副本损坏时，项目进度和先前导入的条目一起回滚', async t => {
  const { spare, conversationId, current } = await takeover(t, true)
  assert.equal(spare.control.status(conversationId).canRun, false)
  assert.equal(spare.store.get('test.progress', conversationId), undefined)
  assert.equal(spare.copies.read(spare.ctx, current).status, 'unavailable')
  assert.equal(spare.store.get('app.taskCopies', spare.ctx.taskId), undefined)
  await assert.rejects(spare.read(current), UserError)
})
