import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { ExperienceManager, type Outcome } from '../../skills/index.ts'

const actor = { agentId: 'writer', scopeId: 'reports' }
const observation = { taskSummary: '整理月报', methodSummary: '核对编号', sourceRefs: ['method-1'] }

export const cases = {
  '同一交付回执重放只计一次成功': () => {
    const store = new SqliteStore()
    try {
      const manager = new ExperienceManager(store)
      const ref = manager.recordObservation(actor, observation)
      const outcome: Outcome = {
        taskId: 'may', deliveryId: 'may-report', executionId: 'run-1', artifactVersion: 'v1',
        requirements: '无重复编号', steps: '检查重复值', sourceRef: 'report-1',
        methodConfirmed: true, outcome: 'success', feedback: 'accepted',
      }
      assert.equal(manager.reportOutcome(actor, ref, outcome).replay, false)
      assert.equal(manager.reportOutcome(actor, ref, outcome).replay, true)
      assert.equal(manager.get(actor, ref).successCount, 1)
      assert.equal(manager.readCases(actor, ref).eligible.length, 1)
    } finally { store.close() }
  },
  '修订保留原始方法并隔离其他作用域': () => {
    const store = new SqliteStore()
    try {
      const manager = new ExperienceManager(store)
      const before = manager.recordObservation(actor, observation)
      const after = manager.recordObservation(actor, { ...observation, methodSummary: '核对编号和日期' }, before)
      assert.equal(after.experienceId, before.experienceId)
      assert.ok(after.revision > before.revision)
      assert.equal(manager.get(actor, before).methodSummary, '核对编号')
      assert.equal(manager.get(actor, after).methodSummary, '核对编号和日期')
      assert.throws(() => manager.get({ ...actor, scopeId: 'another' }, after))
    } finally { store.close() }
  },
}
