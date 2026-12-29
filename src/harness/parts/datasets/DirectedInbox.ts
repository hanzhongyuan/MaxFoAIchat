import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { DirectedInbox, type DirectedReply, type WaitCondition } from '../../runtime/index.ts'

function material() {
  const wait: WaitCondition = {
    id: 'input', revision: 2, responder: 'owner', kind: 'material', subject: 'report', fields: ['version'],
  }
  const reply: DirectedReply = {
    ...wait, channel: 'direct', outcome: 'satisfied', evidence: 'receipt', values: { version: '2' },
  }
  return { wait, reply }
}

export const cases = {
  '旁观消息、错误答复人和旧修订均无法解除等待': () => {
    const db = new SqliteStore()
    try {
      const inbox = new DirectedInbox(db)
      const { wait, reply } = material()
      assert.equal(inbox.accept('job', { ...reply, channel: 'observation' }), 'ignored')
      inbox.accept('job', { ...reply, responder: 'observer' })
      inbox.accept('job', { ...reply, revision: 1 })
      inbox.accept('other', reply)
      assert.equal(inbox.match('job', wait).status, 'missing')
      assert.equal(inbox.match('other', wait).status, 'satisfied')
    } finally { db.close() }
  },
  '提前到达的答复可去重，冲突须经裁决': () => {
    const db = new SqliteStore()
    try {
      const inbox = new DirectedInbox(db)
      const { wait, reply } = material()
      assert.equal(inbox.accept('job', reply), 'received')
      assert.equal(inbox.accept('job', reply), 'duplicate')
      assert.equal(inbox.accept('job', { ...reply, values: { version: '3' } }), 'conflict')
      assert.equal(inbox.match('job', wait).status, 'conflict')
      inbox.decide('job', reply, 'checked')
      const match = inbox.match('job', wait)
      assert.equal(match.status, 'satisfied')
      assert.equal(match.reply.values?.version, '2')
    } finally { db.close() }
  },
}
