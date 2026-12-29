import assert from 'node:assert/strict'
import { Completion } from '../../model/codec.ts'
import { prepareHTTP } from '../../model/transport.ts'
import type { ModelRequest } from '../../model/types.ts'

function request(): ModelRequest {
  return {
    requestId: 'r', workId: 'work', actorId: 'editor',
    config: { provider: 'openai-compatible', model: 'writer', baseURL: 'https://model.invalid/v1/' },
    messages: [{ role: 'user', content: '起草' }],
  }
}

export const cases = {
  '模拟 HTTP 发送聊天请求并解析回复': async () => {
    const req = request()
    const sent: string[] = []
    const tx = prepareHTTP(req, req.messages, {
      fetch: async (url, init) => {
        sent.push(init?.method + ' ' + url)
        const body = JSON.parse(String(init?.body))
        assert.equal(body.model, req.config.model)
        assert.equal(body.messages[0].content, '起草')
        return Response.json({ id: 'response', choices: [{ message: { content: '草稿' }, finish_reason: 'stop' }] })
      },
    }, Date.now)
    assert.equal(sent.length, 0)
    const info = new Completion()
    const reply = await tx.send(info, new AbortController().signal, 'tx1')
    assert.deepEqual(sent, ['POST https://model.invalid/v1/chat/completions'])
    assert.equal(reply.status, 'ok')
    assert.equal(info.text, '草稿')
    assert.equal(info.finish, 'stop')
  },
  '向量响应按输入顺序恢复': async () => {
    const { messages: _, ...op } = request()
    const tx = prepareHTTP({ ...op, input: ['甲', '乙'], dimensions: 2 }, [], {
      fetch: async () => Response.json({ data: [
        { index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] },
      ] }),
    }, Date.now)
    const reply = await tx.send(new Completion(), new AbortController().signal, 'tx2')
    assert.equal(reply.status, 'ok')
    assert.deepEqual(reply.vectors, [[1, 0], [0, 1]])
  },
}
