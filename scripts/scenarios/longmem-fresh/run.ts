import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { assess, totals } from './assessment.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { sha256, source } from '../longmem/data.ts'
import { read, decode } from '../longmem/run.ts'
import { score, summarize } from '../longmem/score.ts'
import { fusion, k, runCase } from '../longmem-additional/engine.ts'
import { directory, root, inputs, keys, sample, rule, groups, checkSelection } from './plan.ts'

export function design() {
  const host = readFileSync(join(root, 'src/host/library.ts'), 'utf8')
  assert(host.includes("embeddingInfo().kind === 'builtin' && { lookupFusion: { k: 5, weightByCosine: true } }"))
  assert(readFileSync(join(root, 'src/harness/memory/view.ts'), 'utf8').includes('lookup(ctx: MemoryContext, query: string, limit = 10)'))
  const files = ['scripts/scenarios/longmem/data.ts','scripts/scenarios/longmem/run.ts',
    'scripts/scenarios/longmem-additional/plan.ts','scripts/scenarios/longmem-unseen/plan.ts',
    'scripts/scenarios/longmem-fresh/assessment.ts','artifacts/verification/longmem-pairs-v2/formats.mjs',
    'scripts/review/bridge.ts','scripts/wait-for-reply.ts','scripts/scenarios/longmem-fresh/plan.ts', 'scripts/scenarios/longmem-additional/engine.ts',
    'scripts/scenarios/longmem-fresh/run.ts', 'scripts/scenarios/longmem-fresh/receive.ts',
    'scripts/scenarios/longmem-fresh/verify.ts', 'scripts/scenarios/longmem/score.ts',
    'scripts/scenarios/retrieval-pressure/cases.ts', 'scripts/scenarios/retrieval-pressure/holdout.ts',
    'src/host/embeddings.ts', 'src/host/library.ts',
    'src/harness/memory/view.ts', 'src/harness/rag/rank.ts']
  const hashes = Object.fromEntries(files.map(f => [f, sha256(readFileSync(join(root, f)))]))
  return { source, sample, rule, screening: checkSelection(),
    k, fusion, encoder: embeddingInfo(), hashes, blindGroups: groups,
    primary: 'Existing longmem score.ts. No post-hoc normalization.',
    secondary: 'Use the unchanged formats.mjs classify() from longmem-pairs-v2 with the actual prompt. Report the complete annotated evidence and intersection with strict and format matches separately.',
    diagnostics: 'Full default ranks for evidence after replies are frozen. No candidate edits, no retries. No manual credit.',
    runtime: { node: process.version, icu: process.versions.icu } }
}

async function run() {
  const plan = design()
  const cases = inputs()
  mkdirSync(directory, {recursive: true})
  const out = realpathSync.native(mkdtempSync(join(directory, 'run-')))
  const tag = basename(out)
  const startedAt = new Date().toISOString()
  writeNew(join(out, 'plan.json'), { tag, startedAt, ...plan })
  console.log(tag)
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  const replies = await Promise.all(cases.map(async (input, i) => {
    const slot = 'q' + (i + 1)
    const folder = join(out, 'local', slot)
    mkdirSync(folder, {recursive:true, mode:0o700})
    const request = join(folder, 'request.json')
    const answer = join(folder, 'answer.json')
    let issuedAt = '', receivedAt = '', requestHash = '', answerHash = ''
    const trace = await runCase(input, async (packet, signal) => {
      const raw = JSON.stringify(packet, null, 2) + '\n'
      requestHash = sha256(raw)
      issuedAt = new Date().toISOString()
      writeNew(request, raw)
      console.log('ready', slot, request, Buffer.byteLength(raw))
      const bytes = await waitForReply(answer, AbortSignal.any([signal, stop.signal]), 250, read, b => b)
      receivedAt = new Date().toISOString()
      answerHash = sha256(bytes)
      return decode(bytes)
    })
    assert.equal(sha256(read(request)), requestHash)
    assert.equal(sha256(read(answer)), answerHash)
    const receipt = { slot, issuedAt, receivedAt, requestHash, answerHash, trace }
    writeNew(join(out, slot + '.json'), receipt)
    return receipt
  }).map(p => p.catch(e => { stop.abort(); throw e })))
  const sealedAt = new Date().toISOString()
  const seal = {
    tag, sealedAt, planSha256: sha256(read(join(out, 'plan.json'))),
    readerHashes: groups.map((_,i) => sha256(read(join(out,'local','reader-' + (i+1) + '.json')))),
    receipts: replies.map(({slot,requestHash,answerHash}) => ({
      slot, requestHash, answerHash, receiptSha256: sha256(read(join(out,slot+'.json'))),
    })),
  }
  writeNew(join(out,'sealed.json'),seal)
  // No new reference or annotation is consulted before all 12 replies are on disk.
  const refs = keys()
  const rows = replies.map(({ slot, trace }, i) => ({ slot, trace, grade: score(refs[i], trace) }))
  const summary = summarize(rows)
  const checks = rows.map(({slot,trace,grade},i) => {
    const packet = JSON.parse(read(join(out,'local',slot,'request.json')).toString('utf8'))
    return assess(cases[i],grade,trace,packet)
  })
  const finishedAt = new Date().toISOString()
  writeNew(join(out, 'report.json'), { tag, startedAt, finishedAt, summary, sealedAt, metrics: totals(checks),
    results: rows.map(({ slot, trace, grade },i) => ({
      assessment: checks[i],
      slot, grade, dimensions: trace.vectorDimensions, gaps: trace.gaps,
      top: trace.top.map(h => h.key), complete: trace.delivered.filter(d => d.complete).map(d => d.key),
    })) })
  console.log(tag, summary, totals(checks))
}
if (import.meta.main) await run()
