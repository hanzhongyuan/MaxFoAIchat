// Post-run diagnostic on recorded queries. No new responses or model score.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ToolManager } from '../../../src/harness/tools/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { unitVector } from '../../../src/harness/rag/rank.ts'
import { businessRef, type EvalResult } from '../../evals/engine.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { questions, scenario } from './cases.ts'
import { load } from './source.ts'

delete process.env.MAXFO_VECTORS_FILE
const [run] = process.argv.slice(2)
assert.match(run, /^run-[A-Za-z0-9_-]{6}$/)
const root = resolve('artifacts/multilingual-discovery', run)
assert.equal(root, realpathSync.native(root))
const read = (name: string) => JSON.parse(readFileSync(join(root, name), 'utf8'))
assert.deepEqual(embeddingInfo(), read('plan.json').plan.encoder)
const { questions: raw, keys } = load()
const rows = questions.map(q => {
  const { result }: { result: EvalResult } = read('results/' + q.id + '.json')
  assert.equal(result.id, q.id)
  const wanted = [...new Set((keys.get(q.sourceId)?.ground_truth ?? [])
    .map(x => Object.keys(x)[0].replaceAll('.', '_')))]
  const db = new SqliteStore(':memory:')
  try {
    const task = scenario(q)
    const managers = [undefined, embed].map(encoder => {
      const manager = new ToolManager(db, { authorize: () => true, embed: encoder })
      for (const { name, description, inputSchema } of task.tools!) {
        const ref = manager.register({ name, description, inputSchema, service: 'eval', bindingRef: 'eval-fixture',
          version: '1', effect: 'read', execute: async () => { throw new Error('retrieval only') } })
        assert.equal(ref, businessRef(name))
      }
      return manager
    })
    const ctx = { taskId: q.id, actorId: 'check', runId: 'offline', main: true }
    const rank = (query: string, service?: string) => {
      const [lexical, actual] = managers.map(manager => manager.search(ctx, query, { service }).map(t => t.name))
      const recalled = (list: string[]) => wanted.length ? wanted.every(name => list.includes(name)) : null
      return { query, mode: !query.trim() ? 'directory' : unitVector(embed(query)) ? 'has-vector' : 'no-vector',
        lexical, actual, lexicalHit: recalled(lexical), actualHit: recalled(actual) }
    }
    const searches = result.trace.flatMap(({ kind, status, args, output }) => {
      if (kind !== 'catalog' || typeof args.query !== 'string' || status !== 'succeeded') return []
      const item = rank(args.query, typeof args.service === 'string' ? args.service : undefined)
      assert.ok(Array.isArray(output))
      assert.deepEqual(item.actual, output.map(t => t.name), q.id)
      return [item]
    })
    const calls = result.trace.filter(c => c.kind === 'business')
    const loaded = new Set<string>()
    for (const op of result.trace) {
      if (op.kind === 'catalog' && op.status === 'succeeded' && typeof op.args.ref === 'string') loaded.add(op.args.ref)
      if (op.kind === 'business') assert.ok(loaded.has(op.ref!), 'unloaded business operation ' + q.id)
    }
    return { id: q.id, sourceId: q.sourceId, language: q.language, wanted, searches,
      initial: rank(raw.get(q.sourceId)!.question[0][0].content),
      successes: calls.filter(c => c.status === 'succeeded' && c.receipt === c.operationId).length,
      business: result.businessScore!.passed, strict: result.score.passed }
  } finally { db.close() }
})
const all = rows.flatMap(r => r.searches)
const positives = rows.filter(r => r.wanted.length)
const totals = {
  operations: all.length, emptyResults: all.filter(s => !s.actual.length).length,
  directory: all.filter(s => s.mode === 'directory').length,
  hasVector: all.filter(s => s.mode === 'has-vector').length,
  noVector: all.filter(s => s.mode === 'no-vector').length,
  changedRankOrSet: all.filter(s => s.lexical.join() !== s.actual.join()).length,
  positives: positives.length,
  exactUserText: positives.filter(r => r.initial.actualHit).length,
  exactUserTextLexical: positives.filter(r => r.initial.lexicalHit).length,
  firstQuery: positives.filter(r => r.searches[0]?.actualHit).length,
  firstQueryLexical: positives.filter(r => r.searches[0]?.lexicalHit).length,
  anyQuery: positives.filter(r => r.searches.some(s => s.actualHit)).length,
  anyQueryLexical: positives.filter(r => r.searches.some(s => s.lexicalHit)).length,
  receipts: rows.reduce((n, r) => n + r.successes, 0),
  businessExcludingConflict: rows.filter(r => r.id !== 'q10' && r.business).length,
}
const report = { source: fingerprint(readFileSync(import.meta.filename)), rows, totals }
const file = join(root, 'retrieval.json')
if (existsSync(file)) assert.deepEqual(report, read('retrieval.json'))
else writeNew(file, report)
console.log(totals)
