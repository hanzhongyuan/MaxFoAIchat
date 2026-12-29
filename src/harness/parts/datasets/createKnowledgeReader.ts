import assert from 'node:assert/strict'
import { createKnowledgeReader, type ReadingRequest } from '../../knowledge/index.ts'

function request(): ReadingRequest {
  const text = '合计 42 元。'
  return {
    workId: 'extract-1', source: { scopeId: 'account', sourceId: 'cost', sourceRev: '1', title: '费用', digest: 'd' },
    chapter: { id: 'totals', title: '总额', text }, start: 3, end: 3 + text.length, before: '说明：', after: '',
  }
}

function reader(text: string) {
  return createKnowledgeReader({
    actorId: 'analyst', authorize: () => true,
    selectModel: () => ({ provider: 'deterministic', model: 'fixture' }),
    complete: async ({ requestId }) => ({ kind: 'answer', text, requestId, callsMade: 1 }),
  })
}

export const cases = {
  '提取原文及其在章节中的绝对位置': async () => {
    const input = request()
    const findings = [{ quote: input.chapter.text, start: input.start }]
    const rows = await reader(JSON.stringify(findings)).extract(input)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].quote, findings[0].quote)
    assert.equal(rows[0].start, 3)
  },
  '独立回读遇到无效模型响应会报告失败': async () => {
    await assert.rejects(async () => reader('not-json').reread(request()))
  },
}
