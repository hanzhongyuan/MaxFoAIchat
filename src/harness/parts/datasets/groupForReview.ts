import assert from 'node:assert/strict'
import { groupForReview, type ReviewInput } from '../../tasks/index.ts'

function row(id: string, extra: Partial<ReviewInput> = {}): ReviewInput {
  return { id, scopeId: 'project', roundId: 'december', revision: 1, requirement: '核对销售额', ...extra }
}

export const cases = {
  '同一轮同一范围内的重复任务归入一组': () => {
    const groups = groupForReview([row('a'), row('b'), row('c', { roundId: 'january' }),
      row('d', { scopeId: 'other' })])
    const group = groups.find(g => g.items.some(item => item.id === 'a'))
    assert.ok(group)
    assert.deepEqual(group.items.map(item => item.id).sort(), ['a', 'b'])
  },
  '相同任务仅计入最新版本并排除已退出任务': () => {
    const groups = groupForReview([row('a', { revision: 2 }), row('a'), row('b'), row('c', { retired: true })])
    const entries = groups.flatMap(group => group.items)
    assert.deepEqual(entries.map(item => item.id).sort(), ['a', 'b'])
    assert.equal(entries.find(item => item.id === 'a')?.revision, 2)
  },
}
