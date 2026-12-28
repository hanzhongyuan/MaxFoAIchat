import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { cache, loadSample, reports, sample, sha256, source } from './data.ts'
import { k, runCase, type Packet } from './engine.ts'
import { score, summarize } from './score.ts'

export function read(path: string) {
  const stat = lstatSync(path)
  assert(stat.isFile() && stat.nlink === 1 && stat.size < 128_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}

export function decode(bytes: Buffer) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.deepEqual(Object.keys(data), ['answer'])
  assert(typeof data.answer === 'string' && data.answer.trim() && data.answer.length < 2000)
  return data.answer.trim() as string
}

export function planFor(limit: number) {
  assert(limit === k || limit === 20)
  const subset = limit === k ? sample : [sample[0]]
  return { sample: subset, k: limit, cases: loadSample().slice(0, subset.length) }
}

async function run() {
  assert(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--top20'))
  const { sample: selection, k: limit, cases } = planFor(process.argv[2] === '--top20' ? 20 : k)
  const inbox = realpathSync.native(mkdtempSync(join(cache, 'run-')))
  const tag = basename(inbox)
  mkdirSync(reports, { recursive: true })
  const out = join(reports, tag)
  mkdirSync(out)
  const startedAt = new Date().toISOString()
  writeNew(join(out, 'plan.json'), { startedAt, source, sample: selection, k: limit, mode: 'local-file' })
  console.log(tag)
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  const results = await Promise.allSettled(cases.map(async ({ input, key }, index) => {
    const slot = 'q' + (index + 1)
    const dir = join(inbox, slot)
    mkdirSync(dir, { mode: 0o700 })
    const request = join(dir, 'request.json')
    const answer = join(dir, 'answer.json')
    let issuedAt = '', receivedAt = '', requestHash = '', answerHash = ''
    const respond = async (packet: Packet, signal: AbortSignal) => {
      assert(!existsSync(answer))
      issuedAt = new Date().toISOString()
      const raw = JSON.stringify(packet, null, 2) + '\n'
      requestHash = sha256(raw)
      writeNew(request, raw)
      console.log(slot, 'ready', request)
      const bytes = await waitForReply(answer, AbortSignal.any([signal, stop.signal]), 250, read, data => data)
      assert.equal(sha256(read(request)), requestHash)
      receivedAt = new Date().toISOString()
      answerHash = sha256(bytes)
      return decode(bytes)
    }
    try {
      const trace = await runCase(input, respond, limit)
      assert.equal(sha256(read(request)), requestHash)
      assert.equal(sha256(read(answer)), answerHash)
      const grade = score(key, trace)
      const result = { slot, issuedAt, receivedAt, requestHash, answerHash, trace, grade }
      writeNew(join(out, slot + '.json'), result)
      console.log(slot, 'received')
      return result
    } catch (error) {
      console.error(slot, error)
      throw error
    }
  }))
  const rows = results.filter(r => r.status === 'fulfilled').map(r => r.value)
  const failed = results.flatMap((r, i) => r.status === 'rejected' ? ['q' + (i + 1)] : [])
  const summary = summarize(rows)
  const report = {
    tag, startedAt, finishedAt: new Date().toISOString(), source, sample: selection, k: limit,
    encoder: embeddingInfo(), failed, summary,
    results: rows.map(({ slot, trace, grade }) => ({
      slot, grade, dimensions: trace.vectorDimensions, gaps: trace.gaps,
      top: trace.top, delivered: trace.delivered, bm25Only: trace.bm25Only,
    })),
  }
  writeNew(join(out, 'report.json'), report)
  console.log({ out, failed, summary })
  if (failed.length) process.exitCode = 1
}
if (import.meta.main) await run()
