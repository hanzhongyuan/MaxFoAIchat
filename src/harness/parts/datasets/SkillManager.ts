import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { SkillManager } from '../../skills/index.ts'

const actor = { agentId: 'writer', scopeId: 'reports' }
const document = { name: '合计', summary: '计算总数', instructions: '将两个数字相加' }
const plan = { samples: [{ id: 'sum', input: [2, 3], expected: 5 }] }

export const cases = {
  '草稿可以查看但必须通过试跑后才能执行': async () => {
    const store = new SqliteStore()
    try {
      const manager = new SkillManager(store)
      const ref = manager.draft(actor, document)
      assert.equal(manager.header(actor, ref)?.status, 'draft')
      assert.equal(manager.inspect(actor, ref).instructions, document.instructions)
      assert.throws(() => manager.load(actor, ref))
      let evaluations = 0
      const batch = await manager.trial(actor, ref, plan, ({ simulation, sample }) => {
        assert.equal(simulation, true)
        assert.deepEqual(sample.input, [2, 3])
        evaluations++
        return { passed: sample.expected === 5, evidence: '2 + 3 = 5' }
      })
      assert.ok(evaluations > 0)
      assert.equal(batch.status, 'passed')
      assert.deepEqual(manager.current(actor, ref.skillId), ref)
      assert.equal(manager.load(actor, ref).instructions, document.instructions)
      const output = await manager.execute(actor, ref, { id: 'run', input: [3, 4] }, {
        instruction: () => ({ status: 'complete', value: 7 }),
      })
      assert.deepEqual(output, { status: 'complete', value: 7 })
    } finally { store.close() }
  },
  '新版试跑失败不会覆盖已验证的旧版': async () => {
    const store = new SqliteStore()
    try {
      const manager = new SkillManager(store)
      const before = manager.draft(actor, document)
      await manager.trial(actor, before, plan, () => ({ passed: true, evidence: '正确' }))
      const after = manager.revise(actor, before, { ...document, instructions: '将两个数字相乘' })
      assert.ok(after.revision > before.revision)
      const batch = await manager.trial(actor, after, plan, () => ({ passed: false, evidence: '6 与 5 不符' }))
      assert.equal(batch.status, 'failed')
      assert.throws(() => manager.select(actor, after))
      assert.deepEqual(manager.current(actor, before.skillId), before)
      assert.equal(manager.load(actor, before).instructions, document.instructions)
    } finally { store.close() }
  },
}
