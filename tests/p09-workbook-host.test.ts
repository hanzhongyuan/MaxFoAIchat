import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  linkSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync, renameSync,
  statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Workspace, digest } from '../src/app/workspace/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { HostWorkbookCandidates } from '../src/host/workbook-candidates.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { WorkbookCopy, WorkbookPair } from '../src/shared/workbook-candidates.ts'
import { workbook } from './fixtures/p09-workbook.ts'

const owner = 'owner'
const project = 'sales'
const path = '分区销量.xlsx'
const sources = ['样稿/东区.xlsx', '样稿/西区.XLSX']
const selection = { path, sources, confirmed: true }
const books = [workbook(100, 200), workbook(110, 200), workbook(100, 220)]
const names = [path, ...sources]

function temporary() {
  const parent = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(parent, { recursive: true })
  return mkdtempDisposableSync(join(parent, 'maxfo-books-'))
}

function seed(root: string) {
  mkdirSync(join(root, '样稿'), { recursive: true })
  names.forEach((name, i) => writeFileSync(join(root, name), books[i], { flag: 'wx' }))
}

function save(pair: WorkbookPair, i = 0, path = '样稿/另存.xlsx') {
  const { id: candidateId, version } = pair.candidates[i]
  return { id: pair.id, candidateId, version, path, confirmed: true }
}

function fixture(t: TestContext, db = new SqliteStore()) {
  const temp = temporary()
  const home = realpathSync.native(temp.path)
  const root = join(home, 'work')
  t.after(() => { db.close(); temp.remove() })
  seed(root)
  const gate = { directory: root, active: true, permission: true }
  const host = (accountId = owner, deviceId = 'primary') => new HostWorkbookCandidates(db, {
    accountId, deviceId, workspace: () => gate.directory,
    canRun: () => gate.active, authorize: async () => gate.permission,
  })
  const ws = new Workspace(db, { ownerId: owner, projectId: project })
  const run = (action: string, input: Input = {}, adapter = host()) =>
    adapter.command('workbook.' + action, { conversationId: project, ...input })
  const imported = () => run('import', selection) as Promise<WorkbookPair>
  return { home, root, db, gate, host, ws, run, imported }
}

test('P09 · 两份工作簿各自保留来源和整本指纹。选择新路径才写副本，原件及候选均不变', async t => {
  const { root, ws, run, imported } = fixture(t)
  const stamps = () => names.map(name => {
    const { ino, mtimeNs } = statSync(join(root, name), { bigint: true })
    return { ino, mtimeNs }
  })
  const before = stamps()
  assert.deepEqual(await run('list'), [])
  assert.equal(ws.binding(), undefined)
  const pair = await imported()
  assert.deepEqual(await imported(), pair)
  assert.deepEqual(await run('list'), [pair])
  assert.deepEqual(await run('get', { id: pair.id }), pair)
  assert.equal(pair.path, path)
  assert.equal(pair.baseVersion, digest(books[0]))
  assert.equal(pair.baseBytes, books[0].length)
  assert.equal(ws.candidates().length, 2)
  assert.equal(new Set(pair.candidates.map(c => c.id)).size, 2)
  pair.candidates.forEach((row, i) => {
    assert.deepEqual(row, { id: row.id, source: sources[i], version: digest(books[i + 1]), bytes: books[i + 1].length })
    assert.deepEqual(ws.preview(row.id), books[i + 1])
    assert.equal(ws.candidate(row.id).baseline?.version, pair.baseVersion)
    assert.equal(ws.candidate(row.id).acceptance, undefined)
  })
  assert.deepEqual(ws.deliveries(), [])
  assert.deepEqual(ws.pending(), [])
  assert.deepEqual(stamps(), before)
  assert.deepEqual(readdirSync(join(root, '样稿')).sort(), ['东区.xlsx', '西区.XLSX'])
  assert.throws(() => ws.merge(pair.candidates.map(c => c.id), owner), { code: 'merge' })

  const op = { ...save(pair, 1), requestId: randomUUID() }
  const result = await run('saveAs', op) as WorkbookCopy
  assert.deepEqual(result, { path: op.path, version: op.version, bytes: books[2].length, deliveryId: result.deliveryId })
  assert.deepEqual(readFileSync(join(root, op.path)), books[2])
  assert.equal(ws.delivery(result.deliveryId).backup, 'local')
  assert.equal(ws.delivery(result.deliveryId).operation, 'create')
  assert.deepEqual(await run('saveAs', op), result)
  await assert.rejects(run('saveAs', { ...op, requestId: randomUUID() }))
  assert.equal(ws.deliveries().length, 1)
  assert.deepEqual(await run('get', { id: pair.id }), pair)
  assert.deepEqual(stamps(), before)
  names.forEach((name, i) => assert.deepEqual(readFileSync(join(root, name)), books[i]))
  for (const row of pair.candidates) {
    assert.equal(ws.candidate(row.id).approval, undefined)
    assert.equal(ws.candidate(row.id).deliveryId, undefined)
  }
})

test('P09 · 相同内容的不同来源仍是两份候选，来源换版保留历史，重绑目录不能借用旧编号', async t => {
  const { root, home, gate, run, ws, imported } = fixture(t)
  const old = await imported()
  writeFileSync(join(root, sources[1]), books[1])
  const next = await imported()
  assert.notEqual(next.id, old.id)
  assert.notEqual(next.candidates[0].id, next.candidates[1].id)
  assert.equal(next.candidates[0].version, next.candidates[1].version)
  assert.deepEqual(next.candidates.map(c => c.source), sources)
  assert.deepEqual(await run('list'), [next, old])
  const op = save(old, 1)
  await run('saveAs', op)
  assert.deepEqual(readFileSync(join(root, op.path)), books[2])
  gate.directory = join(home, 'new')
  seed(gate.directory)
  ws.rebind(gate.directory, owner)
  assert.deepEqual(await run('list'), [])
  await assert.rejects(run('get', { id: old.id }))
  await assert.rejects(run('saveAs', op))
  const fresh = await imported()
  assert.notEqual(fresh.id, old.id)
  assert.deepEqual(await run('list'), [fresh])
  assert.deepEqual(ws.preview(old.candidates[1].id), books[2])
})

test('P09 · 原件和两份来源必须是三个工作区内的普通工作簿，任一失败均不留半组候选', async t => {
  const { home, root, ws, run } = fixture(t)
  const invalid = ['缺失.xlsx', '空.xlsx', '截断.xlsx', '改名.xlsx', '超限.xlsx', '样稿', '错误.xlsm',
    '子目录/../越界.xlsx', 'D:\\文件.xlsx', '../外部.xlsx', 'CON.xlsx', '样稿/东区.xlsx:数据', path, '样稿\\东区.xlsx']
  writeFileSync(join(root, '空.xlsx'), '')
  writeFileSync(join(root, '截断.xlsx'), books[1].subarray(0, -1))
  writeFileSync(join(root, '改名.xlsx'), '普通文本')
  writeFileSync(join(root, '错误.xlsm'), books[1])
  writeFileSync(join(root, '超限.xlsx'), '')
  truncateSync(join(root, '超限.xlsx'), 32 * 1024 * 1024 + 1)
  writeFileSync(join(home, '外部.xlsx'), books[1])
  for (const [value, create] of [
    ['硬链接.xlsx', () => linkSync(join(home, '外部.xlsx'), join(root, '硬链接.xlsx'))],
    ['链接/西区.XLSX', () => symlinkSync(join(root, '样稿'), join(root, '链接'), 'junction')],
  ] as const) {
    try {
      create()
      invalid.push(value)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      t.diagnostic('当前临时目录不允许创建 ' + value)
    }
  }
  for (const value of invalid) {
    await assert.rejects(run('import', { ...selection, sources: [sources[0], value] }), value)
  }
  for (const bad of [{ confirmed: false }, { sources: [sources[0]] }, { sources: names }, { path: sources[0] },
    { actorId: 'agent' }, { workspace: home }, { backup: true }, { content: 'base64' }]) {
    await assert.rejects(run('import', { ...selection, ...bad }))
  }
  assert.deepEqual(ws.candidates(), [])
  assert.equal(ws.binding(), undefined)
  assert.deepEqual(await run('list'), [])
})

test('P09 · 不能借文件、版本或路径更换另一份候选。原件和来源即使已移走也不能用作副本路径', async t => {
  const { root, run, ws, imported } = fixture(t)
  const pair = await imported()
  writeFileSync(join(root, '占用.xlsx'), '人工保留')
  for (const name of names) renameSync(join(root, name), join(root, name + '.old'))
  const op = save(pair)
  for (const path of [...names, sources[0].toUpperCase(), '../越界.xlsx', '坏.txt', '占用.xlsx', '缺目录/新.xlsx']) {
    await assert.rejects(run('saveAs', { ...op, path }))
  }
  for (const bad of [{ confirmed: false }, { id: op.candidateId }, { candidateId: pair.candidates[1].id },
    { version: pair.baseVersion }, { overwrite: true }, { backup: true }, { recipient: 'elsewhere' }]) {
    await assert.rejects(run('saveAs', { ...op, ...bad }))
  }
  for (const action of ['replace', 'merge', 'commit', 'upload', 'open']) await assert.rejects(run(action, op))
  assert.equal(readFileSync(join(root, '占用.xlsx'), 'utf8'), '人工保留')
  assert.deepEqual(ws.deliveries(), [])
  assert.deepEqual(await run('get', { id: pair.id }), pair)
  await run('saveAs', op)
  assert.deepEqual(readFileSync(join(root, op.path)), books[1])
})

test('P09 · 每次操作重查账号、设备、项目、原工作区和当前调度权限，拒绝内容损坏的本地版本', async t => {
  const { db, home, run, imported, ws, gate, host } = fixture(t)
  const pair = await imported()
  const op = save(pair)
  for (const adapter of [host(owner, 'backup'), host('other')]) {
    assert.deepEqual(await run('list', {}, adapter), [])
    await assert.rejects(run('get', { id: pair.id }, adapter))
    await assert.rejects(run('saveAs', op, adapter))
  }
  await assert.rejects(run('saveAs', { ...op, conversationId: 'other' }))
  for (const key of ['permission', 'active'] as const) {
    gate[key] = false
    for (const [action, input] of [['list', {}], ['get', { id: pair.id }], ['import', selection], ['saveAs', op]] as const) {
      await assert.rejects(run(action, input), /授权/)
    }
    gate[key] = true
  }
  const interrupted = run('saveAs', op)
  gate.active = false
  await assert.rejects(interrupted, /授权/)
  gate.active = true
  const previous = gate.directory
  gate.directory = home
  await assert.rejects(run('get', { id: pair.id }), /工作区/)
  await assert.rejects(run('saveAs', op))
  gate.directory = previous
  db.set('app.workspace.' + digest(JSON.stringify([owner, project])) + '.content', op.candidateId, books[2].toString('base64'))
  await assert.rejects(run('get', { id: pair.id }), /校验/)
  await assert.rejects(run('saveAs', op), /校验/)
  assert.deepEqual(ws.deliveries(), [])
  assert.deepEqual(ws.pending(), [])
})

test('P09 · 第二份入库中断整组回滚。另存回执中断后重读不触发写入，明确重试只核对原操作', async t => {
  class Interrupted extends SqliteStore {
    remaining = 2
    loseReceipt = true
    override set<T>(bucket: string, id: string, value: T) {
      if (bucket.endsWith('.candidate') && --this.remaining === 0) throw new Error('second candidate')
      if (bucket.endsWith('.delivery') && this.loseReceipt) throw new Error('receipt')
      super.set(bucket, id, value)
    }
  }
  const db = new Interrupted()
  const { root, run, imported, ws } = fixture(t, db)
  await assert.rejects(imported(), /second candidate/)
  assert.deepEqual(ws.candidates(), [])
  assert.deepEqual(await run('list'), [])
  const pair = await imported()
  const op = save(pair)
  await assert.rejects(run('saveAs', op), /核对/)
  const [intent] = ws.pending()
  const file = join(root, op.path)
  const before = statSync(file, { bigint: true })
  db.loseReceipt = false
  assert.deepEqual(await run('get', { id: pair.id }), pair)
  assert.deepEqual(ws.pending(), [intent])
  assert.deepEqual(ws.deliveries(), [])
  const copy = await run('saveAs', { ...op, requestId: randomUUID() }) as WorkbookCopy
  assert.equal(copy.deliveryId, intent.id)
  assert.equal(statSync(file, { bigint: true }).ino, before.ino)
  assert.equal(statSync(file, { bigint: true }).mtimeNs, before.mtimeNs)
  assert.deepEqual(readFileSync(file), books[1])
  assert.deepEqual(ws.pending(), [])
  assert.equal(ws.deliveries().length, 1)
})

test('P09 · 临时群主经桌面会话导入完整候选，暂停及退出后拒读，重登后可核对两版并单独另存', async t => {
  const temp = temporary()
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const session = new Session(installation(join(home, 'owner'), 'embedded'), cloud)
  t.after(async () => { await session.close(); db.close(); temp.remove() })
  const user = { username: 'workbook-owner', password: randomUUID() }
  const root = (await session.call('register', user)).data.settings!.workspace
  seed(root)
  const agent = await session.call('agent.create', { requestId: randomUUID(), name: '统计员', role: '整理公开摘要' })
  const agentId = agent.data.agents[0].id
  await assert.rejects(session.call('workbook.import', { conversationId: agent.data.activeId, ...selection }))
  const created = await session.call('create', { requestId: randomUUID(), title: '公开数据', kind: 'project',
    goal: '整理公开摘要', agentIds: [agentId] })
  const conversationId = created.data.activeId!
  const call = (action: string, input: Input = {}) =>
    session.call(action, { requestId: randomUUID(), conversationId, ...input })
  await call('send', { text: '准备公开摘要', agentId })
  const result = await call('workbook.import', selection)
  const pair = result.result as WorkbookPair
  const op = save(pair)
  assert.ok(!JSON.stringify(result.data).includes(path))
  assert.ok(!JSON.stringify(result).includes(books[1].toString('base64')))
  await call('control.pause')
  await assert.rejects(call('workbook.list'))
  await assert.rejects(call('workbook.saveAs', op))
  await call('control.resume')
  await session.call('logout', {})
  await assert.rejects(call('workbook.get', { id: pair.id }))
  await assert.rejects(call('workbook.saveAs', op))
  for (const source of sources) renameSync(join(root, source), join(root, source + '.old'))
  const login = await session.call('login', user)
  assert.ok(!JSON.stringify(login.data).includes(pair.id))
  assert.deepEqual((await call('workbook.list')).result, [pair])
  assert.deepEqual((await call('workbook.get', { id: pair.id })).result, pair)
  assert.deepEqual(readFileSync(join(root, path)), books[0])
  assert.deepEqual(readdirSync(join(root, '样稿')).sort(), ['东区.xlsx.old', '西区.XLSX.old'])
  for (let i = 0; i < 2; i++) {
    const op = save(pair, i, '候选' + i + '.xlsx')
    const response = await call('workbook.saveAs', op)
    assert.equal((response.result as WorkbookCopy).version, op.version)
    assert.deepEqual(readFileSync(join(root, op.path)), books[i + 1])
    assert.ok(!JSON.stringify(response.data).includes(op.version))
  }
  assert.deepEqual(readFileSync(join(root, path)), books[0])
  assert.deepEqual((await session.call('backup.list', {})).result, [])
})
