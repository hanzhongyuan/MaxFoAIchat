import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { ContextBuilder, type ContextBlock, type ContextRef, type ContextScope,
  type SummaryItem, type SummaryQuery } from '../src/harness/context/index.ts'
import { boundary } from '../src/harness/context/policy.ts'

const ctx: ContextScope = {
  workId: 'report', runId: 'verify', actorId: 'editor', audience: ['editor'],
  taskId: 'check', model: 'local', protocol: 'chat', window: 4096, reserve: 768, inputLimit: 1800,
}
const rows: ContextBlock[] = Array.from({ length: 6 }, (_, index) => ({
  id: 'row-' + (index + 1), scope: 'main', version: '1', step: index + 1, kind: 'completed',
  dependsOn: [], text: ('底表第 ' + (index + 1) + ' 项已复核。').repeat(75),
}))

function key(ref: ContextRef) {
  return JSON.stringify([ref.scope, ref.id, ref.version])
}

function keys(items: SummaryItem[]) {
  return items.map(item => key(item.source)).sort()
}

function setup(t: TestContext) {
  const db = new SqliteStore()
  t.after(() => db.close())
  let clock = 10_000
  let calls = 0
  const revoked = new Set<string>()
  const now = () => clock
  const copies = new TemporaryCopies(db, { accountId: 'editor', deviceId: 'pc', authorize: () => true, now })
  const create = () => new ContextBuilder(db, {
    copies, now, authorize: (_, ref) => !revoked.has(key(ref)),
    compressionModel: { model: 'summary', protocol: 'chat', window: 8192, reserve: 512 },
    summarize: block => {
      calls++
      return (clock === 10_001 ? '早期' : '复核') + '结果 ' + block.id
    },
  })
  const builder = create()
  async function insert(blocks: ContextBlock[], inputLimit = ctx.inputLimit) {
    clock++
    const result = await builder.build({ ...ctx, inputLimit }, blocks)
    assert.equal(result.status, 'ready', JSON.stringify(result.gaps))
    assert.equal(result.compressed.length, blocks.length)
  }
  function collect(query: SummaryQuery = {}) {
    const prior = calls
    const reader = create()
    const all: SummaryItem[] = []
    const cursors = new Set<string>()
    let after = query.after
    do {
      const page = reader.page(ctx, { limit: 2, ...query, after })
      all.push(...page.items)
      if (!page.next) break
      assert.equal(page.next, page.items.at(-1)?.id)
      assert.ok(!cursors.has(page.next), '游标循环')
      cursors.add(page.next)
      after = page.next
    } while (after)
    assert.equal(calls, prior, '翻页不应重新压缩')
    return all
  }
  return { db, builder, insert, collect, revoked }
}

for (const [index, position] of [[1, '游标所在段'], [2, '下一页首段']] as const) {
  test('HX17 · 同一步的六段，翻页间仅重压' + position + '，续页不重不漏', async t => {
    const { builder, insert, collect } = setup(t)
    const tied = rows.map(row => ({ ...row, step: 10 }))
    await insert(tied)
    const initial = builder.page(ctx).items
    const first = builder.page(ctx, { limit: 2 })
    assert.equal(initial.length, tied.length)
    assert.equal(first.next, initial[1].id)
    const target = initial[index]
    const original = tied.find(row => row.id === target.source.id)!
    await insert([original], 1500)
    const refreshed = builder.page(ctx).items.find(item => item.source.id === target.source.id)!
    assert.notEqual(refreshed.id, target.id)
    assert.match(refreshed.summary, /复核结果/)
    assert.equal(builder.read(ctx, target.id).text, original.text)
    const rest = collect({ after: first.next })
    assert.deepEqual(keys([...first.items, ...rest]), keys(initial))
    if (index === 2) assert.ok(rest.some(item => item.id === refreshed.id))
  })
}

test('HX17 · 游标索引缺失不跳回首页，按原编号恢复后可续读', async t => {
  const { db, builder, insert, collect } = setup(t)
  await insert(rows)
  const after = builder.page(ctx, { limit: 2 }).next!
  const expected = collect({ after })
  assert.deepEqual(expected.map(item => item.step), [4, 3, 2, 1])
  // Fault injection only in this isolated in-memory index. All reads go through ContextBuilder.
  const bucket = 'harness.context.summaries.' + boundary(ctx)
  const prior = db.get(bucket, after)
  assert.ok(prior)
  db.delete(bucket, after)
  assert.equal(builder.read(ctx, after).status, 'unavailable')
  assert.deepEqual(builder.page(ctx, { after }), { items: [], next: undefined })
  db.set(bucket, after, prior)
  assert.deepEqual(collect({ after }), expected)
})

test('HX17 · 删除游标来源后不复活，同编号的另一范围仍可相邻插入', async t => {
  const { builder, insert, collect } = setup(t)
  await insert(rows)
  const first = builder.page(ctx, { limit: 2 })
  const cursor = first.items[1]
  assert.equal(cursor.step, 5)
  assert.ok(builder.setVersion(ctx, cursor.source, null))
  assert.equal(builder.read(ctx, cursor.id).status, 'unavailable')
  assert.equal(builder.setVersion(ctx, cursor.source, '2'), false)
  const other = { ...rows[4], scope: 'other', step: 4, text: '另一范围的同号原文。'.repeat(85) }
  await insert([other])
  const next = collect({ after: first.next, limit: 1 })
  assert.deepEqual(keys(next), [...rows.slice(0, 4), other].map(key).sort())
  const adjacent = next.find(item => item.source.scope === 'other')!
  assert.equal(builder.read(ctx, adjacent.id).text, other.text)
  assert.equal(collect().some(item => item.id === cursor.id), false)
})

test('HX17 · 同源摘要优先新结果，按关键词可查早期匹配，撤权阻断两份副本', async t => {
  const { builder, insert, collect, revoked } = setup(t)
  await insert(rows)
  const original = collect()
  await insert(rows, 1500)
  const current = collect({ limit: 1 })
  assert.deepEqual(keys(current), keys(original))
  assert.ok(current.every(item => item.summary.startsWith('复核结果')))
  assert.deepEqual(collect({ query: '早期', limit: 1 }), original)
  const cursor = current[1]
  revoked.add(key(cursor.source))
  assert.equal(builder.read(ctx, original[1].id).status, 'unavailable')
  assert.equal(builder.read(ctx, cursor.id).status, 'unavailable')
  assert.deepEqual(collect({ after: cursor.id }), current.slice(2))
  for (const query of ['早期', '复核', '结果']) {
    const matches = collect({ fromStep: 3, toStep: 6, query, limit: 1 })
    assert.deepEqual(matches.map(item => item.step), [6, 4, 3])
  }
  assert.deepEqual(collect({ after: 'unknown' }), [])
})
