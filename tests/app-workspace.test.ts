import assert from 'node:assert/strict'
import {
  existsSync, linkSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { Workspace, WorkspaceError, digest, patchText, safePath,
  type RestoreItem, type WorkspaceOptions } from '../src/app/workspace/index.ts'

const owner = 'owner'
const projectId = 'annual'

function fixture(t: TestContext, options?: Partial<WorkspaceOptions>) {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'maxfo-workspace-'))
  t.after(() => directory.remove())
  const store = new SqliteStore()
  t.after(() => store.close())
  const ws = new Workspace(store, { ownerId: owner, projectId, ...options })
  const physical = realpathSync.native(directory.path)
  const root = join(physical, 'official')
  mkdirSync(root)
  ws.bind(root, owner)
  const propose = (path: string, content: string | null, taskId = 'task') =>
    ws.propose({ path, content, taskId, authorId: owner })
  const accepted = (id: string) => {
    ws.accept(id, owner, '数据与来源一致')
    ws.approve(id, owner)
  }
  return { store, directory: physical, ws, root, propose, accepted }
}

function code(code: string) {
  return (error: unknown) => error instanceof WorkspaceError && error.code === code
}

test('P09 / T72 合并需共同前像，预授权不跳过验收，真人抢先改动使原验收失效', t => {
  const { ws, root } = fixture(t)
  const path = '年报.md'
  const base = '销售额 100\r\n同比 9%\r\n'
  writeFileSync(join(root, path), base)
  const one = ws.patch({ taskId: 'sales', authorId: owner, path,
    patches: [{ start: 4, end: 7, before: '100', replacement: '120' }] })
  const two = ws.patch({ taskId: 'growth', authorId: owner, path,
    patches: [{ start: 12, end: 13, before: '9', replacement: '8' }] })
  const merged = ws.merge([one.id, two.id], owner, 'full')
  assert.equal(ws.preview(merged.id).toString(), '销售额 120\r\n同比 8%\r\n')
  assert.equal(ws.read(path, 'sales').toString(), '销售额 120\r\n同比 9%\r\n')
  assert.equal(ws.read(path).toString(), base)
  ws.preauthorize({ directory: '.', type: 'md', operation: 'replace' }, owner)
  assert.throws(() => ws.commit(merged.id, owner), code('acceptance'))
  ws.accept(merged.id, owner, '已核对口径')
  writeFileSync(join(root, path), '群主修改')
  assert.throws(() => ws.commit(merged.id, owner), code('baseline'))
  assert.equal(ws.read(path).toString(), '群主修改')
  assert.equal(ws.preview(merged.id).toString(), '销售额 120\r\n同比 8%\r\n')
  assert.equal(ws.deliveries().length, 0)
  const latest = ws.propose({ taskId: 'full', authorId: owner, path, content: '已复核的修订' })
  ws.accept(latest.id, owner, '复核通过')
  const delivered = ws.commit(latest.id, owner)
  assert.ok(delivered.grantId)
  assert.equal(ws.read(path).toString(), '已复核的修订')
  assert.deepEqual(readdirSync(root), [path])
})

test('P09 无定位证据的工作簿、交叠区间、同点插入和损坏编码均不自动合并', t => {
  const { ws, root } = fixture(t)
  const path = '报告.xlsx'
  writeFileSync(join(root, path), 'original')
  const both = [1, 2].map(i => ws.propose({ taskId: String(i), authorId: owner,
    path, content: Buffer.from([0x50, 0x4b, i]) }))
  assert.throws(() => ws.merge(both.map(c => c.id), owner), code('merge'))
  assert.equal(ws.candidates().length, 2)
  assert.equal(ws.read(path).toString(), 'original')
  const edit = { start: 0, end: 2, before: 'ab', replacement: 'AB' }
  const insert = { start: 0, end: 0, before: '', replacement: 'A' }
  for (const p of [edit, insert]) {
    assert.throws(() => patchText('a.txt', Buffer.from('ab'), [p, p]), code('overlap'))
  }
  assert.throws(() => patchText(path, Buffer.from('ab'), [edit]), code('format'))
  assert.throws(() => patchText('a.txt', Buffer.from([0xff]), [insert]), code('format'))
  assert.throws(() => patchText('a.txt', Buffer.from('a\r\n'), [{ ...insert, start: 2, end: 2 }]), code('patch'))
})

test('P10 预览、未决专业意见及预授权均不能替代整体验收', t => {
  let complete = false
  const { ws, propose, root } = fixture(t, { check: () => complete ? [] : ['缺英文版'] })
  const c = propose('双语.md', '120\n100')
  ws.preauthorize({ directory: '', type: 'md', operation: 'create' }, owner)
  assert.throws(() => ws.accept(c.id, owner, '只有中文'), code('checks'))
  complete = true
  ws.dispute(c.id, owner, '中英文金额不符')
  assert.equal(ws.preview(c.id).toString(), '120\n100')
  assert.throws(() => ws.accept(c.id, owner, '临近交期'), code('dispute'))
  assert.throws(() => ws.resolve(c.id, 'agent', '我判断', '120\n120'), code('access'))
  assert.throws(() => ws.commit(c.id, owner), code('acceptance'))
  assert.equal(readdirSync(root).length, 0)
  const next = ws.resolve(c.id, owner, '以修订表为准', '120\n120')
  assert.throws(() => ws.commit(next.id, owner), code('acceptance'))
  ws.accept(next.id, owner, '全部核对')
  assert.equal(ws.commit(next.id, owner).version, digest('120\n120'))
})

test('P19 修订不继承一次审批、备份和外发，迟到回执不再补发', async t => {
  const { ws, propose, accepted } = fixture(t)
  const c = propose('a.txt', '旧版')
  accepted(c.id)
  const d = ws.commit(c.id, owner, { backup: true })
  assert.equal(d.backup, 'queued')
  assert.deepEqual(ws.commit(c.id, owner), ws.delivery(d.id))
  const next = ws.propose({ taskId: 'fix', authorId: owner, path: c.path,
    revisionOf: d.id, reason: '错别字', content: '新版' })
  ws.accept(next.id, owner, '通过')
  assert.throws(() => ws.commit(next.id, owner), code('approval'))
  ws.approve(next.id, owner)
  const revised = ws.commit(next.id, owner)
  assert.equal(revised.backup, 'local')
  assert.equal(revised.revisionOf, d.id)
  assert.equal(ws.history(d.id).toString(), '旧版')
  assert.equal(ws.read(c.path).toString(), '新版')
  const intent = ws.approveSend(d.id, owner, '甲', 'request-once')
  assert.equal(ws.approveSend(d.id, owner, '甲', 'request-once').id, intent.id)
  assert.throws(() => ws.approveSend(d.id, owner, '乙', 'request-once'), code('send'))
  assert.throws(() => ws.approveSend(revised.id, owner, '甲', 'request-once'), code('send'))
  let attempts = 0
  await assert.rejects(ws.send(intent.id, owner, async ({ recipient }, content) => {
    attempts++
    assert.equal(content.toString(), '旧版')
    assert.equal(recipient, '甲')
    throw new Error('transport disconnected')
  }), /disconnected/)
  assert.equal((await ws.send(intent.id, owner, async () => String(++attempts))).status, 'unknown')
  assert.equal(ws.recordReceipt(intent.id, owner, 'receipt').status, 'sent')
  assert.equal((await ws.send(intent.id, owner, async () => String(++attempts))).receipt, 'receipt')
  assert.equal(attempts, 1)
})

test('P34 同路径新介质无法继承绑定、自动批准或备份，原盘回来后可继续', async t => {
  const { ws, root, propose, directory } = fixture(t)
  ws.preauthorize({ directory: '', operation: 'create', type: 'txt' }, owner)
  const c = propose('old.txt', '正式版')
  ws.accept(c.id, owner, '通过')
  const d = ws.commit(c.id, owner, { backup: true })
  const newFile = propose('new.txt', '另一份')
  ws.accept(newFile.id, owner, '通过')
  const unplugged = join(directory, 'unplugged')
  renameSync(root, unplugged)
  mkdirSync(root)
  assert.throws(() => ws.bind(root, owner), code('root-changed'))
  assert.throws(() => ws.commit(newFile.id, owner), code('root-changed'))
  let calls = 0
  await assert.rejects(ws.backup(d.id, owner, { put: async () => String(++calls),
    get: async () => Buffer.alloc(0) }), code('root-changed'))
  assert.equal(calls, 0)
  assert.deepEqual(readdirSync(root), [])
  renameSync(root, join(directory, 'empty'))
  renameSync(unplugged, root)
  assert.equal(ws.commit(newFile.id, owner).path, 'new.txt')
})

test('两次请求备份仅释放一次传输，同步核对后才标记已核验', async t => {
  const { ws, propose, accepted } = fixture(t)
  const c = propose('report.md', '内容')
  accepted(c.id)
  const delivery = ws.commit(c.id, owner)
  let attempts = 0
  const port = {
    put: async () => 'tx' + ++attempts,
    get: async () => {
      assert.equal(ws.delivery(delivery.id).backup, 'uploading')
      return Buffer.from('内容')
    },
  }
  await assert.rejects(ws.backup(delivery.id, owner, port), code('backup'))
  ws.requestBackup(delivery.id, owner)
  const both = await Promise.all([ws.backup(delivery.id, owner, port), ws.backup(delivery.id, owner, port)])
  assert.equal(attempts, 1)
  assert.equal(both[0].backup, 'verified')
  assert.equal(both[1].backupReceipt, 'tx1')
})

test('P18 备份固定正式版本，换机恢复校验来源并保留缺件信息', async t => {
  const { ws, root, accepted, propose } = fixture(t)
  const c = propose('中文.txt', '中文稿')
  accepted(c.id)
  const d = ws.commit(c.id, owner, { backup: true })
  writeFileSync(join(root, c.path), '同名的其他文件')
  let uploads = 0
  const put = async (_: unknown, bytes: Buffer) => {
    uploads++
    assert.equal(bytes.toString(), '中文稿')
    return 'opaque-reference'
  }
  await assert.rejects(ws.backup(d.id, owner, { put, get: async () => Buffer.from('损坏') }), code('integrity'))
  assert.equal(ws.delivery(d.id).backup, 'retry')
  assert.equal((await ws.backup(d.id, owner, { put, get: async () => Buffer.from('中文稿') })).backup, 'verified')
  assert.equal(uploads, 1)
  const target = fixture(t)
  const file = (id: string, path: string, content: string, source: RestoreItem['source']) =>
    ({ id, path, version: digest(content), bytes: Buffer.byteLength(content), source })
  const list = [file(d.id, c.path, '中文稿', 'backup'), file('en', '英文.txt', 'English', 'attachment'),
    file('raw', '原表.xlsx', 'source', 'original')]
  const restored = target.ws.restore(list, owner, ({ id }) =>
    id === 'raw' ? undefined : Buffer.from(id === d.id ? '中文稿' : 'English'))
  assert.deepEqual(restored.map(item => item.status), ['restored', 'restored', 'missing'])
  assert.equal(target.ws.read('中文.txt').toString(), '中文稿')
  assert.equal(target.ws.read('英文.txt').toString(), 'English')
  assert.equal(target.ws.deliveries().length, 0)
})

test('恢复前两侧冲突都隔离，改名后若被占用则保留新文件，成功项重放不重建', t => {
  const { ws, root } = fixture(t)
  const items: RestoreItem[] = ['A.xlsx', 'a.xlsx', '说明.pdf', 'nested', 'nested/test.pdf'].map((path, i) =>
    ({ id: String(i), path, source: 'backup', version: digest(String(i)), bytes: 1 }))
  const a = ws.restore(items, owner, item => Buffer.from(item.id))
  assert.deepEqual(a.map(v => v.status), ['conflict', 'conflict', 'restored', 'conflict', 'conflict'])
  assert.deepEqual(readdirSync(root), ['说明.pdf'])
  items[0].destination = 'new.xlsx'
  const b = ws.restore(items.slice(0, 3), owner, item => {
    if (item.id === '0') writeFileSync(join(root, 'new.xlsx'), '另一程序')
    assert.notEqual(item.id, '2')
    return Buffer.from(item.id)
  })
  assert.deepEqual(b.map(v => v.status), ['conflict', 'restored', 'restored'])
  assert.equal(ws.read('new.xlsx').toString(), '另一程序')
})

test('工作项删除标记不回读正式版，提交前核对来源和用户授权，不能在可回滚事务内交付', t => {
  let allowed = true
  const { ws, root, propose, accepted, store } = fixture(t, { authorize: () => allowed })
  writeFileSync(join(root, 'a.txt'), '原件')
  const tombstone = propose('a.txt', null)
  assert.throws(() => ws.read('a.txt', 'task'), code('deleted'))
  assert.equal(ws.read('a.txt', 'other').toString(), '原件')
  const c = ws.propose({ taskId: 'report', path: 'new.md', content: '正文', authorId: owner,
    sources: [{ path: 'a.txt', version: digest('原件') }] })
  accepted(c.id)
  assert.throws(() => store.transaction(() => ws.commit(c.id, owner)), code('transaction'))
  allowed = false
  assert.throws(() => ws.commit(c.id, owner), code('access'))
  allowed = true
  accepted(tombstone.id)
  ws.commit(tombstone.id, owner)
  assert.throws(() => ws.commit(c.id, owner), code('source'))
  assert.equal(existsSync(join(root, 'new.md')), false)
})

test('拒绝越界、别名、硬链接、目录联接和跨项目引用', t => {
  const { ws, root, propose, directory, store } = fixture(t)
  for (const unsafe of ['../x', 'a\\..\\x', 'con.TXT', 'x:other', '\\\\server\\x', 'a.lnk',
    '/tmp/x', 'a./b', 'nul', 'COM1.txt', '.', '..', '', 'file ']) {
    assert.throws(() => safePath(unsafe), code('path'))
  }
  const outside = join(directory, 'outside.txt')
  writeFileSync(outside, '外部')
  linkSync(outside, join(root, 'alias.txt'))
  assert.throws(() => ws.read('alias.txt'), code('link'))
  assert.throws(() => propose('alias.txt', '拒绝'), code('link'))
  const elsewhere = join(directory, 'other-group')
  mkdirSync(elsewhere)
  try {
    symlinkSync(elsewhere, join(root, 'escape'), 'junction')
    assert.throws(() => propose('escape/outside.txt', '拒绝'), code('directory'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    t.diagnostic('受限环境禁止新建目录联接，此项另在允许联接的本地环境复验')
  }
  const c = propose('allowed.txt', '允许')
  const other = new Workspace(store, { ownerId: owner, projectId: 'other' })
  assert.throws(() => other.preview(c.id), code('candidate'))
  assert.throws(() => ws.preview(c.id, 'stranger'), code('access'))
  assert.equal(readFileSync(outside, 'utf8'), '外部')
})

test('Q-05 隔离工具只见清单内当前候选，不复制删除项，回收后只导入候选', t => {
  const { ws, root, directory, propose } = fixture(t)
  writeFileSync(join(root, 'a.txt'), 'a')
  writeFileSync(join(root, 'b.txt'), 'b')
  writeFileSync(join(root, 'c.txt'), 'c')
  writeFileSync(join(root, 'private.txt'), '不应复制')
  const updated = propose('a.txt', 'updated')
  const removed = propose('b.txt', null)
  const manifest = { taskId: 'task', actorId: owner, scratch: directory, inputs: [
    { path: 'a.txt', version: updated.version },
    { path: 'b.txt', version: removed.version },
    { path: 'c.txt', version: digest('c') },
  ] }
  assert.throws(() => ws.prepareInputs({ ...manifest, maxFiles: 2 }), code('limit'))
  assert.throws(() => ws.prepareInputs({ ...manifest, maxBytes: 3 }), code('limit'))
  assert.throws(() => ws.prepareInputs({ ...manifest, scratch: root }), code('directory'))
  const view = ws.prepareInputs(manifest)
  assert.deepEqual(readdirSync(view.inputDirectory).sort(), ['a.txt', 'c.txt'])
  assert.equal(readFileSync(join(view.inputDirectory, 'a.txt'), 'utf8'), 'updated')
  assert.equal(view.copied, 2)
  assert.equal(view.bytes, 8)
  writeFileSync(join(view.outputDirectory, 'a.txt'), 'updated again')
  assert.throws(() => view.finish({ reaped: false, exitCode: 0 }), code('pending'))
  assert.ok(existsSync(view.inputDirectory))
  const results = view.finish({ reaped: true, exitCode: 0, outputs: [
    { path: 'a.txt', expectedVersion: updated.version, version: digest('updated again') },
  ] })
  assert.equal(results.length, 1)
  assert.equal(ws.read('a.txt', 'task').toString(), 'updated again')
  assert.equal(ws.read('a.txt').toString(), 'a')
  assert.equal(existsSync(view.inputDirectory), false)
})

test('工具返回时输入版本过期，拒绝整批输出，回收独立目录', t => {
  const { ws, root, directory } = fixture(t)
  writeFileSync(join(root, 'a.txt'), 'a')
  const view = ws.prepareInputs({ taskId: 'run', actorId: owner, scratch: directory,
    inputs: [{ path: 'a.txt', version: digest('a') }] })
  writeFileSync(join(view.outputDirectory, 'b.txt'), 'b')
  writeFileSync(join(root, 'a.txt'), 'changed')
  assert.throws(() => view.finish({ reaped: true, exitCode: 0, outputs: [
    { path: 'b.txt', version: digest('b'), expectedVersion: null },
  ] }), code('source'))
  assert.deepEqual(ws.candidates(), [])
  assert.equal(existsSync(view.inputDirectory), false)
})

test('多文件提交部分成功后逐项续接，原清单和授权均要重验', t => {
  let pause = true
  const { ws, propose, accepted, root } = fixture(t, {
    authorize: req => !(req.action === 'commit' && req.path === 'b.md' && pause && existsSync(join(root, 'a.md'))),
  })
  const a = propose('a.md', '甲')
  const b = propose('b.md', '乙')
  accepted(a.id)
  accepted(b.id)
  const batch = ws.commitBatch('both', [a.id, b.id], owner)
  assert.equal(batch.status, 'partial')
  assert.equal(batch.files[1].error, 'access')
  assert.equal(ws.deliveries().length, 1)
  assert.deepEqual(readdirSync(root), ['a.md'])
  pause = false
  assert.throws(() => ws.commitBatch('both', [b.id], owner), code('batch'))
  const completed = ws.commitBatch('both', [a.id, b.id], owner)
  assert.equal(completed.status, 'complete')
  assert.equal(completed.files[0].deliveryId, batch.files[0].deliveryId)
  assert.equal(ws.deliveries().length, 2)
  assert.equal(ws.read('b.md').toString(), '乙')
})

test('输出写入后丢失回执，真实 SQLite 重启后核对文件身份，同文替换不能冒充成功', t => {
  class Interrupted extends SqliteStore {
    override set<T>(bucket: string, id: string, value: T) {
      if (bucket.endsWith('.delivery')) throw new Error('receipt interrupted')
      super.set(bucket, id, value)
    }
  }
  const temporary = mkdtempDisposableSync(join(tmpdir(), 'maxfo-witness-'))
  const directory = realpathSync.native(temporary.path)
  const root = join(directory, 'official')
  mkdirSync(root)
  const file = join(directory, 'receipt.sqlite')
  const original = new Interrupted(file)
  let active: SqliteStore = original
  t.after(() => {
    active.close()
    temporary.remove()
  })
  const ws = new Workspace(original, { ownerId: owner, projectId })
  ws.bind(root, owner)
  const ids = ['first.md', 'second.md'].map(path => {
    const candidate = ws.propose({ path, content: 'content', authorId: owner, taskId: 'task' })
    ws.accept(candidate.id, owner, '核对通过')
    ws.approve(candidate.id, owner)
    assert.throws(() => ws.commit(candidate.id, owner), code('pending'))
    return candidate.id
  })
  assert.equal(ws.pending().length, 2)
  original.close()
  renameSync(join(root, 'second.md'), join(root, 'moved.md'))
  writeFileSync(join(root, 'second.md'), 'content')
  const reopened = new SqliteStore(file)
  active = reopened
  const fresh = new Workspace(reopened, { ownerId: owner, projectId })
  const result = fresh.reconcile(ids[0], owner)
  assert.equal(fresh.commit(ids[0], owner).id, result.id)
  assert.throws(() => fresh.reconcile(ids[1], owner), code('pending'))
  assert.equal(fresh.pending().length, 1)
  assert.equal(fresh.deliveries().length, 1)
})

test('预授权仅覆盖获批的目录、类型和创建操作，不接受候选自报的类型', t => {
  const { ws, root } = fixture(t)
  const grant = ws.preauthorize({ directory: '', type: 'md', operation: 'create' }, owner)
  mkdirSync(join(root, 'unrelated'))
  for (const path of ['a.bin', 'unrelated/a.md']) {
    const c = ws.propose({ path, taskId: 't', type: 'md', authorId: owner, content: '草稿' })
    ws.accept(c.id, owner, '已验收')
    assert.throws(() => ws.commit(c.id, owner), code('approval'))
  }
  ws.revoke(grant.id, owner)
  const c = ws.propose({ path: 'a.md', taskId: 't', authorId: owner, content: '草稿' })
  ws.accept(c.id, owner, '已验收')
  assert.throws(() => ws.commit(c.id, owner), code('approval'))
  assert.deepEqual(readdirSync(root), ['unrelated'])
})

test('替换中断后仅群主可显式恢复原版，保留后来出现的同名文件并使旧批准失效', t => {
  class Interrupted extends SqliteStore {
    override set<T>(bucket: string, id: string, value: T) {
      if (bucket.endsWith('.delivery')) throw new Error('receipt interrupted')
      super.set(bucket, id, value)
    }
  }
  const { root } = fixture(t)
  const store = new Interrupted()
  t.after(() => store.close())
  const ws = new Workspace(store, { ownerId: owner, projectId })
  ws.bind(root, owner)
  const path = join(root, 'draft.md')
  writeFileSync(path, '原版')
  const c = ws.propose({ taskId: 'sale', authorId: owner, content: '新版', path: 'draft.md' })
  ws.accept(c.id, owner, '通过')
  ws.approve(c.id, owner)
  assert.throws(() => ws.commit(c.id, owner), code('pending'))
  const [{ id }] = ws.pending()
  renameSync(path, join(root, 'retained.md'))
  writeFileSync(path, '第三方版本')
  assert.throws(() => ws.restoreOriginal(c.id, id, owner), code('conflict'))
  assert.equal(readFileSync(path, 'utf8'), '第三方版本')
  renameSync(path, join(root, 'human.md'))
  assert.throws(() => ws.restoreOriginal(c.id, id, 'other'), code('access'))
  assert.throws(() => ws.restoreOriginal(c.id, 'other-id', owner), code('pending'))
  ws.restoreOriginal(c.id, id, owner)
  assert.equal(ws.read('draft.md', 'sale').toString(), '原版')
  assert.equal(ws.preview(c.id).toString(), '新版')
  assert.equal(ws.pending().length, 0)
  assert.throws(() => ws.commit(c.id, owner), code('acceptance'))
  assert.deepEqual(ws.deliveries(), [])
})
