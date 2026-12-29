import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { MemoryManager, type MemoryCandidate, type MemoryRevision } from '../../memory/index.ts'

const ctx = { actorId: 'author', scopeId: 'annual-report', purpose: 'chat' }
const policy = { authorize: () => true, now: () => 100 }

async function withMemory(run: (memory: MemoryManager, confirm: (draft: MemoryCandidate) => MemoryRevision) =>
  void | Promise<void>) {
  const store = new SqliteStore()
  try {
    const memory = new MemoryManager(store, policy)
    memory.ensureScope(ctx)
    await run(memory, draft => memory.confirm(ctx, draft.id, draft.version))
  } finally { store.close() }
}

export const cases = {
  '待确认内容不进入检索，确认后可按原文找回': () => withMemory(async (memory, confirm) => {
    const text = '周报用横向页面'
    const draft = memory.propose(ctx, { text })
    assert.ok(memory.pending(ctx).some(item => item.id === draft.id))
    assert.deepEqual(memory.lookup(ctx, text).items, [])
    const saved = confirm(draft)
    assert.equal(memory.lookup(ctx, text).items.find(item => item.id === saved.id)?.text, text)
    assert.ok((await memory.search(ctx, text)).some(item => item.id === saved.id))
    assert.deepEqual(memory.pending(ctx), [])
  }),
  '改稿保留历史，确认删除后检索不再返回原记录': () => withMemory((memory, confirm) => {
    const first = confirm(memory.propose(ctx, { text: '收入单位为元' }))
    const next = confirm(memory.edit(ctx, first.id, first.version, { text: '收入单位为万元' }))
    assert.equal(next.id, first.id)
    assert.ok(next.version > first.version)
    assert.equal(memory.read(ctx, first.id, first.version)?.text, '收入单位为元')
    assert.equal(memory.read(ctx, first.id)?.text, '收入单位为万元')
    confirm(memory.requestDelete(ctx, next.id, next.version))
    assert.equal(memory.read(ctx, next.id), undefined)
    assert.deepEqual(memory.lookup(ctx, next.id).items, [])
  }),
  '换代继续读取已确认条目和未决修改': () => withMemory((memory, confirm) => {
    const saved = confirm(memory.propose(ctx, { text: '使用中文' }))
    const draft = memory.edit(ctx, saved.id, saved.version, { text: '使用中英文' })
    const next = memory.replace(ctx, policy)
    assert.equal(next.read(ctx, saved.id)?.text, '使用中文')
    assert.ok(next.pending(ctx).some(item => item.id === draft.id))
    next.confirm(ctx, draft.id, draft.version)
    assert.equal(next.read(ctx, saved.id)?.text, '使用中英文')
  }),
}
