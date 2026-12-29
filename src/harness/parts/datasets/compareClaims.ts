import assert from 'node:assert/strict'
import { compareClaims, type MemoryClaim } from '../../memory/index.ts'

function budget(value: number, unit: string): MemoryClaim {
  return { text: '预算为' + value + unit, topic: '预算', kind: 'fact', retention: 'long',
    value, unit, operator: 'exact', relations: [], sources: [] }
}

export const cases = {
  '单位换算后相同的预算等价': () => {
    assert.equal(compareClaims(budget(2, '万元'), budget(20000, '元')), 'equivalent')
  },
  '同一条件下的两个不同确切金额互斥': () => {
    assert.equal(compareClaims(budget(20000, '元'), budget(30000, '元')), 'conflict')
  },
  '生效日期首尾相接的预算不冲突': () => {
    const first = { ...budget(1, '万元'), validUntil: 100 }
    const second = { ...budget(2, '万元'), validFrom: 100 }
    assert.equal(compareClaims(first, second), undefined)
  },
}
