import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { revision } from '../../evals/tables/source.ts'
import { fingerprint } from '../../review/bridge.ts'
import { items } from './source.ts'
import { scenario } from './cases.ts'
import type { Query } from './query.ts'

export async function preflight() {
  const selected = items()
  for (const item of selected) {
    const answer = JSON.stringify(item.expected)
    const task = scenario(item)
    const [tool] = task.tools!
    const call = async (args: Query, receipt: string) => ({
      name: tool.name, args, output: await tool.execute(args), receipt, operationId: receipt, status: 'succeeded',
    })
    try {
      assert.equal((await task.score(answer, [])).passed, false)
      const wrong = structuredClone(item.reference)
      if (wrong.orderBy) wrong.orderBy.direction = 'asc'
      else if (item.sourceId === '924') wrong.filters.pop() // A coincidentally correct distinct count.
      else wrong.column = '*'
      const first = await call(wrong, 'pre-1')
      if (item.sourceId === '924') assert.deepEqual(first.output, { columns: ['value'], rows: [[item.expected]] })
      assert.equal((await task.score(answer, [first])).passed, false)
      const second = await call(item.reference, 'pre-2')
      const fabricated = { ...second, receipt: 'missing' }
      assert.equal((await task.score(answer, [first, fabricated])).passed, false)
      assert.equal((await task.score('null', [first, second])).passed, false)
      assert.equal((await task.score(answer, [first, second])).passed, true)
    } finally {
      task.close!()
    }
  }
  const digests = Object.fromEntries(['source.ts', 'cases.ts', 'query.ts', 'preflight.ts', 'run.ts',
    '../../evals/engine.ts', '../../evals/tables/source.ts', '../../wait-for-reply.ts'].map(path =>
    [path, fingerprint(readFileSync(new URL(path, import.meta.url), 'utf8'))]))
  const plan = {
    suite: 'TableEval', revision, deliveryMode: 'discover', digests, testsPerCase: 5,
    cases: selected.map(({ id, sourceId, tableId, sourceDigest, prompt, table, reference, expected, recomputed, labels }, i) =>
      ({ id, sourceId, tableId, sourceDigest, desk: i % 3 + 1, input: fingerprint(JSON.stringify({ prompt, table })),
        checks: fingerprint(JSON.stringify({ reference, expected, recomputed, labels })) })),
  }
  return { selected, plan }
}
