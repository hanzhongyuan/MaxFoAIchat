import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { MemoryManager, type MemoryCandidate, type MemoryInput, type MemoryPolicy,
  type MemoryRevision } from '../src/harness/memory/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const owner = { scopeId: 'reports', actorId: 'owner', purpose: 'chat' }
const reader = { ...owner, actorId: 'reader' }
const derived = (row: MemoryRevision) => [{ id: row.id, version: row.version, kind: 'derived' as const }]

function setup(t: TestContext) {
  const deniedRead = new Set<string>(), deniedHistory = new Set<string>()
  const policy: MemoryPolicy = {
    authorize: (ctx, action, scope, id) => scope === owner.scopeId && (ctx.actorId === owner.actorId ||
      ctx.actorId === reader.actorId && (action === 'read' && !deniedRead.has(id ?? '') ||
        action === 'history' && !deniedHistory.has(id ?? ''))),
  }
  const open = (store: SqliteStore) => new MemoryManager(store, policy)
  const store = () => {
    const db = new SqliteStore()
    t.after(() => db.close())
    return db
  }
  const m = open(store())
  m.ensureScope(owner)
  const confirm = (draft: MemoryCandidate) => m.confirm(owner, draft.id, draft.version)
  const save = (text: string, options: Partial<MemoryInput> = {}) => confirm(m.propose(owner, { text, ...options }))
  const edit = (row: MemoryRevision, patch: Partial<MemoryInput>) =>
    confirm(m.edit(owner, row.id, row.version, patch))
  return { m, save, edit, deniedRead, deniedHistory, store, open }
}

test('P36 / HX19 · 来源撤权后，直接和间接摘录均退出历史，独立相关项仍可读', t => {
  const { m, save } = setup(t)
  const source = save('乙表总数为五')
  const note = save('摘录乙表总数为五', { relations: derived(source) })
  const summary = save('摘要乙表总数为五', { relations: derived(note) })
  const peer = save('独立记录甲表', { relations: [{ kind: 'related', id: source.id, version: 1 }] })
  assert.equal(m.read(reader, summary.id, 1)?.text, summary.text)
  m.revoke(owner, source.id)
  assert.deepEqual(m.list(reader).map(r => r.id), [peer.id])
  assert.equal(m.read(reader, peer.id, 1)?.text, peer.text)
  assert.deepEqual(m.history(reader, peer.id)[0].relations, [])
  const rows = [source, note, summary]
  assert.deepEqual(rows.map(row => m.history(reader, row.id).length), [0, 0, 0])
  for (const row of rows) assert.equal(m.read(reader, row.id, 1), undefined)
})

test('P36 / HX19 · 人工改稿后只按新版工作，有历史权限仍可回看旧依据和原摘录', t => {
  const { m, save, edit } = setup(t)
  const original = save('每季提交一次')
  const quote = save('摘录每季提交一次', { relations: derived(original) })
  const latest = edit(original, { text: '每月提交一次' })
  assert.equal(m.read(reader, original.id)?.text, latest.text)
  assert.equal(m.read(reader, quote.id), undefined)
  assert.deepEqual(m.history(reader, original.id).map(r => r.text), [original.text, latest.text])
  assert.equal(m.read(reader, original.id, 1)?.text, original.text)
  assert.equal(m.read(reader, quote.id, 1)?.text, quote.text)
  assert.deepEqual(m.history(reader, quote.id)[0].relations, derived(original))
})

test('P36 / HX19 · 无源聊天权限时隐去出处，已独立获准保留的记忆仍可查看修订', t => {
  const { m, save } = setup(t)
  const note = save('周报按月归档', {
    sources: [{ id: 'chat-segment', speaker: 'author', version: 1, from: 0, to: 6 }],
  })
  assert.equal(m.history(owner, note.id)[0].sources.length, 1)
  assert.equal(m.read(reader, note.id, 1)?.text, note.text)
  assert.deepEqual(m.history(reader, note.id)[0].sources, [])
})

test('P36 / HX19 · 按派生时引用的修订核对读权，保留同一条记忆后来独立确认的版本', t => {
  const { m, save, edit, deniedRead } = setup(t)
  const source = save('旧表使用蓝纸')
  const old = save('从旧表摘录蓝纸', { relations: derived(source) })
  const summary = save('原版摘要蓝纸', { relations: derived(old) })
  const replacement = edit(old, { text: '已独立确认新表使用白纸', relations: [] })
  deniedRead.add(source.id)
  assert.equal(m.read(reader, old.id)?.text, replacement.text)
  assert.deepEqual(m.history(reader, old.id).map(r => r.version), [2])
  assert.equal(m.read(reader, old.id, 1), undefined)
  assert.equal(m.read(reader, summary.id, 1), undefined)
  assert.equal(m.read(owner, summary.id, 1)?.text, summary.text)
  deniedRead.clear()
  assert.deepEqual(m.history(reader, old.id).map(r => r.version), [1, 2])
  assert.equal(m.read(reader, summary.id, 1)?.text, summary.text)
})

test('P36 / HX19 · 仅允许读取来源当前版，不得从派生历史读回禁止查阅的旧版', t => {
  const { m, save, edit, deniedHistory } = setup(t)
  const source = save('旧版每箱九件')
  const copy = save('每箱九件的原文摘录', { relations: derived(source) })
  edit(source, { text: '新版每箱十二件' })
  deniedHistory.add(source.id)
  assert.equal(m.read(reader, source.id)?.version, 2)
  assert.throws(() => m.history(reader, source.id), { code: 'denied' })
  assert.deepEqual(m.history(reader, copy.id), [])
  assert.equal(m.read(reader, copy.id, 1), undefined)
  assert.equal(m.read(owner, copy.id, 1)?.text, copy.text)
})

test('P36 / HX19 · 撤权通知先于同步页到达，重建副本和交错补页都不恢复摘录历史', t => {
  const { m, save, store, open } = setup(t)
  const source = save('本季留样七份')
  const quote = save('留样七份的摘录', { relations: derived(source) })
  const initial = m.snapshot(owner)
  const db = store()
  let replica = open(db)
  replica.restore(owner, initial.frame, initial.manifest)
  assert.equal(replica.read(reader, quote.id, 1)?.text, quote.text)
  const extra = save('无关的归档要求')
  const pages = () => {
    const after = initial.frame.through
    const size = Math.ceil(m.snapshot(owner, after).frame.rows.length / 3)
    const batch = m.snapshotPages(owner, size, after)
    assert.equal(batch.pages.length, 3)
    return batch
  }
  const older = pages()
  assert.equal(replica.receivePage(owner, older.pages[0], older.manifest), 'partial')
  m.revoke(owner, source.id)
  const current = pages()
  replica.applyControls(owner, current.manifest)
  const visible = () => replica.history(reader, quote.id).length
  const controlsOnly = visible()
  replica = open(db)
  const reopened = visible()
  assert.equal(replica.receivePage(owner, current.pages[0], current.manifest), 'partial')
  assert.equal(replica.receivePage(owner, older.pages[1], older.manifest), 'stale')
  assert.equal(replica.receivePage(owner, current.pages[2], current.manifest), 'partial')
  assert.equal(replica.receivePage(owner, current.pages[1], current.manifest), 'applied')
  assert.equal(replica.receivePage(owner, older.pages[2], older.manifest), 'stale')
  assert.equal(replica.read(reader, extra.id)?.text, extra.text)
  assert.deepEqual([controlsOnly, reopened, visible()], [0, 0, 0])
  assert.equal(replica.read(reader, quote.id, 1), undefined)
})
