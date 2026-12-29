import assert from 'node:assert/strict'
import { localModelAvailable, type ModelConfig } from '../../model/index.ts'

async function available(model: string) {
  const config: ModelConfig = { provider: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', model }
  const reads: string[] = []
  const found = await localModelAvailable(config, new AbortController().signal, async (url, options) => {
    reads.push((options?.method ?? 'GET') + ' ' + url)
    return Response.json({ object: 'list', data: [{ object: 'model', id: 'writer' }] })
  })
  assert.deepEqual(reads, ['GET http://127.0.0.1:1/v1/models'])
  return found
}

export const cases = {
  '本地清单列出了指定模型': async () => {
    assert.equal(await available('writer'), true)
  },
  '名称相似的另一模型不能代表指定模型在线': async () => {
    assert.equal(await available('writer-v2'), false)
  },
}
