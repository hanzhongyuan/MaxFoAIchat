import assert from 'node:assert/strict'
import { optimize } from '../../context/optimizer.ts'
import { ContextPolicy } from '../../context/policy.ts'
import { SummaryArchive } from '../../context/archive.ts'
import type { Part } from '../../context/render.ts'
import { TemporaryCopies } from '../../copies/index.ts'
import { withContext } from './helpers/context.ts'

function history(): Part {
  const text = '历史段落'.repeat(280)
  return { block: { kind: 'completed', id: 'past', version: '1', text, summary: '已完成' },
    messages: [{ role: 'assistant', content: text }], dependencies: [] }
}

export const cases = {
  '超出预算时缩减历史并保留当前要求': () => withContext(async (store, ctx) => {
    const copies = new TemporaryCopies(store, { accountId: 'owner', deviceId: 'pc', authorize: () => true })
    const policy = new ContextPolicy(store, { authorize: () => true, copies,
      estimate: req => req.messages.reduce((sum, m) => sum + m.content.length, 0) })
    const current: Part = { block: { kind: 'user', id: 'current', version: '2', text: '校对正文' },
      messages: [{ role: 'user', content: '校对正文' }], dependencies: [] }
    const result = await optimize([history(), current], ctx, policy, new SummaryArchive(policy), 900, [], 'prefix')
    assert.ok(result.initial > 900)
    const messages = result.parts.flatMap(part => part.messages ?? [])
    assert.ok(messages.some(m => m.role === 'user' && m.content.includes('校对正文')))
    assert.ok(messages.reduce((sum, m) => sum + m.content.length, 0) < 900)
    assert.ok(result.parts.some(part => part.summaryId) || result.paged > 0)
  }),
  '阻断性缺口下不发起压缩': () => withContext(async (store, ctx) => {
    let calls = 0
    const copies = new TemporaryCopies(store, { accountId: 'owner', deviceId: 'pc', authorize: () => true })
    const policy = new ContextPolicy(store, { authorize: () => true, copies,
      estimate: req => req.messages.reduce((sum, m) => sum + m.content.length, 0),
      summarize: () => { calls++; return '完成' } })
    const input = history()
    delete input.block.summary
    const result = await optimize([input], ctx, policy, new SummaryArchive(policy), 500,
      [{ reason: 'restricted', blocking: true }], 'prefix')
    assert.equal(calls, 0)
    assert.deepEqual(result.compressed, [])
  }),
}
