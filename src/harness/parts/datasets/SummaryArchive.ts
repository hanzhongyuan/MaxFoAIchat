import assert from 'node:assert/strict'
import { SummaryArchive } from '../../context/archive.ts'
import { ContextPolicy } from '../../context/policy.ts'
import type { Part } from '../../context/render.ts'
import { TemporaryCopies } from '../../copies/index.ts'
import { withContext } from './helpers/context.ts'

function section(): Part {
  return { block: { id: 'chapter', version: '1', kind: 'completed',
    text: '第三章已核实，最终以校对稿为准。', summary: '第三章已核实' }, dependencies: [] }
}

export const cases = {
  '摘要能回读原文且受众隔离': () => withContext(async (store, ctx) => {
    const copies = new TemporaryCopies(store, { accountId: 'owner', deviceId: 'pc', authorize: () => true })
    const archive = new SummaryArchive(new ContextPolicy(store, { copies, authorize: () => true }))
    const input = section()
    const result = await archive.compress(ctx, input)
    assert.equal(result.state, 'ready')
    const original = archive.read(ctx, result.id)
    assert.equal(original.status, 'ok')
    assert.equal(original.text, input.block.text)
    assert.equal(archive.page(ctx).items[0]?.summary, input.block.summary)
    assert.equal(archive.readable({ ...ctx, audience: ['other'] }, result.id), false)
  }),
  '无法保存原文时不发布摘要': () => withContext(async (store, ctx) => {
    const archive = new SummaryArchive(new ContextPolicy(store, { authorize: () => true }))
    const result = await archive.compress(ctx, section())
    assert.notEqual(result.state, 'ready')
    assert.deepEqual(archive.page(ctx).items, [])
  }),
}
