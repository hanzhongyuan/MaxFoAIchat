import assert from 'node:assert/strict'
import { render } from '../../context/render.ts'

export const cases = {
  '分开登记工具和对话的位置及依赖'() {
    const tool = { ref: 'stats/v1', name: 'stats', description: '统计', inputSchema: { type: 'object' } }
    const source = { id: 'report', version: '3' }
    const { request, inputs } = render([
      { block: { kind: 'user', id: 'question', version: '1' }, dependencies: [source],
        messages: [{ role: 'user', content: '统计字数' }] },
      { block: { kind: 'tool', id: 'available', version: '1' }, dependencies: [], tool },
    ], true)
    assert.equal(request.messages[0]?.content, '统计字数')
    assert.deepEqual(request.tools, [tool])
    const question = inputs.find(item => item.id === 'question')
    assert.equal(question?.channel, 'messages')
    assert.deepEqual(question.dependencies, [source])
    assert.equal(inputs.find(item => item.id === 'available')?.channel, 'tools')
  },
  '编码文本走独立通道并保留覆盖范围'() {
    const { request, inputs } = render([
      { block: { kind: 'encoding', id: 'row', version: '2' }, dependencies: [], input: '索引内容', partial: true },
    ], true)
    assert.deepEqual(request.input, ['索引内容'])
    assert.equal(request.messages.length, 0)
    assert.equal(inputs[0]?.channel, 'input')
    assert.equal(inputs[0].coverage, 'partial')
  },
}
