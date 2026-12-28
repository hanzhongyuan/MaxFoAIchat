import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MemoryManager, type MemoryCandidate, type MemoryContext } from '../src/harness/memory/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx: MemoryContext = { actorId: 'owner', scopeId: 'room', purpose: 'chat' }
const rule = (days: number) => ({ text: `对账单保留${days}天`, topic: '保留期', value: days, unit: '天' })

function database(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-memory-replace-'))
  let store: SqliteStore | undefined
  t.after(() => {
    store?.close()
    dir.remove()
  })
  return () => {
    store?.close()
    store = SqliteStore.forAccount(dir.path, ctx.actorId)
    return new MemoryManager(store, { authorize: () => true })
  }
}

function confirm(manager: MemoryManager, draft: MemoryCandidate, scope = ctx) {
  return manager.confirm(scope, draft.id, draft.version)
}

function prepare(manager: MemoryManager, scope = ctx) {
  manager.ensureScope(scope)
  const prior = confirm(manager, manager.propose(scope, rule(31), { operationId: 'original' }), scope)
  const target = { id: prior.id, version: prior.version }
  const input = { ...rule(73), relations: [{ ...target, kind: 'replaces' as const }] }
  const draft = manager.propose(scope, input, { operationId: 'replace' })
  return { prior, target, input, draft }
}

test('记忆重开 · 已确认的替代可重试，另一份同值候选不能再次替代同一版本', t => {
  const open = database(t)
  const first = open()
  const { prior, input, draft } = prepare(first)
  const competing = first.propose(ctx, input, { operationId: 'competing' })
  assert.notEqual(competing.recordId, draft.recordId)
  const winner = confirm(first, draft)

  const resumed = open()
  assert.deepEqual(confirm(resumed, draft), winner)
  assert.throws(() => confirm(resumed, competing), { code: /^(changed|conflict)$/ })

  const checked = open()
  assert.deepEqual(checked.list(ctx), [winner])
  assert.deepEqual(checked.basis(ctx).references, [{ scopeId: ctx.scopeId, id: winner.id, version: winner.version }])
  assert.deepEqual(checked.history(ctx, winner.id), [winner])
  assert.deepEqual(checked.history(ctx, prior.id), [prior])
  assert.deepEqual(checked.history(ctx, competing.recordId), [])
})

test('记忆重开 · 两个范围使用相同主题和操作编号，各自确认本范围的替代', t => {
  const open = database(t)
  const first = open()
  const other = { ...ctx, scopeId: 'other' }
  const a = prepare(first)
  const b = prepare(first, other)
  const currentA = confirm(first, a.draft)

  const resumed = open()
  assert.deepEqual(resumed.list(other), [b.prior])
  assert.throws(() => confirm(resumed, b.draft, ctx), { code: 'changed' })
  const currentB = confirm(resumed, b.draft, other)
  assert.deepEqual(resumed.list(ctx), [currentA])
  assert.deepEqual(resumed.list(other), [currentB])
})

test('记忆重开 · 普通关联可引用被替代的记录，旧规则仍只在历史中可读', t => {
  const open = database(t)
  const first = open()
  const { target, prior, draft } = prepare(first)
  const current = confirm(first, draft)

  const resumed = open()
  const relations = [{ ...target, kind: 'related' as const }]
  const note = confirm(resumed, resumed.propose(ctx, { text: '旧版对账单归档说明', relations }))

  const checked = open()
  assert.deepEqual(checked.read(ctx, note.id)?.relations, relations)
  assert.deepEqual(checked.read(ctx, current.id), current)
  assert.equal(checked.read(ctx, prior.id), undefined)
  assert.deepEqual(checked.read(ctx, prior.id, prior.version), prior)
})
