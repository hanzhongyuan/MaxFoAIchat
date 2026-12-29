import assert from 'node:assert/strict'
import { ContextBuilder } from '../../context/index.ts'
import { withContext } from './helpers/context.ts'

export const cases = {
  '构建后按原版本验明来源，修订后旧清单失效': () => withContext(async (store, ctx) => {
    const builder = new ContextBuilder(store, { authorize: () => true })
    const source = { id: 'q', version: '1', kind: 'user' as const, text: '校对第三章' }
    const result = await builder.build(ctx, [source])
    assert.equal(result.status, 'ready')
    assert.ok(result.request.messages.some(m => m.role === 'user' && m.content.includes(source.text)))
    assert.ok(builder.verify(ctx, result.manifestId, 'send', result.request).ok)
    builder.setVersion(ctx, source, '2')
    assert.equal(builder.verify(ctx, result.manifestId, 'send', result.request).ok, false)
  }),
  '缺少必要授权时暂停且不返回原文': () => withContext(async (store, ctx) => {
    const builder = new ContextBuilder(store, { authorize: (_, ref) => ref.id !== 'private' })
    const result = await builder.build(ctx, [
      { id: 'q', version: '1', kind: 'user', text: '请检查' },
      { id: 'private', version: '1', kind: 'constraint', text: '未授权的必要条件', required: true },
    ])
    assert.equal(result.status, 'paused')
    assert.ok(result.gaps.some(gap => gap.blocking))
    assert.deepEqual(result.request.messages, [])
    assert.equal(builder.verify(ctx, result.manifestId, 'send').ok, false)
  }),
}
