import assert from 'node:assert/strict'
import { orderMemoryHits } from '../../memory/order.ts'

export const cases = {
  '无命中时保持空集'() {
    assert.deepEqual(orderMemoryHits([], '元', 'priority'), [])
  },
  '排序保留原条目与相关例外'() {
    const hits = [{ id: 'a', text: '金额用元', recordedAt: 10, pinned: true },
      { id: 'b', text: '年报用万元', recordedAt: 20, pinned: false }]
    for (const mode of ['scan', 'priority'] as const) {
      assert.deepEqual(orderMemoryHits(hits, '金额', mode).toSorted(), ['a', 'b'])
    }
  },
}
