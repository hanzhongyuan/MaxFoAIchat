import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { revision } from '../../evals/tables/source.ts'
import { fingerprint } from '../../review/bridge.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import type { Query, Output } from '../sql-additional/query.ts'
import { excluded, sources } from './source.ts'
import { prepare, scenario, verifyReference } from './cases.ts'

export const suite = 'zh-sheets-extra'
export async function preflight() {
  const loaded = sources()
  const items = loaded.selected.map(prepare)
  for (const item of items) {
    const test = scenario(item)
    const tool = test.tools![0]
    const answer = JSON.stringify(item.expected)
    let seq = 0
    async function execute(args: Query) {
      const output = await tool.execute(args) as Output
      const receipt = 'check-' + ++seq
      return { name: tool.name, args, output, receipt, operationId: receipt, status: 'succeeded' }
    }
    try {
      assert.equal((await test.score(answer, [])).passed, false)
      const wrong = structuredClone(item.reference[0])
      if (wrong.filters.length) wrong.filters.pop()
      else delete wrong.groupBy
      const first = await execute(wrong)
      assert.equal((await test.score(answer, [first])).passed, false)
      const evidence = []
      for (const query of item.reference) evidence.push(await execute(query))
      verifyReference(item, evidence.map(c => c.output))
      if ([1010, 973].includes(item.sourceId)) assert.deepEqual(first.output, evidence[0].output)
      const full = [first, ...evidence]
      const fakeReceipt = structuredClone(full)
      fakeReceipt[1].receipt = 'incorrect'
      assert.equal((await test.score(answer, fakeReceipt)).passed, false)
      const modified = structuredClone(full)
      modified[1].output.rows = []
      assert.equal((await test.score(answer, modified)).passed, false)
      assert.equal((await test.score('null', full)).passed, false)
      assert.equal((await test.score(answer, full)).passed, true)
    } finally { test.close!() }
  }
  const files = ['source.ts', 'cases.ts', 'preflight.ts', 'run.ts', '../sql-additional/query.ts',
    '../zh-table-discovery/run.ts', '../../evals/engine.ts', '../../evals/tables/source.ts',
    '../../review/bridge.ts', '../../wait-for-reply.ts']
  const plan = {
    suite, dataset: 'wenge-research/TableEval', license: 'Apache-2.0', revision, sha256: loaded.sha256, excluded,
    deliveryMode: 'discover', encoder: embeddingInfo(), attemptsPerCase: 1, controlsPerCase: 6,
    limits: { models: 12, tools: 48, activeMs: 1_200_000 },
    digests: Object.fromEntries(files.map(path => [path, fingerprint(readFileSync(new URL(path, import.meta.url), 'utf8'))])),
    cases: items.map(({ id, desk, sourceId, tableId, sourceDigest, prompt, table, reference, expected }) => ({
      id, desk, sourceId, tableId, sourceDigest, rows: table.rows.length,
      input: fingerprint(JSON.stringify({ prompt, table })), rubric: fingerprint(JSON.stringify({ reference, expected })),
    })),
  }
  return { plan, items }
}
