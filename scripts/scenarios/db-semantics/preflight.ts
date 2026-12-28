import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { revision } from '../../evals/tables/source.ts'
import { fingerprint } from '../../review/bridge.ts'
import { exclusions, items, scenario } from './cases.ts'
import type { Query } from './query.ts'

// These direct checks run outside AgentLoop and never supply a model response.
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
      if (wrong.filters[0]?.op === '<') wrong.filters[0].op = '<='  // Same answer, different condition.
      else if (wrong.filters.length) wrong.filters = []
      else if (wrong.groupBy) wrong.groupBy.pop()
      else wrong.operation = 'count'
      const first = await call(wrong, 'pre-1')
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
  const digests = Object.fromEntries(['cases.ts', 'query.ts', 'preflight.ts', 'run.ts', '../../evals/engine.ts',
    '../../evals/tables/source.ts', '../../evals/dbbench/source.ts'].map(path =>
    [path, fingerprint(readFileSync(new URL(path, import.meta.url), 'utf8'))]))
  const plan = {
    suite: 'TableEval', revision, deliveryMode: 'discover', digests, excludedDBBench: exclusions(),
    testsPerCase: 5, cases: selected.map(({ id, sourceId, tableId, sourceDigest, prompt, table, reference, expected }) =>
      ({ id, sourceId, tableId, sourceDigest, input: fingerprint(JSON.stringify({ prompt, table })),
        checks: fingerprint(JSON.stringify({ reference, expected })) })),
  }
  return { selected, plan }
}
