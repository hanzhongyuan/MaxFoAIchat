import assert from 'node:assert/strict'
import { analyzeSource } from '../../memory/analysis.ts'
import type { MemoryAnalysisRun } from '../../memory/index.ts'

const source = { id: 'msg', version: 3, speaker: 'author', text: '以后周报最多2页' }
const run: MemoryAnalysisRun = {
  context: { actorId: 'author', scopeId: 'project', purpose: 'chat' },
  operationId: 'extract-1', check() {}, support: [],
}

export const cases = {
  '明确约定提炼出页数上限，证据可回指原文版本': async () => {
    const claims = await analyzeSource(source, { authorize: () => true }, run)
    const item = claims.find(row => row.text === source.text)
    assert.ok(item)
    assert.equal(item.operator, 'max')
    assert.equal(item.value, 2)
    assert.equal(item.unit, '页')
    assert.ok(item.sources.some(ref => ref.id === source.id && ref.version === source.version &&
      ref.speaker === source.speaker && source.text.slice(ref.from, ref.to) === item.text))
  },
  '单次请求不形成长期约定': async () => {
    const once = { ...source, text: '这次周报最多2页' }
    assert.deepEqual(await analyzeSource(once, { authorize: () => true }, run), [])
  },
  '两轮结果不一致时不能采用第一轮候选': async () => {
    await assert.rejects(analyzeSource(source, {
      authorize: () => true,
      analyze: async (input, phase) => phase === 'extract' ? [{ quote: input.text }] : [],
    }, run), { code: 'conflict' })
  },
}
