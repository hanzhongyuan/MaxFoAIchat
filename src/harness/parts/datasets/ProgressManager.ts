import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { ProgressManager } from '../../runtime/index.ts'

export const cases = {
  '按照受众隐藏详情并在投递时复核撤权': async () => {
    const db = new SqliteStore()
    try {
      let revoked = false
      const progress = new ProgressManager(db, {
        audiences: () => ['group', 'owner', 'guest'],
        visibility: (_, who) => who === 'group' ? 'status' : who === 'owner' && !revoked ? 'detail' : 'none',
      })
      progress.record({ workId: 'audit', factId: 'amount', revision: 1, kind: 'milestone',
        status: 'checked', detail: '金额 800 元', resultRef: 'private-result' })
      const [owner] = progress.list('owner')
      assert.equal(owner.detail, '金额 800 元')
      const [group] = progress.list('group')
      assert.equal(group.status, 'checked')
      assert.equal(group.detail, undefined)
      assert.equal(group.resultRef, undefined)
      assert.deepEqual(progress.list('guest'), [])
      revoked = true
      let sent = 0
      assert.equal(await progress.deliver(owner.id, async () => { sent++; return 'receipt' }), 'withheld')
      assert.equal(sent, 0)
    } finally { db.close() }
  },
  '同一事实只投递一次，回执未知时等待核对': async () => {
    const db = new SqliteStore()
    try {
      const progress = new ProgressManager(db, { audiences: () => ['owner'], visibility: () => 'detail' })
      const fact = { workId: 'review', factId: 'end', revision: 3, kind: 'finished' as const, status: 'done' }
      const [id] = progress.record(fact)
      progress.record(fact)
      assert.equal(progress.list('owner').length, 1)
      let sent = 0
      const send = async () => { sent++; return undefined }
      assert.equal(await progress.deliver(id, send), 'checking')
      assert.equal(await progress.deliver(id, send), 'checking')
      assert.equal(progress.reconcile(id, { received: 'receipt-1' }), 'sent')
      assert.equal(await progress.deliver(id, send), 'sent')
      assert.equal(sent, 1)
    } finally { db.close() }
  },
}
