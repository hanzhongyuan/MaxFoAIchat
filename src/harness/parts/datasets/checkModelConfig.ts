import assert from 'node:assert/strict'
import { checkModelConfig } from '../../model/index.ts'

export const cases = {
  '有效配置可以指定支持的推理强度': () => {
    assert.equal(checkModelConfig({
      provider: 'openai-compatible', model: 'editor', baseURL: 'https://model.invalid/v1',
      reasoningEffort: 'low', supportedEfforts: ['low', 'high'], maxTokens: 128,
    }), undefined)
  },
  '请求未支持的推理强度时返回可选项': () => {
    const failure = checkModelConfig({
      provider: 'deterministic', model: 'editor', reasoningEffort: 'high', supportedEfforts: ['low'],
    })
    assert.equal(failure?.kind, 'unavailable')
    assert.deepEqual(failure.choices, ['low'])
  },
  '输出上限必须是正整数': () => {
    for (const maxTokens of [0, -1, 1.5]) {
      assert.equal(checkModelConfig({ provider: 'deterministic', model: 'editor', maxTokens })?.kind, 'invalid')
    }
  },
}
