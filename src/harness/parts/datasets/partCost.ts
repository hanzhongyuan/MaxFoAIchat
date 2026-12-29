import assert from 'node:assert/strict'
import { partCost, type Part } from '../../context/render.ts'
import { scope } from './helpers/context.ts'

function message(content: string): Part {
  return { block: { kind: 'user', id: 'turn', version: '1', text: content },
    dependencies: [], messages: [{ role: 'user', content }] }
}

export const cases = {
  '单段增量扣除固定请求开销'() {
    const cost = partCost(message('月度汇总'), scope(), {
      estimate: request => 50 + request.messages.reduce((sum, item) => sum + item.content.length, 0),
    })
    assert.equal(cost, 4)
  },
  '增量不会为负或掩盖不可估算的内容'() {
    const part = message('新增一段')
    assert.equal(partCost(part, scope(), { estimate: req => req.messages.length ? 10 : 12 }), 0)
    assert.equal(partCost(part, scope(), { estimate: req => req.messages.length ? NaN : 10 }), Infinity)
  },
}
