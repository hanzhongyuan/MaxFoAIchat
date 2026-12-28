import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { ContextBuilder, type ContextBlock, type ContextScope } from '../src/harness/context/index.ts'

const ctx: ContextScope = {
  workId: 'w', taskId: 't', runId: 'r', actorId: 'a', model: 'same', protocol: 'p',
  audience: ['a'], window: 4096, reserve: 768, inputLimit: 1800,
}

const clocks = [
  ['每次前进 1 毫秒', [1]],
  ['同一毫秒', [0]],
  ['隔次前进 1 毫秒', [1, 0]],
  ['每次回拨 1 毫秒', [-1]],
] as const

for (const [mode, ticks] of clocks) {
  test('HX17 · ' + mode + '，同一步号的局部重压不能改变游标两侧的来源集合', async () => {
    const issues: { step?: number; target: string; limit: number; received: string[] }[] = []
    let checked = 0
    for (const step of [0, 10, undefined]) {
      const rows: ContextBlock[] = Array.from({ length: 6 }, (_, index) => ({
        id: 'r' + (index + 1), step, version: '1', scope: 'main', kind: 'completed', dependsOn: [],
        text: ('source ' + index + ' ').repeat(180),
      }))
      const expected = rows.map(row => row.id).sort()
      // Each position starts with a fresh archive. Step 0 also covers the implicit default.
      for (const target of rows) {
        const db = new SqliteStore()
        try {
          let clock = 10_000
          const now = () => clock
          const copies = new TemporaryCopies(db, { accountId: 'editor', deviceId: 'pc', authorize: () => true, now })
          const builder = new ContextBuilder(db, {
            copies, now, authorize: () => true,
            compressionModel: { model: 'mini', protocol: 'comp', window: 8192, reserve: 1024 },
            summarize: block => '已核对 ' + block.id,
          })
          const initial = await builder.build(ctx, rows)
          assert.equal(initial.status, 'ready')
          assert.equal(initial.compressed.length, rows.length)
          let turn = 0
          for (const limit of [1500, 1550, 1600, 1650, 1700, 1750]) {
            const first = builder.page(ctx, { limit: 2 })
            assert.equal(first.items.length, 2)
            assert.equal(first.next, first.items[1].id)
            clock += ticks[turn++ % ticks.length]
            const rebuilt = await builder.build({ ...ctx, inputLimit: limit }, [target])
            assert.equal(rebuilt.status, 'ready')
            assert.deepEqual(rebuilt.compressed, [target.id])
            const rest = builder.page(ctx, { after: first.next })
            const received = [...first.items, ...rest.items].map(item => item.source.id)
            if (received.length !== expected.length || received.toSorted().some((id, i) => id !== expected[i])) {
              issues.push({ step, target: target.id, limit, received })
            }
            checked++
          }
        } finally {
          db.close()
        }
      }
    }
    assert.equal(checked, 108)
    assert.deepEqual(issues, [])
  })
}
