import assert from 'node:assert/strict'
import { inputCapacity } from '../../context/render.ts'
import { scope } from './helpers/context.ts'

export const cases = {
  '预留输出空间并遵守独立输入上限'() {
    const ctx = { ...scope(), window: 1000, reserve: 240 }
    assert.equal(inputCapacity(ctx), 760)
    assert.equal(inputCapacity({ ...ctx, inputLimit: 520 }), 520)
    assert.equal(inputCapacity({ ...ctx, inputLimit: 1400 }), 760)
  },
  '超出窗口或非法预算不能放行输入'() {
    assert.equal(inputCapacity({ ...scope(), window: 12, reserve: 13 }), 0)
    assert.equal(inputCapacity({ ...scope(), reserve: -1 }), 0)
    assert.equal(inputCapacity({ ...scope(), inputLimit: NaN }), 0)
  },
}
