import assert from 'node:assert/strict'
import { InputLedger } from '../../context/impact.ts'
import { SummaryArchive } from '../../context/archive.ts'
import { boundary, ContextPolicy, digest, requestFrame } from '../../context/policy.ts'
import type { ContextRequest, ContextScope } from '../../context/types.ts'
import { withContext } from './helpers/context.ts'

function issue(policy: ContextPolicy, ctx: ContextScope) {
  const ledger = new InputLedger(policy, new SummaryArchive(policy))
  const request: ContextRequest = { messages: [{ role: 'user', content: '统计总额' }], tools: [] }
  ledger.publish({
    id: 'manifest', scope: boundary(ctx), frame: requestFrame(ctx), prefix: 'prefix',
    createdAt: 1, ready: true, digest: digest(request),
    inputs: [{ kind: 'user', id: 'q', version: '1', coverage: 'complete', channel: 'messages',
      start: 0, length: 1, digest: digest(request.messages), dependencies: [{ id: 'table', version: '1' }] }],
  })
  return { ledger, request }
}

export const cases = {
  '原始请求通过，篡改正文或切换受众后拒绝': () => withContext((store, ctx) => {
    const { ledger, request } = issue(new ContextPolicy(store, { authorize: () => true }), ctx)
    assert.ok(ledger.verify(ctx, 'manifest', 'send', request).ok)
    assert.equal(ledger.verify({ ...ctx, audience: ['other'] }, 'manifest', 'send', request).ok, false)
    request.messages[0].content = '变更请求'
    assert.equal(ledger.verify(ctx, 'manifest', 'send', request).ok, false)
  }),
  '重复登记幂等，依赖变更后追溯受影响写入': () => withContext((store, ctx) => {
    const policy = new ContextPolicy(store, { authorize: () => true })
    const { ledger } = issue(policy, ctx)
    const write = { manifestId: 'manifest', operationId: 'op', artifact: 'report', baseline: '1',
      candidate: '2', beforeDigest: 'before', afterDigest: 'after', locations: ['C3'] }
    assert.equal(ledger.record(ctx, write), true)
    assert.equal(ledger.record(ctx, write), false)
    assert.ok(ledger.review(ctx, ['op']).ok)
    policy.update(ctx, { id: 'table' }, '2')
    const review = ledger.review(ctx, ['op'])
    assert.equal(review.ok, false)
    assert.ok(review.affected.some(row => row.operationId === 'op' && row.changed.includes('table')))
  }),
}
