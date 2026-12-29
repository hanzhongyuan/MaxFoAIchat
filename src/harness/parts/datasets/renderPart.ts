import assert from 'node:assert/strict'
import { renderPart } from '../../context/render.ts'
import { scope } from './helpers/context.ts'

export const cases = {
  '用户消息保留角色、原文和引用'() {
    const block = { kind: 'user' as const, id: 'q', version: '1', text: '保存这一版计划' }
    const refs = [{ id: 'plan', version: '2' }]
    const result = renderPart(scope(), block, refs)
    assert.ok(!('error' in result))
    assert.equal(result.messages?.[0]?.role, 'user')
    assert.equal(result.messages[0].content, block.text)
    assert.deepEqual(result.dependencies, refs)
  },
  '未配对的工具调用不能进入请求'() {
    const ctx = { ...scope(), acceptsTools: true }
    const result = renderPart(ctx, {
      id: 'call', kind: 'exchange', version: '1',
      exchange: { model: ctx.model, protocol: ctx.protocol, messages: [
        { role: 'assistant', content: '', calls: [{ id: 'op', ref: 'stats', args: {} }] },
      ] },
    }, [])
    assert.ok('error' in result && result.error === 'protocol')
  },
}
