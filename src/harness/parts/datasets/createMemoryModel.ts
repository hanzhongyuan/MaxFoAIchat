import assert from 'node:assert/strict'
import { createMemoryModel, type MemoryAnalysisRun } from '../../memory/index.ts'

const run: MemoryAnalysisRun = {
  context: { actorId: 'reader', scopeId: 'reports', purpose: 'chat' },
  operationId: 'review-1', check() {}, support: [],
}

function fixture(answer: unknown) {
  return createMemoryModel({
    config: { provider: 'deterministic', model: 'test' },
    manager: {
      complete: async ({ requestId }) => ({
        requestId, callsMade: 1, kind: 'answer', text: JSON.stringify(answer),
      }),
      discard: () => true,
    },
  })
}

export const cases = {
  '模型提炼的偏好保留原句、主题和类型': async () => {
    const input = { id: 's', version: 1, speaker: 'reader', text: '我喜欢横向报表' }
    const claims = [{ quote: input.text, topic: '报表', kind: 'preference' }]
    assert.deepEqual(await fixture({ claims }).analyze(input, 'extract', run), claims)
  },
  '复核按指定的一对原句返回关系': async () => {
    const pair = { proposed: '最多2页', existing: '最少3页' }
    assert.equal(await fixture({ ...pair, kind: 'conflict' }).compare(pair, run), 'conflict')
  },
  '模型改写了比较对象时拒绝误判': async () => {
    const pair = { proposed: '最多2页', existing: '最少3页' }
    const model = fixture({ ...pair, existing: '最多2页', kind: 'equivalent' })
    await assert.rejects(model.compare(pair, run))
  },
}
