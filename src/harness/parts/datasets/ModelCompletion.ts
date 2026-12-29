import assert from 'node:assert/strict'
import { Completion } from '../../model/codec.ts'

export const cases = {
  '流式文本片段和尾部用量合并成同一条回复': () => {
    const info = new Completion()
    const deltas: string[] = []
    const emit = (part: string) => deltas.push(part)
    info.add({ id: 'r1', choices: [{ delta: { content: '第' } }] }, true, emit)
    info.add({ id: 'r1', choices: [{ delta: { content: '一章' }, finish_reason: 'stop' }] }, true, emit)
    info.add({ id: 'r1', choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }, true)
    assert.equal(info.id, 'r1')
    assert.equal(info.text, '第一章')
    assert.equal(deltas.join(''), info.text)
    assert.equal(info.finish, 'stop')
    assert.deepEqual(info.usage, { input: 4, output: 2, total: 6 })
  },
  '工具调用恢复本机引用并解析参数': () => {
    const info = new Completion()
    info.add({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [
      { id: 'read-1', type: 'function', function: { name: 'lookup', arguments: '{"page":3}' } },
    ] } }] }, false)
    assert.deepEqual(info.proposals(new Map([['lookup', 'book:read@1']])), [
      { id: 'read-1', ref: 'book:read@1', args: { page: 3 } },
    ])
  },
}
