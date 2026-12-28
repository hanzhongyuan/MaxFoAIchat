import assert from 'node:assert/strict'
import { join } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { cache, reports, sha256, source } from './data.ts'
import { runCase, type Trace } from './engine.ts'
import { decode, planFor, read } from './run.ts'
import { score, summarize } from './score.ts'

// Replay is a consistency check of the captured exchange, never a second trial.
function stable(trace: Trace) {
  const { accountId, workId, manifest, transmission, modelRequest, ...data } = trace
  return data
}

export async function verify(tag: string) {
  assert.match(tag, /^run-[a-zA-Z0-9]{6}$/)
  const out = join(reports, tag)
  const json = (name: string) => JSON.parse(read(join(out, name + '.json')).toString('utf8'))
  const plan = json('plan')
  const { cases, sample, k } = planFor(plan.k)
  const report = json('report')
  assert.deepEqual(plan, { startedAt: report.startedAt, source, sample, k, mode: 'local-file' })
  assert.equal(report.tag, tag)
  assert.deepEqual(report.source, source)
  assert.deepEqual(report.sample, sample)
  assert.equal(report.k, k)
  assert.deepEqual(report.failed, [])
  assert.equal(report.results.length, sample.length)
  const identities = new Set<string>()
  const results = []
  for (const [i, { input, key }] of cases.entries()) {
    const slot = 'q' + (i + 1)
    const dir = join(cache, tag, slot)
    const row = json(slot)
    assert.equal(row.slot, slot)
    assert(plan.startedAt <= row.issuedAt && row.issuedAt <= row.receivedAt && row.receivedAt <= report.finishedAt)
    const request = read(join(dir, 'request.json'))
    const answer = read(join(dir, 'answer.json'))
    assert.equal(row.requestHash, sha256(request))
    assert.equal(row.answerHash, sha256(answer))
    const trace: Trace = row.trace
    for (const id of [trace.accountId, trace.workId, trace.manifest, trace.transmission, trace.modelRequest]) {
      assert(id && !identities.has(id))
      identities.add(id)
    }
    const reconstructed = await runCase(input, async packet => {
      assert.deepEqual(packet, JSON.parse(request.toString('utf8')))
      return decode(answer)
    }, k)
    assert.deepEqual(stable(trace), stable(reconstructed))
    const grade = score(key, reconstructed)
    assert.deepEqual(row.grade, grade)
    assert.deepEqual(report.results[i], { slot, grade, dimensions: trace.vectorDimensions,
      gaps: trace.gaps, top: trace.top, delivered: trace.delivered, bm25Only: trace.bm25Only })
    results.push({ trace, grade })
  }
  assert.deepEqual(report.encoder, embeddingInfo())
  assert.deepEqual(report.summary, summarize(results))
  return { tag, verified: results.length, sha256: sha256(read(join(out, 'report.json'))), ...report.summary }
}

if (import.meta.main) console.log(await verify(process.argv[2]))
