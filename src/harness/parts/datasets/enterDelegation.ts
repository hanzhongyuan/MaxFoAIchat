import assert from 'node:assert/strict'
import { enterDelegation } from '../../runtime/index.ts'

export const cases = {
  '不同分支扩展同一路径时互不影响': () => {
    const path = ['manager']
    assert.deepEqual(enterDelegation(path, 'writer', 2), ['manager', 'writer'])
    assert.deepEqual(enterDelegation(path, 'editor', 2), ['manager', 'editor'])
    assert.deepEqual(path, ['manager'])
  },
  '拒绝递归委派和超过层数上限的委派': () => {
    const path = ['manager', 'writer']
    assert.throws(() => enterDelegation(path, 'manager', 4))
    assert.throws(() => enterDelegation(path, 'editor', 2))
  },
}
