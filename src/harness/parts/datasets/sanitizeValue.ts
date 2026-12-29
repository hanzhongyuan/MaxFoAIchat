import assert from 'node:assert/strict'
import { sanitizeValue } from '../../copies/index.ts'

export const cases = {
  '保留嵌套数组、数字、布尔值和空值': () => {
    const input = { data: [{ name: '总量', value: 17.5 }, null], more: false }
    assert.deepEqual(sanitizeValue(structuredClone(input)), { status: 'complete', value: input, gaps: [] })
  },
  '非 JSON 循环对象返回无效记录': () => {
    const input: { next?: unknown } = {}
    input.next = input
    const result = sanitizeValue(input)
    assert.equal(result.status, 'restricted')
    assert.equal(result.value, null)
    assert.ok(result.gaps.some(row => row.reason === 'invalid'))
  },
}
