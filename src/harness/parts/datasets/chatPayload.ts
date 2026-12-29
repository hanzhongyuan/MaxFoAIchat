import assert from 'node:assert/strict'
import { chatPayload } from '../../model/codec.ts'
import type { ModelRequest } from '../../model/types.ts'

function request(): ModelRequest {
  return {
    requestId: 'request', workId: 'work', actorId: 'editor',
    config: { provider: 'openai-compatible', model: 'writer', maxTokens: 128, reasoningEffort: 'low' },
    messages: [{ role: 'user', content: '整理资料' }],
  }
}

export const cases = {
  '按本轮提供的消息和配置生成请求体': () => {
    const input = request()
    const { body } = chatPayload(input, [...input.messages, { role: 'assistant', content: '第一章' }])
    assert.equal(body.model, 'writer')
    assert.equal(body.reasoning_effort, 'low')
    assert.equal(body.max_tokens, 128)
    assert.deepEqual(body.messages.map(m => [m.role, m.content]), [['user', '整理资料'], ['assistant', '第一章']])
  },
  '重名工具可区分并与历史调用和回执对应': () => {
    const input = request()
    input.tools = ['a:read', 'b:read'].map(ref => ({ name: 'read', ref, description: '读', inputSchema: { type: 'object' } }))
    const { body, byName } = chatPayload(input, [
      { role: 'assistant', content: '', calls: [{ id: 'c1', ref: 'b:read', args: { page: 2 } }] },
      { role: 'tool', content: '已读取', callId: 'c1' },
    ])
    assert.deepEqual(new Set(body.tools?.map(t => byName.get(t.function.name))), new Set(['a:read', 'b:read']))
    const call = body.messages[0].tool_calls?.[0]
    assert.ok(call)
    assert.equal(byName.get(call.function.name), 'b:read')
    assert.deepEqual(JSON.parse(call.function.arguments), { page: 2 })
    assert.equal(call.id, 'c1')
    assert.equal(body.messages[1].tool_call_id, call.id)
  },
}
