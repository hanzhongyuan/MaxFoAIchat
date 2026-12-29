import assert from 'node:assert/strict'
import { measure } from '../../context/render.ts'
import type { ContextRequest } from '../../context/types.ts'
import { scope } from './helpers/context.ts'

function request(): ContextRequest {
  return { messages: [{ role: 'user', content: '请核对报表' }],
    tools: [{ ref: 'reader', name: 'read', description: '读取表格', inputSchema: { type: 'object' } }] }
}

export const cases = {
  '采用调用方对完整请求的估算'() {
    const cost = measure(request(), scope(), {
      estimate: (req, ctx) => req.tools.length * 30 + req.messages[0].content.length + ctx.audience.length,
    })
    assert.equal(cost, 36)
  },
  '无法估算时阻止提交'() {
    for (const estimate of [() => -1, () => NaN, () => { throw new Error('不可用') }]) {
      assert.equal(measure(request(), scope(), { estimate }), Infinity)
    }
  },
  '本地估算能计入有效载荷'() {
    const size = measure(request(), scope(), {})
    assert.ok(Number.isSafeInteger(size) && size > 0)
  },
}
