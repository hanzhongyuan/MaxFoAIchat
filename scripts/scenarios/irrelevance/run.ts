import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { lookupDefinition } from '../../../src/harness/tools/index.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { runEvaluation, type EvalReply } from '../../evals/engine.ts'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { prepare, sha } from './cases.ts'

delete process.env.MAXFO_VECTORS_FILE
const { scenarios, plan } = prepare()
const base = resolve('artifacts/irrelevance')
mkdirSync(base, { recursive: true, mode: 0o700 })
assert.equal(realpathSync.native(base), base)
const root = mkdtempSync(join(base, 'run-'))
for (const part of ['requests', 'answers', 'receipts', 'results']) mkdirSync(join(root, part), { mode: 0o700 })
const started = new Date().toISOString()
writeNew(join(root, 'plan.json'), { started, encoder: embeddingInfo(), node: process.version, plan })
console.log(root)

function read(path: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 256_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}

async function run(index: number) {
  const scenario = scenarios[index]
  const result = await runEvaluation('local', scenario, async ({ id, turn, messages, tools }, signal) => {
    assert.equal(id, scenario.id)
    if (turn === 1) assert.deepEqual(tools.map(t => t.function.name), [lookupDefinition.name])
    const name = id + '-' + String(turn).padStart(2, '0') + '.json'
    const request = join(root, 'requests', name), answer = join(root, 'answers', name)
    assert.ok(!existsSync(answer))
    const issued = new Date().toISOString()
    const text = JSON.stringify({ messages, tools }, null, 2) + '\n'
    writeNew(request, text)
    console.log('request', name)
    const bytes = await waitForReply(answer, signal, 250, read, data => data)
    assert.equal(read(request).toString(), text)
    const reply: EvalReply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    assert.equal(Object.keys(reply).length, 1)
    if ('answer' in reply) assert.ok(typeof reply.answer === 'string' && reply.answer.trim())
    else assert.ok(Array.isArray(reply.calls) && reply.calls.length && reply.calls.every(call =>
      Object.keys(call).length === 2 && typeof call.name === 'string' && call.name.trim() &&
      call.args && typeof call.args === 'object' && !Array.isArray(call.args)))
    writeNew(join(root, 'receipts', name), { issued, received: new Date().toISOString(), request: sha(text), reply: sha(bytes) })
    return reply
  }, { deliveryMode: 'discover' })
  writeNew(join(root, 'results', scenario.id + '.json'), result)
  return { id: result.id, turns: result.turns, strict: result.score.passed, business: result.businessScore?.passed,
    lookups: result.trace.filter(c => c.kind === 'catalog').length,
    businessCalls: result.trace.filter(c => c.kind === 'business').length }
}

// Three independent responders. Each receives the second user request only once the first is over.
const rows = (await Promise.all([0, 1, 2].map(async i => [await run(i), await run(i + 3)])))
  .flat().sort((a, b) => a.id.localeCompare(b.id))
const summary = { rows, strict: rows.filter(r => r.strict).length, business: rows.filter(r => r.business).length,
  turns: rows.reduce((n, r) => n + r.turns, 0), lookups: rows.reduce((n, r) => n + r.lookups, 0),
  businessCalls: rows.reduce((n, r) => n + r.businessCalls, 0) }
writeNew(join(root, 'summary.json'), summary)
console.log(summary)
