import assert from 'node:assert/strict'
import { orderReadyTasks } from '../../tasks/order.ts'

export const cases = {
  '无可派工项时保持空队列'() {
    assert.deepEqual(orderReadyTasks([], 'scan'), [])
  },
  '同期限及无期限任务在两种模式下均恰好出现一次'() {
    const rows = ['b', 'a', 'c'].map((id, i) =>
      ({ id, title: '核对' + id, assigneeId: 'writer', dueAt: i ? 80 : undefined }))
    for (const mode of ['scan', 'priority'] as const) {
      assert.deepEqual(orderReadyTasks(rows, mode).toSorted(), ['a', 'b', 'c'])
    }
  },
}
