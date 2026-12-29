import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { ScopeLedger, versionKey } from '../../memory/ledger.ts'
import type { MemoryRevision } from '../../memory/types.ts'
import { MemoryView } from '../../memory/view.ts'

const ctx = { actorId: 'author', scopeId: 'project', purpose: 'chat' }
const options = { authorize: () => true, now: () => 20 }

function prepare(store: SqliteStore) {
  const view = new MemoryView(store, options)
  view.ensureScope(ctx)
  const row: MemoryRevision = {
    scopeId: ctx.scopeId, id: 'report', version: 1, previousVersion: 0,
    confirmed: true, confirmedBy: ctx.actorId, recordedAt: 10, candidateId: 'draft',
    text: '周报使用双栏', topic: '周报', kind: 'preference', retention: 'short',
    validUntil: 30, inherit: true, sources: [], relations: [],
  }
  new ScopeLedger(store, ctx.scopeId).commit(
    { action: 'revision', id: row.id, version: row.version, time: row.recordedAt },
    [['versions', versionKey(row.id, row.version), row], ['current', row.id, row.version]])
  return view
}

export const cases = {
  '子项目可查继承的偏好，到期后不再列出': () => {
    const store = new SqliteStore()
    try {
      const view = prepare(store)
      const child = { ...ctx, scopeId: 'subproject' }
      view.ensureScope(child, { parentScopeId: ctx.scopeId })
      assert.equal(view.read(child, 'report')?.text, '周报使用双栏')
      assert.deepEqual(view.list(child, { at: 30 }), [])
    } finally { store.close() }
  },
  '分页快照逆序送达，收齐后可检索且重送不重复': () => {
    const source = new SqliteStore()
    const copy = new SqliteStore()
    try {
      const { pages, manifest } = prepare(source).snapshotPages(ctx, 1)
      assert.ok(pages.length > 1)
      const view = new MemoryView(copy, options)
      for (const page of pages.slice(1).reverse()) assert.equal(view.receivePage(ctx, page, manifest), 'partial')
      assert.equal(view.receivePage(ctx, pages[0], manifest), 'applied')
      assert.equal(view.receivePage(ctx, pages[0], manifest), 'duplicate')
      assert.deepEqual(view.lookup(ctx, 'report').items.map(item => item.text), ['周报使用双栏'])
    } finally { source.close(); copy.close() }
  },
}
