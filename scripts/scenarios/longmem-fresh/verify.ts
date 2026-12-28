import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { writeNew } from '../../review/bridge.ts'
import { sha256, type Input, type Key } from '../longmem/data.ts'
import { read, decode } from '../longmem/run.ts'
import { score, summarize } from '../longmem/score.ts'
import { fusion, k, runCase, type Trace } from '../longmem-additional/engine.ts'
import { directory, inputs, keys } from './plan.ts'
import { assess, totals } from './assessment.ts'
import { design } from './run.ts'

function stable(trace: Trace) {
  const { accountId, workId, manifest, transmission, modelRequest, ...facts } = trace
  return facts
}

// Only original default-10 requests received live replies. Re-ranking is diagnostic.
function ranking(input: Input, key: Key, trace: Trace) {
  const entries = input.turns.map(({ key, date, role, content }, i) => {
    const body = ('[' + date + '] ' + role + '\n' + content).trim()
    const row = trace.writes[i]
    assert(row.key === key && row.sha256 === sha256(body))
    return { id: row.id, text: body + ' general', key, date, role }
  })
  const byId = new Map(entries.map(e => [e.id, e.key]))
  const list = (hits: {id: string}[]) => hits.map(h => byId.get(h.id)!)
  const now = list(rankHybrid(entries, input.question, { embed, ...fusion }))
  const old = list(rankHybrid(entries, input.question, { embed, k: 60 }))
  const lex = list(rankHybrid(entries, input.question))
  const actual = trace.top.map(h => h.key)
  const complete = trace.delivered.filter(d => d.complete).map(d => d.key)
  assert.deepEqual(now.slice(0, k), actual)
  assert.deepEqual(lex.slice(0, k), trace.bm25Only)
  const hit = (order: string[]) => key.evidence.filter(t => order.slice(0, k).includes(t))
  assert.deepEqual(hit(now), key.evidence.filter(t => actual.includes(t)))
  const rank = (order: string[], key: string) => order.indexOf(key) + 1 || null
  return {
    turns: entries.length, sessions: new Set(input.turns.map(t => t.session)).size,
    retrieved: actual.length, delivered: complete.length,
    assistantsInTop10: entries.filter(e => e.role === 'assistant' && actual.includes(e.key)).length,
    identicalOldOrder: actual.every((t, i) => t === old[i]) && old.slice(0, k).length === actual.length,
    evidence: key.evidence.map(t => ({
      key: t, date: entries.find(e => e.key === t)!.date,
      stage: !now.includes(t) ? 'no-rank' : !actual.includes(t) ? 'outside-top10' : !complete.includes(t) ? 'context' : 'complete',
      k5cos: rank(now, t), k60: rank(old, t), bm25: rank(lex, t), delivered: complete.includes(t),
    })),
  }
}

async function verify(tag: string) {
  assert.match(tag, /^run-[A-Za-z0-9]{6}$/)
  const out = join(directory, tag)
  const json = (path: string) => JSON.parse(read(join(out, path + '.json')).toString('utf8'))
  const plan = json('plan')
  const report = json('report')
  const { startedAt, finishedAt } = report
  const registered = design()
  assert.deepEqual(plan, { tag, startedAt, ...registered })
  assert.equal(report.tag, tag)
  const seal = json('sealed')
  assert.equal(seal.tag,tag)
  assert.equal(seal.sealedAt, report.sealedAt)
  assert(seal.sealedAt <= finishedAt)
  assert.equal(seal.planSha256,sha256(read(join(out,'plan.json'))))
  assert.deepEqual(seal.readerHashes,registered.blindGroups.map((_,i) =>
    sha256(read(join(out,'local','reader-' + (i+1) + '.json')))))
  assert.equal(seal.receipts.length,registered.sample.length)
  const refs = keys()
  const rows = []
  const seen = new Set<string>()
  let lastIssued = startedAt, firstReceived = finishedAt
  for (const [index, input] of inputs().entries()) {
    const slot = 'q' + (index + 1)
    const row = json(slot)
    const trace: Trace = row.trace
    const bytes = read(join(out, 'local', slot, 'request.json'))
    const response = read(join(out, 'local', slot, 'answer.json'))
    assert(row.slot === slot && row.requestHash === sha256(bytes) && row.answerHash === sha256(response))
    assert(startedAt <= row.issuedAt && row.issuedAt <= row.receivedAt && row.receivedAt <= finishedAt)
    assert(row.receivedAt <= seal.sealedAt)
    assert.deepEqual(seal.receipts[index],{slot,requestHash:row.requestHash,answerHash:row.answerHash,
      receiptSha256:sha256(read(join(out,slot+'.json')))})
    if (row.issuedAt > lastIssued) lastIssued = row.issuedAt
    if (row.receivedAt < firstReceived) firstReceived = row.receivedAt
    for (const id of [trace.accountId, trace.workId, trace.transmission, trace.manifest, trace.modelRequest]) {
      assert(id && !seen.has(id))
      seen.add(id)
    }
    const reader: number = plan.blindGroups.findIndex((group: string[]) => group.includes(slot)) + 1
    assert(reader >= 1 && reader <= 4)
    const group = json('local/reader-' + reader)
    assert.deepEqual(Object.keys(group).sort(), [...plan.blindGroups[reader-1]].sort())
    assert.equal(group[slot], decode(response))
    assert.equal(trace.requestDigest, sha256(JSON.stringify(JSON.parse(bytes.toString('utf8')))))
    const replay = await runCase(input, async packet => {
      assert.deepEqual(packet, JSON.parse(bytes.toString('utf8')))
      return group[slot]
    })
    assert.deepEqual(stable(replay), stable(trace))
    const grade = score(refs[index], replay)
    const assessment = assess(input,grade,trace,JSON.parse(bytes.toString('utf8')))
    assert.deepEqual(report.results[index], {
      assessment,
      slot, grade, dimensions: trace.vectorDimensions, gaps: trace.gaps,
      top: trace.top.map(h => h.key), complete: trace.delivered.filter(d => d.complete).map(d => d.key),
    })
    rows.push({ slot, trace, grade, assessment, ranks: ranking(input, refs[index], replay) })
  }
  assert.equal(rows.length, report.results.length)
  assert.deepEqual(report.summary, summarize(rows))
  assert.deepEqual(report.metrics, totals(rows.map(r => r.assessment)))
  const overlapMs = Date.parse(firstReceived) - Date.parse(lastIssued)
  assert(overlapMs > 0)
  const proof = {
    tag, verified: rows.length, sealSha256:sha256(read(join(out,'sealed.json'))), reportSha256: sha256(read(join(out,'report.json'))), overlapMs,
    totalSessions: rows.reduce((sum, r) => sum + r.ranks.sessions, 0),
    sessionsCovered: rows.reduce((sum, r) => sum + r.grade.delivered!.sessions, 0),
    requested: rows.reduce((sum, r) => sum + r.ranks.retrieved, 0),
    delivered: rows.reduce((sum, r) => sum + r.ranks.delivered, 0),
    rankings: rows.map(({ slot, ranks }) => ({ slot, ...ranks })),
  }
  const losses = proof.rankings.flatMap(r=>r.evidence.filter(e=>e.stage !== 'complete'))
  assert.equal(losses.length, report.summary.required - report.summary.delivered)
  assert.equal(losses.filter(e => e.stage === 'context').length, report.metrics.contextLoss)
  if (process.argv[3] === '--save') writeNew(join(out,'verification.json'),proof)
  else assert.deepEqual(json('verification'), proof)
  return proof
}
if (import.meta.main) console.log(JSON.stringify(await verify(process.argv[2]), null, 2))
