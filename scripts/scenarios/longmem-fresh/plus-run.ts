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
import { fusion, k, runCase } from './plus-engine.ts'
import { directory, root, inputs, keys, sample, groups } from './plan.ts'
export const original = join(directory,'run-XaKQRH')

export function design() {
  const host = readFileSync(join(root, 'src/host/library.ts'), 'utf8')
  assert(host.includes("embeddingInfo().kind === 'builtin' && { lookupFusion: { k: 5, weightByCosine: true } }"))
  assert(readFileSync(join(root, 'src/harness/memory/view.ts'), 'utf8').includes('lookup(ctx: MemoryContext, query: string, limit = 10)'))
  const registered = read(join(original,'plan.json'))
  assert.equal(sha256(registered),'ddce7ff8ecf0383f6c54e70e3074f26af499f9035f01aa596f63af84ef86915b')
  const baseline = JSON.parse(registered.toString('utf8'))
  assert.deepEqual(baseline.sample,sample)
  assert.deepEqual(baseline.blindGroups,groups)
  assert.deepEqual(baseline.fusion,fusion)
  assert.deepEqual(baseline.encoder,embeddingInfo())
  const files = ['scripts/scenarios/longmem-fresh/plus-engine.ts',
    'scripts/scenarios/longmem-fresh/plus-run.ts','scripts/scenarios/longmem-fresh/plus-receive.ts',
    'scripts/scenarios/longmem-fresh/plus-verify.ts','src/harness/context/render.ts',
    'src/harness/context/runtime.ts','src/harness/context/index.ts','src/harness/context/optimizer.ts','scripts/scenarios/longmem/data.ts','scripts/scenarios/longmem/run.ts',
    'scripts/scenarios/longmem-additional/plan.ts','scripts/scenarios/longmem-unseen/plan.ts',
    'scripts/scenarios/longmem-fresh/assessment.ts','artifacts/verification/longmem-pairs-v2/formats.mjs',
    'scripts/review/bridge.ts','scripts/wait-for-reply.ts','scripts/scenarios/longmem-fresh/plan.ts', 'scripts/scenarios/longmem-additional/engine.ts',
    'scripts/scenarios/longmem-fresh/run.ts', 'scripts/scenarios/longmem-fresh/receive.ts',
    'scripts/scenarios/longmem-fresh/verify.ts', 'scripts/scenarios/longmem/score.ts',
    'scripts/scenarios/retrieval-pressure/cases.ts', 'scripts/scenarios/retrieval-pressure/holdout.ts',
    'src/host/embeddings.ts', 'src/host/library.ts',
    'src/harness/memory/view.ts', 'src/harness/rag/rank.ts']
  const hashes = Object.fromEntries(files.map(f => [f, sha256(readFileSync(join(root, f)))]))
  for(const [name,hash] of Object.entries(hashes)) {
    if (baseline.hashes[name] && name!=='scripts/review/bridge.ts') assert.equal(hash,baseline.hashes[name],name)
  }
  return { source, sample, baseline:baseline.tag, baselinePlanSha256:sha256(registered),
    rule:'Post-hoc paired test. Keep default ten in original order, append all other user turns from these sessions in source chronology. No gold, reply or performance filter.',
    paired:'Same questions and prompts. Four fresh independent readers. Compare gains and regressions in strict, format, full and joint outcomes and per-question input size after sealing.',
    k, fusion, encoder: embeddingInfo(), hashes, blindGroups: groups,
    primary: 'Existing longmem score.ts. No post-hoc normalization.',
    secondary: 'Use the unchanged formats.mjs classify() from longmem-pairs-v2 with the actual prompt. Report the complete annotated evidence and intersection with strict and format matches separately.',
    diagnostics: 'Selection position includes the appended messages. Original retrievalRank is preserved separately. No manual credit or retries.',
    runtime: { node: process.version, icu: process.versions.icu } }
}

async function run() {
  const plan = design()
  const cases = inputs()
  mkdirSync(directory, {recursive: true})
  const out = realpathSync.native(mkdtempSync(join(directory, 'plus-')))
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
      const prior = JSON.parse(read(join(original,'local',slot,'request.json')).toString('utf8'))
      assert.deepEqual(packet.messages.slice(0,k+1),prior.messages.slice(0,-1))
      assert.deepEqual(packet.messages.at(-1),prior.messages.at(-1))
      assert.deepEqual(packet.tools,prior.tools)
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
      baseKeys: trace.baseKeys, top: trace.top.map(h => h.key), complete: trace.delivered.filter(d => d.complete).map(d => d.key),
    })) })
  console.log(tag, summary, totals(checks))
}
if (import.meta.main) await run()
