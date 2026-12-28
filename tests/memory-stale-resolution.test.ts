import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { MemoryManager, type MemoryCandidate, type MemoryContext } from '../src/harness/memory/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx: MemoryContext = { actorId: 'owner', scopeId: 'room', purpose: 'chat' }
const other = { ...ctx, scopeId: 'other' }
const rule = (days: number) => ({ text: `对账单保留${days}天`, topic: '保留期', value: days, unit: '天' })

function fixture(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const manager = new MemoryManager(store, { authorize: () => true })
  manager.ensureScope(ctx)
  const confirm = (candidate: MemoryCandidate, scope = ctx) =>
    manager.confirm(scope, candidate.id, candidate.version)
  const prior = confirm(manager.propose(ctx, rule(31)))
  const draft = manager.propose(ctx, rule(73))
  assert.throws(() => confirm(draft), { code: 'conflict' })
  const replacement = manager.amend(ctx, draft.id, draft.version, {
    text: '对账单应保留73天', value: 73, unit: '天',
    relations: [{ id: prior.id, version: prior.version, kind: 'replaces' }]
  })
  assert.deepEqual(replacement.reviews, [{ id: prior.id, version: 1, kind: 'conflict' }])
  assert.throws(() => confirm(draft), { code: 'changed' })
  return { manager, confirm, prior, replacement }
}

test('替代改稿 · 原条目升至 v2 后，指向 v1 的候选不能覆盖新版', t => {
  const { manager, confirm, prior, replacement } = fixture(t)
  const updated = confirm(manager.edit(ctx, prior.id, prior.version, rule(90)))
  assert.equal(updated.version, 2)
  assert.throws(() => confirm(replacement), { code: 'changed' })
  assert.deepEqual(manager.list(ctx), [updated])
  assert.deepEqual(manager.history(ctx, replacement.recordId), [])
})

test('替代改稿 · 删除原条目一并撤掉替代候选，其他范围的同主题记录不能使其复活', t => {
  const { manager, confirm, prior, replacement } = fixture(t)
  const deletion = manager.requestDelete(ctx, prior.id, prior.version)
  assert.deepEqual(deletion.impact?.pendingVersions, [[replacement.id, replacement.version]])
  confirm(deletion)
  assert.deepEqual(manager.pending(ctx), [])
  manager.ensureScope(other)
  const separate = confirm(manager.propose(other, rule(31)), other)
  assert.throws(() => confirm(replacement), { code: 'changed' })
  assert.deepEqual(manager.list(ctx), [])
  assert.deepEqual(manager.list(other), [separate])
})

for (const days of [90, 73]) {
  test(`替代改稿 · 另一候选先替代 v1 为 ${days} 天后，只能采用先确认的规则`, t => {
    const { manager, confirm, replacement } = fixture(t)
    const winner = confirm(manager.propose(ctx, { ...rule(days), relations: replacement.relations }))
    assert.notEqual(winner.id, replacement.recordId)
    assert.deepEqual(manager.list(ctx), [winner])
    assert.throws(() => confirm(replacement), { code: /^(changed|conflict)$/ })
    assert.deepEqual(manager.list(ctx), [winner])
    assert.deepEqual(manager.history(ctx, replacement.recordId), [])
  })
}

test('替代改稿 · 其他范围新建同主题规则不妨碍本范围仍有效的替代', t => {
  const { manager, confirm, replacement } = fixture(t)
  manager.ensureScope(other)
  const separate = confirm(manager.propose(other, rule(90)), other)
  assert.throws(() => confirm(replacement, other), { code: 'changed' })
  const current = confirm(replacement)
  assert.equal(current.value, 73)
  assert.deepEqual(manager.list(ctx), [current])
  assert.deepEqual(manager.list(other), [separate])
})
