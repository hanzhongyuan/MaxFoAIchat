import assert from 'node:assert/strict'
import { ApprovalWait } from '../../runtime/index.ts'

export const cases = {
  '重叠的审批等待时间仅计算一次，重复关闭不追加时间': () => {
    let now = 10
    const wait = new ApprovalWait(() => now)
    const closeFirst = wait.begin(90)
    now = 15
    const closeSecond = wait.begin(100)
    now = 25
    closeFirst()
    now = 35
    closeSecond()
    now = 50
    closeFirst()
    assert.equal(wait.deadline(0, 60), 60 + Math.min(25, ApprovalWait.limitMs))
  },
  '审批等待受总时长限制，超时后发起的审批无法延长工作': () => {
    const limit = ApprovalWait.limitMs
    assert.ok(Number.isSafeInteger(limit) && limit > 0)
    let now = 0
    const wait = new ApprovalWait(() => now)
    wait.begin(limit + 200)
    now = limit + 100
    assert.equal(wait.deadline(0, 50), 50 + limit)
    const expired = new ApprovalWait(() => now)
    expired.begin(now + 100)
    now += 20
    assert.equal(expired.deadline(0, 50), 50)
  },
}
