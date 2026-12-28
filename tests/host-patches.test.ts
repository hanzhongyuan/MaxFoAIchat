import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Workspace, digest } from '../src/app/workspace/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { HostPatches } from '../src/host/patches.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { PatchReview, PatchSelection, TextPatch } from '../src/shared/patches.ts'

const project = 'reports'
const owner = 'owner'
const path = '年度/报告.md'
const base = '\ufeff📘 销量 100\r\n增长 9%\r\n'
const proposed = '\ufeff📘 销量 120\r\n增长 8%\r\n'
const replace = (before: string, replacement: string, text = base): TextPatch => {
  const start = text.indexOf(before)
  return { start, end: start + before.length, before, replacement }
}
const edits = [replace('100', '120'), replace('9', '8')]
const pick = ({ id, version }: PatchReview) => ({ id, version })
const patch = ({ selectionId, version }: PatchSelection, patches = edits) => ({ selectionId, version, patches })

function temporary() {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  return mkdtempDisposableSync(join(root, 'maxfo-patch-'))
}

function fixture(t: TestContext, store = new SqliteStore()) {
  const tmp = temporary()
  const home = realpathSync.native(tmp.path)
  const root = join(home, 'files')
  const file = join(root, path)
  mkdirSync(join(root, '年度'), { recursive: true })
  writeFileSync(file, base)
  t.after(() => { store.close(); tmp.remove() })
  const gate = { directory: root, active: true, authorized: true }
  const host = () => new HostPatches(store, { accountId: owner, workspace: () => gate.directory,
    canRun: () => gate.active, authorize: async () => gate.authorized })
  const adapter = host()
  const ws = new Workspace(store, { ownerId: owner, projectId: project })
  const run = (action: string, input: Input = {}) =>
    adapter.command('patch.' + action, { conversationId: project, ...input }) as Promise<PatchReview>
  const select = () => adapter.command('patch.read', { conversationId: project, path }) as Promise<PatchSelection>
  return { adapter, file, root, gate, run, select, ws, host, home }
}

test('P09 · 原件版本、合并验收、覆盖批准与正式写入逐步核对，重复操作不重新写入', async t => {
  const { file, select, run, ws, host } = fixture(t)
  const selection = await select()
  assert.equal(selection.text, base)
  assert.equal(selection.version, digest(base))
  const review = await run('merge', patch(selection))
  assert.equal(review.status, 'review')
  assert.equal(review.text, proposed)
  assert.equal(review.baseText, base)
  assert.deepEqual(review.patches, edits)
  assert.deepEqual(await run('merge', patch(selection)), review)
  assert.equal(ws.candidates().length, 3)
  const op = pick(review)
  ws.preauthorize({ directory: '年度', type: 'md', operation: 'replace' }, owner)
  await assert.rejects(run('approve', op), /验收/)
  await assert.rejects(run('commit', op), /验收/)
  await assert.rejects(run('accept', { ...op, evidence: '  ' }))
  await assert.rejects(run('accept', { ...op, version: selection.version, evidence: '通过' }))
  assert.equal((await run('accept', { ...op, evidence: '核对销量' })).status, 'accepted')
  await assert.rejects(run('commit', op), /批准/)
  assert.equal((await run('approve', op)).status, 'approved')
  assert.equal((await run('accept', { ...op, evidence: '重新核对两项' })).status, 'accepted')
  await assert.rejects(run('commit', op), /批准/)
  await run('approve', op)
  assert.equal(readFileSync(file, 'utf8'), base)
  const result = await run('commit', op)
  assert.equal(result.status, 'delivered')
  assert.equal(result.evidence, '重新核对两项')
  assert.equal(readFileSync(file, 'utf8'), proposed)
  assert.equal(ws.delivery(result.deliveryId!).backup, 'local')
  writeFileSync(file, '后续人工修改')
  assert.deepEqual(await run('commit', op), result)
  assert.deepEqual(await host().command('patch.latest', { conversationId: project }), result)
  assert.equal(ws.deliveries().length, 1)
  assert.equal(readFileSync(file, 'utf8'), '后续人工修改')
})

test('P09 · 相交和同点插入只保留独立候选，不能从单项或异项目提交', async t => {
  const { select, run, ws, file, host } = fixture(t)
  const selection = await select()
  const alternatives = [replace('100', '99'), replace('10', '20')]
  const conflict = await run('merge', patch(selection, alternatives))
  assert.equal(conflict.status, 'conflict')
  assert.deepEqual(conflict.variants?.map(v => v.text), [base.replace('100', '99'), base.replace('10', '20')])
  const op = pick(conflict)
  await assert.rejects(run('accept', { ...op, evidence: '核对' }), /冲突/)
  await assert.rejects(run('commit', op))
  for (const { id, version } of conflict.variants!) {
    await assert.rejects(run('accept', { id, version, evidence: '单项' }))
    await assert.rejects(run('commit', { id, version }))
  }
  const insertions = [replace('', '甲'), replace('', '乙')]
  const second = await run('merge', patch(selection, insertions))
  assert.equal(second.status, 'conflict')
  assert.deepEqual(await host().command('patch.get', { conversationId: project, ...op }), conflict)
  const history = await host().command('patch.list', { conversationId: project })
  assert.ok(Array.isArray(history))
  assert.deepEqual(history.map(item => item.id), [second.id, conflict.id])
  assert.ok(!JSON.stringify(history).includes('销量'))
  await assert.rejects(run('get', { ...op, conversationId: 'other' }))
  assert.equal(ws.deliveries().length, 0)
  assert.equal(readFileSync(file, 'utf8'), base)
})

test('P09 · 越界路径、非文本、损坏编码、切断换行、伪造前像、误用其他工作流候选一律拒绝', async t => {
  const { file, root, home, run, select, ws } = fixture(t)
  writeFileSync(join(root, '数据.xlsx'), 'Office')
  writeFileSync(join(root, '坏.txt'), Buffer.from([0xff, 0xff]))
  writeFileSync(join(root, '空字节.txt'), '二\0进制')
  writeFileSync(join(root, '大.txt'), Buffer.alloc(512 * 1024 + 1, 'A'))
  writeFileSync(join(home, '外部.txt'), '外部')
  try {
    linkSync(join(home, '外部.txt'), join(root, '硬链接.txt'))
    await assert.rejects(run('read', { path: '硬链接.txt' }), /链接/)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('当前沙箱禁止新建硬链接，此项另在允许硬链接的临时目录中复验')
  }
  for (const path of ['../外部.txt', file, '数据.xlsx', '坏.txt', '空字节.txt', '大.txt', '不存在.md']) {
    await assert.rejects(run('read', { path }))
  }
  const selected = await select()
  const request = patch(selected)
  await assert.rejects(run('merge', { ...request, version: digest('别的原件') }))
  await assert.rejects(run('merge', { ...request, conversationId: 'other' }))
  await assert.rejects(run('merge', { ...request, path: '改名.md' }))
  await assert.rejects(run('merge', { ...request, patches: [edits[0]] }))
  for (const invalid of [replace('\r', ' '), replace('\udcd8', 'a'), { ...edits[1], before: '7' },
    replace('9', '\ud800'), replace('9', '9'), replace('9', 'x'.repeat(512 * 1024))]) {
    await assert.rejects(run('merge', patch(selected, [edits[0], invalid])))
  }
  assert.deepEqual(ws.candidates(), [])
  const arbitrary = ws.propose({ taskId: 'other', authorId: owner, path, content: '不属于合并操作' })
  await assert.rejects(run('accept', { id: arbitrary.id, version: arbitrary.version, evidence: '核对' }))
  await assert.rejects(run('send', { recipient: 'other' }))
  assert.equal(readFileSync(file, 'utf8'), base)
})

test('P09 · 选定后同文换件或交付前人工改写均暂停，保留候选，重验后才能写入', async t => {
  const { run, select, file, ws } = fixture(t)
  const prior = await select()
  renameSync(file, file + '.old')
  writeFileSync(file, base)
  await assert.rejects(run('merge', patch(prior)), /变化/)
  assert.deepEqual(ws.candidates(), [])
  const draft = await run('merge', patch(await select()))
  const op = pick(draft)
  await run('accept', { ...op, evidence: '已复核' })
  await run('approve', op)
  const manual = base + '人工补充\r\n'
  writeFileSync(file, manual)
  const stale = await run('commit', op)
  assert.equal(stale.status, 'stale')
  assert.equal(stale.text, proposed)
  assert.equal(stale.baseText, base)
  assert.equal(ws.candidate(draft.id).approval, undefined)
  assert.equal(ws.candidate(draft.id).acceptance, undefined)
  assert.deepEqual(ws.deliveries(), [])
  assert.equal(readFileSync(file, 'utf8'), manual)
  await assert.rejects(run('commit', op))
  const updated = pick(await run('merge', patch(await select())))
  await assert.rejects(run('commit', updated), /验收/)
  await run('accept', { ...updated, evidence: '核对人工补充与修订' })
  await run('approve', updated)
  await run('commit', updated)
  assert.equal(readFileSync(file, 'utf8'), proposed + '人工补充\r\n')
  assert.equal((await run('get', op)).text, proposed)
})

test('P09 · 调度资格、工作区绑定与批准范围每次核对，撤权和换目录不能发布', async t => {
  const { file, run, select, gate, home, ws, adapter } = fixture(t)
  const op = pick(await run('merge', patch(await select())))
  await run('accept', { ...op, evidence: '本目录已确认' })
  await run('approve', op)
  await assert.rejects(run('commit', { ...op, backup: true }))
  await assert.rejects(run('commit', { ...op, actorId: 'agent' }))
  gate.active = false
  await assert.rejects(run('commit', op), /授权/)
  gate.active = true
  gate.authorized = false
  await assert.rejects(run('get', op), /授权/)
  await assert.rejects(run('commit', op), /授权/)
  gate.authorized = true
  gate.directory = join(home, 'new')
  mkdirSync(join(gate.directory, '年度'), { recursive: true })
  writeFileSync(join(gate.directory, path), base)
  ws.rebind(gate.directory, owner)
  const history = await adapter.command('patch.list', { conversationId: project })
  assert.ok(Array.isArray(history))
  assert.equal(history[0].status, 'stale')
  const result = await run('commit', op)
  assert.equal(result.status, 'stale')
  assert.equal(result.text, proposed)
  assert.equal(readFileSync(file, 'utf8'), base)
  assert.equal(readFileSync(join(gate.directory, path), 'utf8'), base)
  assert.deepEqual(ws.deliveries(), [])
})

test('P09 · 写入成功但回执丢失，重开适配器仅补登记，不能再次写入', async t => {
  class Interrupted extends SqliteStore {
    interrupt = true
    override set<T>(bucket: string, id: string, value: T) {
      if (this.interrupt && bucket.endsWith('.delivery')) throw new Error('receipt interrupted')
      super.set(bucket, id, value)
    }
  }
  const store = new Interrupted()
  const { run, select, file, ws, host } = fixture(t, store)
  const op = pick(await run('merge', patch(await select())))
  await run('accept', { ...op, evidence: '已确认' })
  await run('approve', op)
  assert.equal((await run('commit', op)).status, 'pending')
  assert.equal(readFileSync(file, 'utf8'), proposed)
  const intent = ws.pending()[0]
  assert.ok(intent)
  store.interrupt = false
  await assert.rejects(run('commit', op), /回执/)
  const reopened = host()
  const done = await reopened.command('patch.reconcile', { conversationId: project, ...op }) as PatchReview
  assert.equal(done.deliveryId, intent.id)
  assert.equal(done.status, 'delivered')
  assert.equal(ws.delivery(intent.id).receipt.object, intent.object)
  assert.deepEqual(ws.pending(), [])
  assert.equal(ws.deliveries().length, 1)
})

test('P09 · 临时账户经桌面会话校验项目调度，重登后可复核成果，原稿不进入会话、任务或云备份', async t => {
  const tmp = temporary()
  const home = realpathSync.native(tmp.path)
  const database = new SqliteStore()
  const cloud = createCloud(database, { files: { objectRoot: join(home, 'objects') } })
  const session = new Session(installation(join(home, 'owner'), 'embedded'), cloud)
  t.after(async () => { await session.close(); database.close(); tmp.remove() })
  const user = { username: 'patch-owner', password: randomUUID() }
  const registered = await session.call('register', user)
  const workspace = registered.data.settings!.workspace
  const name = '材料.txt'
  const target = join(workspace, name)
  writeFileSync(target, base)
  const agent = await session.call('agent.create', { requestId: randomUUID(), name: '报告员', role: '撰写摘要' })
  const agentId = agent.data.agents[0].id
  await assert.rejects(session.call('patch.read', { conversationId: agent.data.activeId, path: name }))
  const created = await session.call('create', { requestId: randomUUID(), title: '年度情况', kind: 'project',
    goal: '整理公开摘要', agentIds: [agentId] })
  const conversationId = created.data.activeId!
  const call = (action: string, data: Input = {}) =>
    session.call(action, { requestId: randomUUID(), conversationId, ...data })
  await call('send', { text: '准备公开摘要', agentId })
  const selection = (await call('patch.read', { path: name })).result as PatchSelection
  assert.equal(selection.text, base)
  const draft = (await call('patch.merge', patch(selection))).result as PatchReview
  const op = pick(draft)
  await assert.rejects(call('patch.commit', op), /验收/)
  await call('patch.accept', { ...op, evidence: '复核两项修改' })
  await call('patch.approve', op)
  await call('control.pause')
  await assert.rejects(call('patch.commit', op))
  assert.equal(readFileSync(target, 'utf8'), base)
  await call('control.resume')
  const response = await call('patch.commit', op)
  assert.equal((response.result as PatchReview).status, 'delivered')
  assert.equal(readFileSync(target, 'utf8'), proposed)
  assert.ok(!JSON.stringify(response.data).includes('销量'))
  assert.ok(!response.data.projects[0].tasks.some(task => task.status === 'delivered'))
  assert.deepEqual((await session.call('backup.list', {})).result, [])
  await session.call('logout', {})
  await assert.rejects(call('patch.get', op))
  await session.call('login', user)
  assert.deepEqual((await call('patch.get', op)).result, response.result)
})
