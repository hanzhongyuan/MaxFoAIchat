import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { hash, type AutomationOptions, type Detail } from '../src/app/automation/contracts.ts'
import { deliver, reconcile } from '../src/app/automation/delivery.ts'
import { deliveryGrant, preauthorizeDelivery, revokeDelivery } from '../src/app/automation/delivery-grant.ts'
import type { ProjectTask } from '../src/app/projects/index.ts'
import { digest, Workspace, type WriteIntent } from '../src/app/workspace/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const owner = 'owner'
const channel = 'monthly'
const taskId = 'sales'
const version = 'v1'
const doc = { text: '月报正文', digest: digest('月报正文'), version, at: 1, runId: 'draft' }
const task: ProjectTask = {
  id: taskId, planId: 'plan', assigneeId: 'writer', dispatcherId: owner, title: '月报', dependsOn: [],
  criteria: '核对', materials: [], formal: true, status: 'accepted', blockers: [], attempt: 1,
  previousAssignees: [], priorSubmissions: [], lastActivity: 1,
  submission: { version, evidence: '已提交', result: 'draft' },
  accepted: { version, reviewerId: owner, evidence: '已核对' },
}
const input = { conversationId: channel, requestId: 'publish', taskId, version }
const filename = '报告-' + hash([channel, taskId, version]).slice(0, 12) + '.md'

class InterruptedStore extends SqliteStore {
  installing?: (intent: WriteIntent) => void
  failReceipt = false
  override set<T>(bucket: string, key: string, value: T) {
    super.set(bucket, key, value)
    if (bucket.endsWith('.intent') && (value as WriteIntent).phase === 'installing' && this.installing) {
      const hook = this.installing
      this.installing = undefined
      hook(value as WriteIntent)
    }
    if (bucket.endsWith('.delivery') && this.failReceipt) throw new Error('交付回执中断')
  }
}

function fixture(t: TestContext) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-directory-'))
  const base = realpathSync.native(temp.path)
  const workspace = join(base, 'workspace')
  const directory = '成果/核定'
  const folder = join(workspace, directory)
  const database = join(base, 'delivery.sqlite')
  mkdirSync(folder, { recursive: true })
  const store = new InterruptedStore(database)
  t.after(() => {
    store.close()
    temp.remove()
  })
  const ws = new Workspace(store, { ownerId: owner, projectId: channel })
  const options: AutomationOptions = { workspace, accountId: owner, post: async () => {}, generate: async () => doc.text }
  const setup = { conversationId: channel, requestId: 'allow', workspace, directory, type: 'md',
    operation: 'create', confirmed: true }
  const grant = () => deliveryGrant(store, options, channel)
  const enable = (path = directory) => {
    preauthorizeDelivery(store, options, channel, { ...setup, directory: path })
    return grant()!.id
  }
  const revoke = (deliveryGrantId: string) => revokeDelivery(store, options, channel, {
    conversationId: channel, requestId: 'revoke', deliveryGrantId,
  })
  const publish = (id: string) => deliver(store, options, channel, task, doc, { history: [] }, input,
    detail => store.set('test', 'detail', detail), id)
  return { base, database, workspace, folder, directory, store, ws, options, setup, grant, enable, revoke, publish }
}

test('目录授权仅接受群主明确确认的现有相对目录、文本格式和新建操作', t => {
  const f = fixture(t)
  assert.equal(f.grant(), undefined)
  for (const bad of [
    { confirmed: false }, { confirmed: 1 }, { conversationId: 'other' }, { workspace: f.base },
    { directory: '' }, { directory: ' ' }, { directory: '../越界' }, { directory: f.folder },
    { directory: '不存在' }, { type: 'exe' }, { type: '*' }, { operation: 'replace' }, { operation: 'delete' },
    { backup: false }, { recipient: 'other' }, { filename: '备份.md' }, { actorId: owner },
  ]) {
    assert.throws(() => preauthorizeDelivery(f.store, f.options, channel, { ...f.setup, ...bad }))
  }
  assert.equal(f.ws.binding(), undefined)
  assert.deepEqual(f.ws.grants(owner), [])
  assert.deepEqual(readdirSync(f.workspace), ['成果'])
  const id = f.enable('成果\\核定')
  assert.deepEqual(f.grant(), { id, directory: f.directory, operation: 'create', type: 'md', available: true })
  assert.throws(() => f.enable('.'), /撤销/)
  assert.throws(() => f.ws.grants('member'), /授权/)
  assert.throws(() => f.ws.revoke(id, 'member'), /授权/)
  assert.equal(deliveryGrant(f.store, { ...f.options, accountId: 'member' }, channel), undefined)
  assert.throws(() => f.revoke('other-grant'), /已变化/)
  assert.equal(f.grant()?.id, id)
})

test('同目录两群及同群重叠授权互不替代，明确指定的编号贯穿提交与回执重放', t => {
  const f = fixture(t)
  const ws = f.ws
  const first = f.enable()
  const propose = (target: Workspace, path: string) => {
    const c = target.propose({ taskId, authorId: owner, content: doc.text, path })
    target.accept(c.id, owner, '已核对')
    return c.id
  }
  const candidate = propose(ws, f.directory + '/同名.md')
  assert.throws(() => ws.commit(candidate, owner), /批准/)
  assert.throws(() => ws.commitBatch('batch', [candidate], owner), /批准/)
  assert.equal(deliveryGrant(f.store, f.options, 'other'), undefined)
  const other = new Workspace(f.store, { ownerId: owner, projectId: 'other' })
  preauthorizeDelivery(f.store, f.options, 'other', { ...f.setup, conversationId: 'other' })
  const second = deliveryGrant(f.store, f.options, 'other')!.id
  const foreign = propose(other, f.directory + '/同名.md')
  assert.throws(() => other.commit(foreign, owner, { grantId: first }), /批准/)
  assert.throws(() => ws.commit(candidate, owner, { grantId: second }), /批准/)
  const extra = ws.preauthorize({ directory: f.directory, type: 'md', operation: 'create' }, owner)
  const result = ws.commit(candidate, owner, { grantId: extra.id })
  assert.equal(result.grantId, extra.id)
  assert.throws(() => ws.commit(candidate, owner, { grantId: first }), /不同的授权/)
  assert.equal(ws.commit(candidate, owner, { grantId: extra.id }).id, result.id)
  assert.throws(() => other.commit(foreign, owner, { grantId: second }), /基线/)
  f.revoke(first)
  const another = propose(ws, f.directory + '/另一份.md')
  ws.approve(another, owner)
  assert.throws(() => ws.commit(another, owner, { grantId: first }), /批准/)
  assert.deepEqual(readdirSync(f.folder), ['同名.md'])
  assert.deepEqual(other.deliveries(), [])
})

test('即使显式提供授权编号，也不能写入子目录、另存别的类型、覆盖或删除', t => {
  const f = fixture(t)
  const grantId = f.enable()
  mkdirSync(join(f.folder, '下级'))
  writeFileSync(join(f.folder, '原件.md'), '原件')
  for (const [path, content] of [['下级/x.md', '草稿'], ['x.txt', '正文'], ['原件.md', '替换'], ['原件.md', null]] as const) {
    const candidate = f.ws.propose({ taskId, authorId: owner, type: 'md', path: f.directory + '/' + path, content })
    f.ws.accept(candidate.id, owner, '核对')
    assert.throws(() => f.ws.commit(candidate.id, owner, { grantId }), /批准/)
  }
  assert.deepEqual(f.ws.deliveries(), [])
  assert.equal(readFileSync(join(f.folder, '原件.md'), 'utf8'), '原件')
  assert.deepEqual(readdirSync(join(f.folder, '下级')), [])
})

test('自动交付只认当前群主已验收的版本，即使正式文件后来被移走也不重复写入', t => {
  const f = fixture(t)
  const id = f.enable()
  const attempt = (change: Partial<ProjectTask>, extra = {}) =>
    deliver(f.store, f.options, channel, { ...task, ...change }, doc, { history: [] }, { ...input, ...extra },
      () => assert.fail('不应建立新写入意图'), id)
  for (const change of [
    { accepted: undefined }, { accepted: { ...task.accepted!, reviewerId: 'other' } },
    { blockers: ['专业分歧待复核'] }, { deliveryReceipt: 'previous' },
  ]) assert.throws(() => attempt(change), /验收|交付/)
  for (const extra of [{ filename: '额外.md' }, { backup: true }, { taskId: 'other' }, { version: 'v2' }]) {
    assert.throws(() => attempt({}, extra), /自动交付|候选版本/)
  }
  assert.deepEqual(f.ws.candidates(), [])
  const result = f.publish(id)
  assert.equal(result.grantId, id)
  assert.equal(result.backup, 'local')
  renameSync(join(f.folder, filename), join(f.folder, '已归档.md'))
  assert.throws(() => attempt({}, { requestId: 'repeat' }), /交付记录/)
  assert.deepEqual(readdirSync(f.folder), ['已归档.md'])
  assert.equal(f.ws.deliveries().length, 1)
})

test('P34 · 替换同名子目录或根目录时暂停，找回原目录可复核，移除介质仍可撤销', t => {
  const f = fixture(t)
  const id = f.enable()
  for (const current of [f.folder, f.workspace]) {
    const old = current + '-原'
    renameSync(current, old)
    mkdirSync(f.folder, { recursive: true })
    assert.equal(f.grant()?.available, false)
    assert.throws(() => f.publish(id), /授权已变化/)
    assert.deepEqual(f.ws.candidates(), [])
    assert.deepEqual(readdirSync(f.folder), [])
    renameSync(current, current + '-替代')
    renameSync(old, current)
    assert.equal(f.grant()?.available, true)
  }
  renameSync(f.workspace, f.workspace + '-离线')
  assert.equal(f.grant()?.available, false)
  f.revoke(id)
  assert.equal(f.grant(), undefined)
  assert.deepEqual(f.ws.grants(owner), [])
})

for (const change of ['撤销再授权', '同名文件占位']) {
  test('P34 · 登记安装意图后' + change + '，不回退到其他授权，保留原件', t => {
    const f = fixture(t)
    const id = f.enable()
    const target = join(f.folder, filename)
    f.store.installing = intent => {
      assert.equal(intent.grantId, id)
      if (change === '同名文件占位') writeFileSync(target, '手写稿', { flag: 'wx' })
      else {
        const other = new SqliteStore(f.database)
        try {
          revokeDelivery(other, f.options, channel, { conversationId: channel, requestId: 'stop', deliveryGrantId: id })
          preauthorizeDelivery(other, f.options, channel, { ...f.setup, requestId: 'again' })
        } finally { other.close() }
      }
    }
    assert.throws(() => f.publish(id), /批准|基线/)
    assert.equal(f.store.installing, undefined)
    assert.deepEqual(f.ws.pending(), [])
    assert.deepEqual(f.ws.deliveries(), [])
    assert.equal(f.store.get<Detail>('test', 'detail')!.pending, undefined)
    if (change === '同名文件占位') {
      assert.equal(readFileSync(target, 'utf8'), '手写稿')
      assert.deepEqual(readdirSync(f.folder), [filename])
    } else {
      assert.ok(f.grant()?.available)
      assert.notEqual(f.grant()?.id, id)
      assert.deepEqual(readdirSync(f.folder), [])
    }
  })
}

test('P34 · 落盘后工作区回执中断，重启和撤权后只能按原授权核实已写文件', t => {
  const f = fixture(t)
  const id = f.enable('.')
  f.store.failReceipt = true
  assert.throws(() => f.publish(id), /交付需要核对/)
  const [intent] = f.ws.pending()
  assert.equal(intent.grantId, id)
  assert.equal(intent.backup, false)
  const target = join(f.workspace, filename)
  assert.equal(readFileSync(target, 'utf8'), doc.text)
  f.store.close()
  const store = new SqliteStore(f.database)
  try {
    const ws = new Workspace(store, { ownerId: owner, projectId: channel })
    const detail = store.get<Detail>('test', 'detail')!
    assert.equal(detail.pending?.candidateId, intent.candidateId)
    revokeDelivery(store, f.options, channel, { conversationId: channel, requestId: 'revoke', deliveryGrantId: id })
    const next = ws.preauthorize({ directory: '.', operation: 'create', type: 'md' }, owner)
    assert.throws(() => ws.commit(intent.candidateId, owner, { grantId: next.id }), /不同的授权/)
    const verify = () => reconcile(store, f.options, channel, task, doc, detail, () => assert.fail('不能清除原操作'))
    renameSync(target, target + '.old')
    writeFileSync(target, doc.text, { flag: 'wx' })
    assert.throws(verify, /确认文件/)
    renameSync(target, target + '.new')
    renameSync(target + '.old', target)
    const result = verify()
    assert.equal(result.grantId, id)
    assert.equal(result.id, intent.id)
    assert.equal(result.backup, 'local')
    assert.equal(result.receipt.object, intent.object)
    assert.equal(verify().id, result.id)
    assert.equal(ws.deliveries().length, 1)
    assert.deepEqual(ws.pending(), [])
  } finally { store.close() }
})
