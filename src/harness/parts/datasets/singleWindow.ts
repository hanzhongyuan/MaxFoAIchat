import assert from 'node:assert/strict'
import { singleWindow } from '../../runtime/index.ts'

export const cases = {
  '显式配额和截止时间传递给单窗口计划': () => {
    const plan = singleWindow({ models: 3, tools: 0, activeMs: 400 }, 730)
    assert.equal(plan.deadline, 730)
    assert.deepEqual(plan.window, { models: 3, tools: 0, activeMs: 400 })
    assert.equal(plan.batches.length, 1)
    assert.equal(plan.batches[0].id, 'default')
    assert.deepEqual(plan.batches[0].limits, plan.window)
  },
  '局部配置保留零额度并补齐有效的时间和工具上限': () => {
    const plan = singleWindow({ models: 0 })
    assert.equal(plan.window.models, 0)
    assert.ok(Number.isSafeInteger(plan.window.tools) && plan.window.tools >= 0)
    assert.ok(Number.isSafeInteger(plan.window.activeMs) && plan.window.activeMs > 0)
    assert.equal(plan.batches.length, 1)
    assert.deepEqual(plan.batches[0].limits, plan.window)
  },
}
