import assert from 'node:assert/strict'
import { Completion } from '../../model/codec.ts'
import { prepareFixture } from '../../model/transport.ts'

const input = () => ({
  requestId: 'r', workId: 'work', actorId: 'editor',
  config: { provider: 'deterministic' as const, model: 'local' },
})

export const cases = {
  '模拟模型读取用户输入并返回完整文本': async () => {
    const msg = { role: 'user' as const, content: '样本' }
    const tx = prepareFixture({ ...input(), messages: [msg] }, { simulate: r => '答复' + r.messages[0].content })
    const info = new Completion()
    const response = await tx.send(info, new AbortController().signal, 't1')
    assert.equal(response.status, 'ok')
    assert.equal(info.id, 't1')
    assert.equal(info.text, '答复样本')
    assert.equal(info.finish, 'stop')
  },
  '批量向量遵守条数和维度，重复输入得到相同向量': async () => {
    const tx = prepareFixture({ ...input(), input: ['甲', '乙', '甲'], dimensions: 8 }, {})
    const result = await tx.send(new Completion(), new AbortController().signal, 't2')
    assert.equal(result.status, 'ok')
    assert.equal(result.vectors?.length, 3)
    assert.ok(result.vectors.every(row => row.length === 8 && row.every(Number.isFinite)))
    assert.deepEqual(result.vectors[0], result.vectors[2])
  },
  '模拟工具提议与文本答复使用不同结束原因': async () => {
    const call = { id: 'lookup', ref: 'book:read', args: { page: 5 } }
    const tx = prepareFixture({
      ...input(), messages: [{ role: 'user', content: '读取第五页' }],
      tools: [{ name: 'read', ref: call.ref, description: '读取', inputSchema: { type: 'object' } }],
    }, { simulate: () => [call] })
    const info = new Completion()
    const result = await tx.send(info, new AbortController().signal, 't3')
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.calls, [call])
    assert.equal(info.finish, 'tool_calls')
  },
}
