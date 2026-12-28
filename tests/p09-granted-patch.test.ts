import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Workspace, type WriteIntent } from '../src/app/workspace/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { HostPatches } from '../src/host/patches.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { PatchGrant, PatchReview, PatchSelection } from '../src/shared/patches.ts'

const owner = 'owner'
const project = 'monthly'
const directory = '报告/核定'
const path = directory + '/原件.MD'
const base = '\ufeff收入 11\r\n成本 22\r\n'
const updated = '\ufeff收入 33\r\n成本 44\r\n'
const evidence = '已逐项核对合并稿'
const edits = ['11', '22'].map((before, i) => {
  const start = base.indexOf(before)
  return { start, end: start + 2, before, replacement: i ? '44' : '33' }
})
const pick = ({ id, version }: PatchReview) => ({ id, version })

class Interruptible extends SqliteStore {
  installing?: (intent: WriteIntent) => void
  loseReceipt = false
  override set<T>(bucket: string, key: string, value: T) {
    super.set(bucket, key, value)
    if (bucket.endsWith('.intent') && (value as WriteIntent).phase === 'installing' && this.installing) {
      const hook = this.installing
      this.installing = undefined
      hook(value as WriteIntent)
    }
    if (this.loseReceipt && bucket.endsWith('.delivery')) throw new Error('回执事务中断')
  }
}

function temporary() {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  return mkdtempDisposableSync(join(root, 'p09-grant-'))
}

function fixture(t: TestContext) {
  const tmp = temporary()
  const home = realpathSync.native(tmp.path)
  const workspace = join(home, 'workspace')
  const folder = join(workspace, directory)
  const file = join(workspace, path)
  mkdirSync(folder, { recursive: true })
  writeFileSync(file, base, { flag: 'wx' })
  const database = join(home, 'review.sqlite')
  const store = new Interruptible(database)
  t.after(() => { store.close(); tmp.remove() })
  const ws = new Workspace(store, { ownerId: owner, projectId: project })
  const gate = { active: true, authorized: true, workspace, check: () => {} }
  const host = (db = store, accountId = owner) => new HostPatches(db, {
    accountId, workspace: () => gate.workspace, canRun: () => gate.active,
    authorize: async () => { gate.check(); return gate.authorized },
  })
  const adapter = host()
  const run = <T = PatchReview>(action: string, input: Input = {}) => adapter.command('patch.' + action,
    { conversationId: project, requestId: randomUUID(), ...input }) as Promise<T>
  const grant = () => run<PatchGrant | null>('grant')
  const enable = (input: Input = {}) => run<PatchGrant>('preauthorize', {
    workspace, directory, type: 'md', operation: 'replace', confirmed: true, ...input,
  })
  const merge = async (target = path, patches = edits) => {
    const { selectionId, version } = await run<PatchSelection>('read', { path: target })
    return run('merge', { selectionId, version, patches })
  }
  const whenAccepted = (candidateId: string, action: () => void) => {
    gate.check = () => {
      if (!ws.candidate(candidateId).acceptance) return
      gate.check = () => {}
      action()
    }
  }
  return { database, store, ws, gate, host, run, grant, enable, merge, whenAccepted, file, folder, workspace }
}

test('P09 · 安装意图刚落库时另一连接撤销指定授权，不移动原件也不沿用重叠授权', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const op = pick(await f.merge())
  const other = new SqliteStore(f.database)
  const reviewer = new Workspace(other, { ownerId: owner, projectId: project })
  reviewer.preauthorize({ directory, type: 'md', operation: 'replace' }, owner)
  f.store.installing = intent => {
    assert.equal(intent.grantId, grantId)
    assert.equal(reviewer.revoke(grantId, owner), true)
  }
  try {
    const result = await f.run('accept', { ...op, grantId, evidence })
    assert.equal(result.status, 'accepted')
    assert.match(result.message!, /未替换/)
    assert.equal(f.store.installing, undefined)
    assert.deepEqual(f.ws.pending(), [])
    assert.deepEqual(f.ws.deliveries(), [])
    assert.equal(f.ws.candidate(op.id).approval, undefined)
    assert.equal(readFileSync(f.file, 'utf8'), base)
    assert.deepEqual(readdirSync(f.folder), ['原件.MD'])
    await assert.rejects(f.run('commit', op), /批准/)
  } finally {
    other.close()
  }
})

test('P09 · 正式替换前验收副本被改动，停止交付且原件留在原路径', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const op = pick(await f.merge())
  f.store.installing = intent => {
    writeFileSync(join(f.folder, '.maxfo-' + intent.id + '.tmp'), '非验收版本')
  }
  await assert.rejects(f.run('accept', { ...op, grantId, evidence }), /副本已变化/)
  assert.equal(f.store.installing, undefined)
  assert.equal(readFileSync(f.file, 'utf8'), base)
  assert.equal(f.ws.preview(op.id).toString(), updated)
  assert.deepEqual(f.ws.pending(), [])
  assert.deepEqual(f.ws.deliveries(), [])
})

test('P09 · 仅明确确认已有直属目录与替换类型，撤销后重放旧请求不能复活授权', async t => {
  const f = fixture(t)
  assert.equal(await f.grant(), null)
  for (const bad of [
    { requestId: '' }, { confirmed: 1 }, { confirmed: false }, { workspace: f.folder }, { actorId: owner },
    { operation: 'create' }, { operation: 'delete' }, { type: '*' }, { type: 'xlsx' }, { type: '.md' },
    { directory: '.' }, { directory: '' }, { directory: '../核定' }, { directory: f.folder },
    { directory: '新建' }, { recursive: true }, { backup: true }, { grantId: 'foreign' },
  ]) await assert.rejects(f.enable(bad))
  f.gate.authorized = false
  await assert.rejects(f.enable(), /授权/)
  f.gate.authorized = true
  assert.equal(f.ws.binding(), undefined)
  assert.deepEqual(f.ws.grants(owner), [])
  const input = { directory: '报告\\核定', requestId: 'first' }
  const grant = await f.enable(input)
  assert.deepEqual(grant, { id: grant.id, directory, type: 'md', operation: 'replace', available: true })
  assert.equal(f.ws.grants(owner)[0].requireGrantId, true)
  assert.deepEqual(await f.enable(input), grant)
  await assert.rejects(f.enable({ ...input, type: 'txt' }))
  await assert.rejects(f.enable(), /撤销/)
  await assert.rejects(f.run('revoke', { grantId: 'other' }))
  f.gate.active = false
  f.gate.authorized = false
  renameSync(f.workspace, f.workspace + '-离线')
  assert.deepEqual(await f.grant(), { ...grant, available: false })
  const revoke = { requestId: 'revoke', grantId: grant.id }
  assert.equal(await f.run('revoke', revoke), null)
  assert.equal(await f.run('revoke', revoke), null)
  assert.deepEqual(f.ws.grants(owner), [])
  assert.equal(await f.grant(), null)
  renameSync(f.workspace + '-离线', f.workspace)
  f.gate.active = f.gate.authorized = true
  await assert.rejects(f.enable(input), /已处理/)
  assert.equal(await f.grant(), null)
  const next = await f.enable()
  assert.notEqual(next.id, grant.id)
  await assert.rejects(f.run('revoke', revoke))
  await assert.rejects(f.run('revoke', { ...revoke, grantId: next.id }))
  await assert.rejects(f.run('revoke', { grantId: grant.id }))
  assert.deepEqual(await f.grant(), next)
})

test('P09 · 预授权不能跳过合并稿验收，人工路径仍须单独批准并确认写入', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const op = pick(await f.merge())
  await assert.rejects(f.run('commit', op), /验收/)
  await assert.rejects(f.run('approve', op), /验收/)
  await assert.rejects(f.run('commit', { ...op, grantId }))
  await assert.rejects(f.run('approve', { ...op, grantId }))
  for (const bad of [{ evidence: '  ' }, { version: 'wrong' }, { actorId: 'agent' }, { backup: true }]) {
    await assert.rejects(f.run('accept', { ...op, grantId, evidence, ...bad }))
  }
  assert.equal(f.ws.candidate(op.id).acceptance, undefined)
  assert.equal((await f.run('accept', { ...op, evidence })).status, 'accepted')
  await assert.rejects(f.run('accept', { ...op, evidence, grantId }), /已验收/)
  await assert.rejects(f.run('commit', op), /批准/)
  assert.throws(() => f.ws.commit(op.id, owner), /批准/)
  assert.equal((await f.run('approve', op)).status, 'approved')
  await assert.rejects(f.run('accept', { ...op, evidence, grantId }), /已验收/)
  assert.equal(readFileSync(f.file, 'utf8'), base)
  const result = await f.run('commit', op)
  assert.equal(result.status, 'delivered')
  assert.equal(result.grantId, undefined)
  assert.equal(f.ws.delivery(result.deliveryId!).grantId, undefined)
  assert.equal(readFileSync(f.file, 'utf8'), updated)
})

test('P09 · 验收明确选用本群编号，保留实际替换回执和原版本，重放不重新写入', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const draft = await f.merge()
  const input = { ...pick(draft), evidence, grantId }
  assert.equal(draft.status, 'review')
  assert.equal(readFileSync(f.file, 'utf8'), base)
  const done = await f.run('accept', input)
  assert.equal(done.status, 'delivered')
  assert.equal(done.grantId, grantId)
  assert.equal(done.baseText, base)
  assert.equal(readFileSync(f.file, 'utf8'), updated)
  const receipt = f.ws.delivery(done.deliveryId!)
  assert.equal(receipt.grantId, grantId)
  assert.equal(receipt.operation, 'replace')
  assert.equal(receipt.evidence, evidence)
  assert.equal(receipt.priorVersion, draft.baseVersion)
  assert.equal(receipt.version, draft.version)
  assert.equal(receipt.backup, 'local')
  assert.equal(f.ws.candidate(draft.id).approval, undefined)
  await f.run('revoke', { grantId })
  writeFileSync(f.file, '后续人工修改')
  assert.deepEqual(await f.run('accept', input), done)
  assert.deepEqual(await f.run('get', pick(draft)), done)
  await assert.rejects(f.run('accept', { ...input, grantId: 'other' }))
  await assert.rejects(f.run('accept', { ...input, evidence: '另一份验收' }))
  assert.equal(f.ws.deliveries().length, 1)
  assert.equal(readFileSync(f.file, 'utf8'), '后续人工修改')
})

test('P09 · 账号、项目、直属目录、后缀和操作分别核对，不能借用新建或其他替换授权', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const other = f.host(f.store, 'other')
  assert.equal(await other.command('patch.grant', { conversationId: project }), null)
  assert.equal(await f.run('grant', { conversationId: 'other' }), null)
  const foreign = await f.enable({ conversationId: 'other' })
  const op = pick(await f.merge())
  const create = f.ws.preauthorize({ directory, type: 'md', operation: 'create', requireGrantId: true }, owner)
  const replace = f.ws.preauthorize({ directory, type: 'md', operation: 'replace', requireGrantId: true }, owner)
  for (const id of [foreign.id, create.id, replace.id, null, '']) {
    await assert.rejects(f.run('accept', { ...op, grantId: id, evidence }))
  }
  await assert.rejects(other.command('patch.accept', { conversationId: project, ...op, grantId, evidence }))
  await assert.rejects(f.run('accept', { ...op, conversationId: 'other', grantId, evidence }))
  assert.equal(f.ws.candidate(op.id).acceptance, undefined)
  mkdirSync(join(f.folder, '下级'))
  for (const target of ['原件.md', '报告/原件.md', directory + '/下级/原件.md', directory + '/原件.txt']) {
    const file = join(f.workspace, target)
    writeFileSync(file, base, { flag: 'wx' })
    const draft = await f.merge(target)
    await assert.rejects(f.run('accept', { ...pick(draft), grantId, evidence }), /直属目录/)
    assert.equal(f.ws.candidate(draft.id).acceptance, undefined)
    assert.equal(readFileSync(file, 'utf8'), base)
  }
  const conflict = await f.merge(path, [edits[0], { ...edits[0], replacement: '99' }])
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.variants?.length, 2)
  await assert.rejects(f.run('accept', { ...pick(conflict), evidence, grantId }), /冲突/)
  for (const { id, version } of conflict.variants!) {
    await assert.rejects(f.run('accept', { id, version, grantId, evidence }))
  }
  assert.deepEqual(f.ws.deliveries(), [])
  assert.equal(readFileSync(f.file, 'utf8'), base)
})

test('P09 · 验收通过后人工改写，原候选失效。重新读取与验收才可替换', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const op = pick(await f.merge())
  const addition = '人工补充\r\n'
  f.whenAccepted(op.id, () => {
    assert.equal(f.ws.candidate(op.id).acceptance?.evidence, evidence)
    writeFileSync(f.file, base + addition)
  })
  const stale = await f.run('accept', { ...op, grantId, evidence })
  assert.equal(stale.status, 'stale')
  assert.equal(stale.text, updated)
  assert.equal(f.ws.candidate(op.id).acceptance, undefined)
  await assert.rejects(f.run('accept', { ...op, grantId, evidence }), /变化/)
  assert.deepEqual(f.ws.deliveries(), [])
  assert.equal(readFileSync(f.file, 'utf8'), base + addition)
  const fresh = pick(await f.merge())
  assert.notEqual(fresh.id, op.id)
  await assert.rejects(f.run('commit', fresh), /验收/)
  assert.equal((await f.run('accept', { ...fresh, grantId, evidence: '复查人工补充与两项修改' })).status, 'delivered')
  assert.equal(readFileSync(f.file, 'utf8'), updated + addition)
  assert.equal((await f.run('get', op)).text, updated)
})

test('P09 · 原件同文换件、子目录和根目录同名换盘都不能写入', async t => {
  for (const target of ['file', 'folder', 'workspace'] as const) {
    const f = fixture(t)
    const { id: grantId } = await f.enable()
    const op = pick(await f.merge())
    f.whenAccepted(op.id, () => {
      renameSync(f[target], f[target] + '-旧')
      mkdirSync(f.folder, { recursive: true })
      writeFileSync(f.file, base, { flag: 'wx' })
    })
    const result = await f.run('accept', { ...op, grantId, evidence })
    assert.equal(result.status, 'stale')
    assert.equal(result.text, updated)
    assert.equal((await f.grant())?.available, target === 'file')
    assert.deepEqual(f.ws.deliveries(), [])
    assert.equal(readFileSync(f.file, 'utf8'), base)
    assert.equal(await f.run('revoke', { grantId }), null)
  }
})

test('P09 · 验收落库后重新核实项目权限和审批，旧决定不能继续交付', async t => {
  for (const change of ['pause', 'deny', 'approve', 'evidence', 'revoke'] as const) {
    const f = fixture(t)
    const { id: grantId } = await f.enable()
    const op = pick(await f.merge())
    f.whenAccepted(op.id, () => {
      switch (change) {
        case 'pause': f.gate.active = false; break
        case 'deny': f.gate.authorized = false; break
        case 'approve': f.ws.approve(op.id, owner); break
        case 'evidence': f.ws.accept(op.id, owner, '重新核对'); break
        case 'revoke': f.ws.revoke(grantId, owner); break
      }
    })
    const attempt = f.run('accept', { ...op, grantId, evidence })
    if (change === 'revoke') {
      assert.equal((await attempt).status, 'accepted')
      await assert.rejects(f.run('commit', op), /批准/)
    } else await assert.rejects(attempt, /授权已变化|审批已变化/)
    assert.deepEqual(f.ws.pending(), [])
    assert.deepEqual(f.ws.deliveries(), [])
    assert.equal(readFileSync(f.file, 'utf8'), base)
  }
})

test('P09 · 安装意图落库后人工修改前像，仍保留原件、合并候选并取消验收', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const op = pick(await f.merge())
  f.store.installing = () => writeFileSync(f.file, '人工修改')
  const stale = await f.run('accept', { ...op, grantId, evidence })
  assert.equal(stale.status, 'stale')
  assert.equal(stale.text, updated)
  assert.equal(stale.evidence, undefined)
  assert.equal(readFileSync(f.file, 'utf8'), '人工修改')
  assert.deepEqual(f.ws.pending(), [])
  assert.deepEqual(f.ws.deliveries(), [])
})

test('P09 · 已有写入意图后替换子目录，暂停原授权并使本次验收失效', async t => {
  const f = fixture(t)
  const { id: grantId } = await f.enable()
  const op = pick(await f.merge())
  f.store.installing = () => {
    renameSync(f.folder, f.folder + '-旧')
    mkdirSync(f.folder)
    writeFileSync(f.file, '同名目录的文件', { flag: 'wx' })
  }
  const result = await f.run('accept', { ...op, grantId, evidence })
  assert.equal(result.status, 'stale')
  assert.equal(result.evidence, undefined)
  assert.equal((await f.grant())?.available, false)
  assert.equal(readFileSync(f.file, 'utf8'), '同名目录的文件')
  assert.equal(readFileSync(join(f.folder + '-旧', '原件.MD'), 'utf8'), base)
  assert.deepEqual(f.ws.pending(), [])
  assert.deepEqual(f.ws.deliveries(), [])
})

test('P09 · 写后回执中断，撤权与重开 SQLite 后核对同一物件并补登记一次', async t => {
  const f = fixture(t)
  const name = directory + '/交付.txt'
  const file = join(f.workspace, name)
  writeFileSync(file, base, { flag: 'wx' })
  const { id: grantId } = await f.enable({ type: 'txt' })
  const op = pick(await f.merge(name))
  const attempt = { ...op, grantId, evidence }
  f.store.loseReceipt = true
  const pending = await f.run('accept', attempt)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.grantId, grantId)
  assert.equal(readFileSync(file, 'utf8'), updated)
  const [intent] = f.ws.pending()
  assert.equal(intent.grantId, grantId)
  assert.deepEqual(await f.run('accept', attempt), pending)
  await assert.rejects(f.run('commit', op), /回执/)
  await f.run('revoke', { grantId })
  f.store.close()
  const reopened = new Interruptible(f.database)
  try {
    const adapter = f.host(reopened)
    const ws = new Workspace(reopened, { ownerId: owner, projectId: project })
    const reconcile = () => adapter.command('patch.reconcile', { ...op, conversationId: project }) as Promise<PatchReview>
    assert.equal(await adapter.command('patch.grant', { conversationId: project }), null)
    renameSync(file, file + '.original')
    writeFileSync(file, updated, { flag: 'wx' })
    assert.equal((await reconcile()).status, 'pending')
    assert.equal(ws.deliveries().length, 0)
    renameSync(file, file + '.copy')
    renameSync(file + '.original', file)
    const done = await reconcile()
    assert.equal(done.status, 'delivered')
    assert.equal(done.deliveryId, intent.id)
    assert.equal(done.grantId, grantId)
    assert.equal(ws.delivery(intent.id).receipt.object, intent.object)
    writeFileSync(file, '后续编辑')
    assert.deepEqual(await reconcile(), done)
    assert.equal(readFileSync(file, 'utf8'), '后续编辑')
    assert.deepEqual(ws.pending(), [])
    assert.equal(ws.deliveries().length, 1)
  } finally {
    reopened.close()
  }
})

test('P09 · 临时桌面会话区分新建与替换权限，暂停仍能撤销，重登可核对原回执', async t => {
  const tmp = temporary()
  const home = realpathSync.native(tmp.path)
  const database = new SqliteStore()
  const cloud = createCloud(database, { files: { objectRoot: join(home, 'objects') } })
  const session = new Session(installation(join(home, 'owner'), 'embedded'), cloud)
  t.after(async () => { await session.close(); database.close(); tmp.remove() })
  const user = { username: 'local-patch-owner', password: randomUUID() }
  const workspace = (await session.call('register', user)).data.settings!.workspace
  assert.ok(realpathSync.native(workspace).startsWith(home + sep))
  mkdirSync(join(workspace, directory), { recursive: true })
  const file = join(workspace, path)
  writeFileSync(file, base, { flag: 'wx' })
  const agent = await session.call('agent.create', { requestId: randomUUID(), name: '整理员', role: '撰写摘要' })
  const agentId = agent.data.agents[0].id
  const setup = { workspace, directory, type: 'md', operation: 'replace', confirmed: true }
  await assert.rejects(session.call('patch.preauthorize', {
    requestId: randomUUID(), conversationId: agent.data.activeId, ...setup,
  }))
  const created = await session.call('create', { requestId: randomUUID(), title: '整理月报', kind: 'project',
    goal: '准备公开摘要', agentIds: [agentId] })
  const conversationId = created.data.activeId!
  const call = (action: string, input: Input = {}) =>
    session.call(action, { requestId: randomUUID(), conversationId, ...input })
  await call('send', { text: '请准备摘要', agentId })
  const create = await call('project.preauthorize', { ...setup, operation: 'create' })
  const createId = create.data.projects.find(p => p.conversationId === conversationId)!.deliveryGrant!.id
  assert.equal((await call('patch.grant')).result, null)
  const { selectionId, version } = (await call('patch.read', { path })).result as PatchSelection
  const op = pick((await call('patch.merge', { selectionId, version, patches: edits })).result as PatchReview)
  await assert.rejects(call('patch.accept', { ...op, evidence, grantId: createId }))
  const old = (await call('patch.preauthorize', setup)).result as PatchGrant
  await call('control.pause')
  await assert.rejects(call('patch.accept', { ...op, evidence, grantId: old.id }))
  assert.deepEqual((await call('patch.grant')).result, old)
  assert.equal((await call('patch.revoke', { grantId: old.id })).result, null)
  await assert.rejects(call('patch.preauthorize', setup))
  assert.equal(readFileSync(file, 'utf8'), base)
  await call('control.resume')
  const grant = (await call('patch.preauthorize', setup)).result as PatchGrant
  await assert.rejects(call('patch.accept', { ...op, evidence, grantId: old.id }))
  const response = await call('patch.accept', { ...op, evidence, grantId: grant.id })
  assert.equal((response.result as PatchReview).status, 'delivered')
  assert.equal((response.result as PatchReview).grantId, grant.id)
  assert.equal(readFileSync(file, 'utf8'), updated)
  assert.equal(response.data.projects.find(p => p.conversationId === conversationId)!.deliveryGrant!.id, createId)
  assert.ok(!JSON.stringify(response.data).includes(grant.id))
  assert.ok(!JSON.stringify(response.data).includes('收入 11'))
  assert.deepEqual((await session.call('backup.list', {})).result, [])
  await session.call('logout', {})
  await assert.rejects(call('patch.grant'))
  await session.call('login', user)
  assert.deepEqual((await call('patch.grant')).result, grant)
  await call('patch.revoke', { grantId: grant.id })
  assert.deepEqual((await call('patch.get', op)).result, response.result)
})
