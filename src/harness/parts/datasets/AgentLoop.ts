import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { AgentLoop } from '../../runtime/index.ts'

export const cases = {
  '完成后重放同一请求不会重复调用模型': async () => {
    const db = new SqliteStore()
    try {
      const request = { id: 'check-1', actorId: 'auditor', prompt: '核对表格' }
      let calls = 0
      const loop = new AgentLoop(db, {
        authorize: () => true,
        model: () => { calls++; return { kind: 'answer', text: '已核对' } },
      })
      const first = await loop.run(request)
      assert.equal(first.status, 'answered')
      assert.equal(first.text, '已核对')
      assert.equal((await loop.run(request)).runId, first.runId)
      assert.equal(AgentLoop.snapshot(db, request.id)?.text, first.text)
      await assert.rejects(loop.run({ ...request, prompt: '改写表格' }))
      assert.equal(calls, 1)
    } finally { db.close() }
  },
  '失去模型授权时暂停，恢复授权后只生成任务候选稿': async () => {
    const db = new SqliteStore()
    try {
      let allowed = false
      let calls = 0
      const loop = new AgentLoop(db, {
        authorize: ({ stage }) => stage !== 'model' || allowed,
        model: () => { calls++; return { kind: 'answer', text: '初稿' } },
      })
      const pending = await loop.run({ id: 'draft-1', taskId: 'report', actorId: 'writer', prompt: '拟稿' })
      assert.equal(pending.status, 'waiting')
      assert.equal(calls, 0)
      allowed = true
      const result = await loop.resume(pending.id)
      assert.equal(result.status, 'candidate')
      assert.equal(result.text, '初稿')
      assert.equal(calls, 1)
    } finally { db.close() }
  },
}
