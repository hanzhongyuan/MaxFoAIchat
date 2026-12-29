import assert from 'node:assert/strict'
import { SqliteStore } from '../../kernel/store/index.ts'
import { managerAnswers } from '../manager-answer.ts'
import { modelFixture } from './helpers/model.ts'

const group = { conversationId: 'group', managerId: 'manager', current: () => true }

export const cases = {
  async '普通群问答返回可发布的正文并结束等待'() {
    const store = new SqliteStore()
    try {
      const options = modelFixture('先核对各项数据，再整理成表。')
      const manager = managerAnswers(store, options)
      const reply = await manager.answer({ ...group, messageId: 'question', text: '如何整理数据？',
        history: [], signal: options.signal })
      assert.ok(typeof reply === 'string' && reply.trim())
      assert.equal(manager.status(group.conversationId), undefined)
    } finally { store.close() }
  },
  async '分工结果引用群内的执行者编号'() {
    const store = new SqliteStore()
    try {
      const options = modelFixture('[[ASSIGN:1]]')
      const candidates = [{ id: 'editor', name: '小文', role: '编辑', abilities: ['撰写周报'] }]
      const reply = await managerAnswers(store, options).answer({ ...group, candidates, messageId: 'assignment',
        text: '请安排编写本周周报', history: [], signal: options.signal })
      assert.equal(typeof reply === 'object' && reply?.assigneeId, candidates[0].id)
    } finally { store.close() }
  },
}
