import assert from 'node:assert/strict'
import { SqliteStore } from '../../kernel/store/index.ts'
import { managerReview } from '../manager-review.ts'
import { modelFixture } from './helpers/model.ts'

async function review(content: string, decision: 'deliver' | 'revise', reason: string) {
  const options = modelFixture(JSON.stringify({ decision, reason }))
  const store = new SqliteStore()
  try {
    const result = await managerReview(store, options)({
      conversationId: 'group', managerId: 'manager', taskId: 'sum', version: '1', reviewId: 'review',
      goal: '汇总金额', title: '计算两笔合计', criteria: '结果与两笔明细一致',
      requirements: ['单位为元'], evidence: ['第一笔 7 元', '第二笔 9 元'], content,
      signal: options.signal, current: () => true,
    })
    assert.equal(result.decision, decision)
    assert.ok(typeof result.reason === 'string' && result.reason.trim() && result.reason.length <= 500)
  } finally { store.close() }
}

export const cases = {
  '金额与明细一致，可以交付': () => review('7 元加 9 元合计 16 元。', 'deliver', '金额与明细相符。'),
  '只有计划，退回补做': () => review('我打算明天计算。', 'revise', '请补充合计值。'),
}
