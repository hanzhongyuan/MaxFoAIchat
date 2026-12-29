import assert from 'node:assert/strict'
import { ContextPolicy } from '../../context/policy.ts'
import { withContext } from './helpers/context.ts'

export const cases = {
  '分别核对读取和发送权限并拒绝过期输入': () => withContext((db, ctx) => {
    const policy = new ContextPolicy(db, { now: () => 100,
      authorize: (_, ref, action) => action === 'read' || ref.id === 'public' })
    const publicRef = { id: 'public', version: '1' }
    const internal = { id: 'internal', version: '3' }
    assert.equal(policy.allowed(ctx, [internal], 'read'), true)
    assert.equal(policy.allowed(ctx, [publicRef], 'send'), true)
    assert.equal(policy.allowed(ctx, [publicRef, internal], 'send'), false)
    assert.equal(policy.allowed(ctx, [{ ...publicRef, expiresAt: 100 }], 'read'), false)
  }),
  '版本更新使旧引用失效，删除标记阻止恢复': () => withContext((db, ctx) => {
    const policy = new ContextPolicy(db, { authorize: () => true })
    const source = { id: 'sales', scope: 'project', version: '1' }
    assert.equal(policy.update(ctx, source, '1'), true)
    assert.equal(policy.update(ctx, source, '2', '1'), true)
    assert.equal(policy.problem(ctx, source, 'send'), 'source-changed')
    const current = { ...source, version: '2' }
    assert.equal(policy.allowed(ctx, [current], 'send'), true)
    assert.equal(policy.update(ctx, current, null, '2'), true)
    assert.equal(policy.update(ctx, current, '2'), false)
    assert.equal(policy.allowed(ctx, [current], 'read'), false)
  }),
}
