import assert from 'node:assert/strict'
import { SqliteStore } from '../../kernel/store/index.ts'
import { conversationBuilder } from '../compression-model.ts'

const scope = { workId: 'dialogue', runId: 'run', actorId: 'assistant', model: 'fixture', protocol: 'v1',
  audience: ['assistant'], window: 4096, reserve: 512 }
const question = { id: 'q', kind: 'user' as const, version: '1', text: '请概述月报' }

export const cases = {
  async '短对话保留当前提问并可按输入清单复核'() {
    const store = new SqliteStore()
    try {
      const builder = conversationBuilder(store, { authorize: () => true })
      const result = await builder.build(scope, [question])
      assert.equal(result.status, 'ready')
      assert.ok(result.request.messages.some(m => m.role === 'user' && m.content.includes(question.text)))
      assert.ok(builder.verify(scope, result.manifestId, 'send', result.request).ok)
    } finally { store.close() }
  },
  async '动态材料版本变化后原清单失效'() {
    const store = new SqliteStore()
    try {
      const builder = conversationBuilder(store, { authorize: () => true })
      const memory = { id: 'remember', kind: 'memory' as const, version: '1', text: '金额单位为元' }
      const result = await builder.build(scope, () => [memory, question])
      assert.equal(result.status, 'ready')
      assert.ok(builder.inputs(scope, result.manifestId).some(row => row.id === memory.id))
      builder.setVersion(scope, memory, '2')
      assert.equal(builder.verify(scope, result.manifestId, 'send', result.request).ok, false)
    } finally { store.close() }
  },
}
