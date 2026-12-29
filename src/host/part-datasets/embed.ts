import assert from 'node:assert/strict'
import { embed } from '../embeddings.ts'

function vector(input: string) {
  const values = embed(input)
  assert.ok(Array.isArray(values) && values.length > 0)
  assert.ok(values.every(Number.isFinite))
  assert.ok(values.some(value => value !== 0))
  return values
}

export const cases = {
  '同一个查询重复编码可复用': () => {
    const input = '销售收入 128 万元'
    assert.deepEqual(vector(input), vector(input))
  },
  '中英文输入的向量维数一致且能区分不同内容': () => {
    const first = vector('合同')
    const second = vector('weather report')
    assert.equal(first.length, second.length)
    assert.notDeepEqual(first, second)
  },
}
