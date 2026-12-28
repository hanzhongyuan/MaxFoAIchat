import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { MemoryManager, type MemoryCandidate, type MemoryContext } from '../src/harness/memory/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx: MemoryContext = { actorId: 'owner', scopeId: 'room', purpose: 'chat' }

function fixture(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const manager = new MemoryManager(store, {
    authorize: () => true,
    analyze: async source => [{ quote: source.text, topic: '对账单' }],
    compare: async () => 'conflict'
  })
  manager.ensureScope(ctx)
  const confirm = (candidate: MemoryCandidate) => manager.confirm(ctx, candidate.id, candidate.version)
  return { manager, confirm }
}

async function reviewedConflict(t: TestContext) {
  const { manager, confirm } = fixture(t)
  const prior = confirm(manager.propose(ctx, { text: '对账单的保留期为31天' }))
  const source = { id: 'message', version: 1, speaker: 'owner', text: '对账单的保留期为73天' }
  const [suggestion] = await manager.analyze(ctx, source)
  const { text, topic, kind, reviews } = suggestion
  const draft = manager.propose(ctx, { text, topic, kind }, { originId: source.id, reviews })
  assert.deepEqual(draft.reviews, [{ id: prior.id, version: prior.version, kind: 'conflict' }])
  assert.throws(() => confirm(draft), { code: 'conflict' })
  return { manager, confirm, prior, draft }
}

for (const [change, text] of [
  ['仅添句号', '对账单的保留期为73天。'],
  ['改写期限', '对账单应当保留90天']
]) {
  test(`记忆改稿 · ${change}不能解除与已确认条目的审查冲突`, async t => {
    const { manager, confirm, prior, draft } = await reviewedConflict(t)
    const amended = manager.amend(ctx, draft.id, draft.version, { text, topic: draft.topic })
    assert.throws(() => confirm(amended), { code: 'conflict' })
    assert.deepEqual(manager.list(ctx), [prior])
    assert.deepEqual(manager.pending(ctx), [amended])
  })
}

test('记忆改稿 · 清空原数值的文字编辑不能解除已知的结构化冲突', t => {
  const { manager, confirm } = fixture(t)
  const rule = (days: number) => ({ text: `对账单的保留期为${days}天`, topic: '保留期', value: days, unit: '天' })
  const prior = confirm(manager.propose(ctx, rule(31)))
  const draft = manager.propose(ctx, rule(73))
  assert.equal(draft.comparisons[0].kind, 'conflict')
  assert.throws(() => confirm(draft), { code: 'conflict' })
  const amended = manager.amend(ctx, draft.id, draft.version, { text: draft.text + '。' })
  assert.throws(() => confirm(amended), { code: 'conflict' })
  assert.deepEqual(manager.list(ctx), [prior])
})

test('记忆改稿 · 指明替代的旧版本后可确认，当前只采用新规则', async t => {
  const { manager, confirm, prior, draft } = await reviewedConflict(t)
  const replacement = manager.amend(ctx, draft.id, draft.version, {
    relations: [{ id: prior.id, version: prior.version, kind: 'replaces' }]
  })
  const current = confirm(replacement)
  assert.deepEqual(manager.list(ctx), [current])
  assert.equal(current.text, draft.text)
})

test('记忆改稿 · 无冲突候选仍可编辑并按新版本确认', t => {
  const { manager, confirm } = fixture(t)
  const draft = manager.propose(ctx, { text: '周报列出进度' })
  const amended = manager.amend(ctx, draft.id, draft.version, { text: '周报列出进度及风险' })
  assert.throws(() => confirm(draft), { code: 'changed' })
  assert.equal(confirm(amended).text, '周报列出进度及风险')
  assert.deepEqual(manager.pending(ctx), [])
})
