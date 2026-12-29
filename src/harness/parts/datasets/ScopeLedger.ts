import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { manifestOf, ScopeLedger } from '../../memory/ledger.ts'

function writeScope(ledger: ScopeLedger, version: number) {
  const scope = { scopeId: 'reports', namespaceId: 'work', version, active: true }
  ledger.commit({ action: 'scope', id: scope.scopeId, version, time: version * 10 },
    [['scope', scope.scopeId, scope]])
  return scope
}

export const cases = {
  '同库各范围独立记账，重新打开后可读原游标和数据': () => {
    const store = new SqliteStore()
    try {
      const ledger = new ScopeLedger(store, 'reports')
      const written = writeScope(ledger, 1)
      const reopened = new ScopeLedger(store, 'reports')
      assert.equal(reopened.position.cursor, 1)
      assert.deepEqual(reopened.get('scope', 'reports'), written)
      const other = new ScopeLedger(store, 'other')
      assert.equal(other.position.cursor, 0)
      assert.deepEqual(other.list('scope'), [])
    } finally { store.close() }
  },
  '增量依赖前一快照，顺序导入后可重复投递': () => {
    const source = new SqliteStore()
    const copy = new SqliteStore()
    try {
      const ledger = new ScopeLedger(source, 'reports')
      const replica = new ScopeLedger(copy, 'reports')
      writeScope(ledger, 1)
      const base = ledger.snapshot(0)
      const latest = writeScope(ledger, 2)
      const delta = ledger.snapshot(base.through)
      const apply = (frame: typeof base) => copy.transaction(() =>
        replica.restore(frame, manifestOf(frame), { authorize: () => true }))
      assert.throws(() => apply(delta), { code: 'gap' })
      assert.equal(apply(base), 'applied')
      assert.equal(apply(delta), 'applied')
      assert.equal(apply(delta), 'duplicate')
      assert.deepEqual(replica.position, ledger.position)
      assert.deepEqual(replica.get('scope', 'reports'), latest)
    } finally { source.close(); copy.close() }
  },
}
