import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { SkillTrials } from '../../skills/trials.ts'

const actor = { agentId: 'writer', scopeId: 'reports' }
const document = { name: '排序', summary: '数字排序', instructions: '从小到大排列' }
const sample = { id: 'sort', input: [3, 1], expected: [1, 3] }

export const cases = {
  '多次试跑全部通过后才发布，重复回执不可覆盖原判定': () => {
    const store = new SqliteStore()
    try {
      const trials = new SkillTrials(store)
      const ref = trials.draft(actor, document)
      const { id } = trials.beginTrial(actor, ref, { samples: [sample], repeats: 2 })
      const pass = { passed: true, evidence: '输出为 1、3' }
      assert.equal(trials.submitTrial(actor, id, 0, pass).status, 'running')
      assert.equal(trials.submitTrial(actor, id, 0, pass).status, 'running')
      assert.throws(() => trials.submitTrial(actor, id, 0, { passed: false, evidence: '矛盾结果' }))
      assert.equal(trials.current(actor, ref.skillId), undefined)
      assert.equal(trials.submitTrial(actor, id, 1, pass).status, 'passed')
      assert.deepEqual(trials.current(actor, ref.skillId), ref)
    } finally { store.close() }
  },
  '试跑中断保留未完成原因并阻止启用': async () => {
    const store = new SqliteStore()
    try {
      const trials = new SkillTrials(store)
      const ref = trials.draft(actor, document)
      const batch = await trials.trial(actor, ref, { samples: [sample] }, () =>
        ({ incomplete: 'timeout', evidence: '测试运行未返回' }))
      assert.equal(batch.status, 'blocked')
      assert.equal(trials.trialReport(actor, batch.id).interruption?.incomplete, 'timeout')
      assert.equal(trials.current(actor, ref.skillId), undefined)
    } finally { store.close() }
  },
}
