import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { sha256, source } from '../longmem/data.ts'
import { read, decode } from '../longmem/run.ts'
import { score, summarize } from '../longmem/score.ts'
import { fusion, k, runCase } from '../longmem-additional/engine.ts'
import { directory, root, inputs, keys, sample, rule, pairs, checkSelection } from './plan.ts'

export function design() {
  const host = readFileSync(join(root, 'src/host/library.ts'), 'utf8')
  assert(host.includes("embeddingInfo().kind === 'builtin' && { lookupFusion: { k: 5, weightByCosine: true } }"))
  const files = ['scripts/scenarios/longmem-unseen/plan.ts', 'scripts/scenarios/longmem-additional/engine.ts',
    'scripts/scenarios/longmem-unseen/run.ts', 'scripts/scenarios/longmem-unseen/receive.ts',
    'scripts/scenarios/longmem-unseen/verify.ts', 'scripts/scenarios/longmem/score.ts',
    'scripts/scenarios/retrieval-pressure/cases.ts', 'scripts/scenarios/retrieval-pressure/holdout.ts',
    'src/host/embeddings.ts', 'src/host/library.ts',
    'src/harness/memory/view.ts', 'src/harness/rag/rank.ts']
  const hashes = Object.fromEntries(files.map(f => [f, sha256(readFileSync(join(root, f)))]))
  return { source, sample, rule, screening: checkSelection(),
    k, fusion, encoder: embeddingInfo(), hashes, blindPairs: pairs,
    primary: 'Existing longmem score.ts. No post-hoc normalization.',
    secondary: 'Review each first reply against the requested value, accepted reference variants and delivered context. Count only complete supported answers. Record missing evidence and abstentions separately.' }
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
  const refs = keys()
  const rows = replies.map(({ slot, trace }, i) => ({ slot, trace, grade: score(refs[i], trace) }))
  const summary = summarize(rows)
  const finishedAt = new Date().toISOString()
  writeNew(join(out, 'report.json'), { tag, startedAt, finishedAt, summary,
    results: rows.map(({ slot, trace, grade }) => ({
      slot, grade, dimensions: trace.vectorDimensions, gaps: trace.gaps,
      top: trace.top.map(h => h.key), complete: trace.delivered.filter(d => d.complete).map(d => d.key),
    })) })
  console.log(tag, summary)
}
if (import.meta.main) await run()
