import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { MemoryManager, type MemoryPolicy } from '../../../src/harness/memory/index.ts'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { sha256 } from '../longmem/data.ts'
import { loadTrials, type RecordText } from './cases.ts'
import { compareFusion } from './fusion.ts'
import { digest, holdoutInputs, out } from './holdout-inputs.ts'

const methods = ['bm25', 'k60', 'k5cos'] as const
type Method = typeof methods[number]
const stages = ['native', 'pressure'] as const
const limits = [3, 10, 20, 'all'] as const
type Hashes = Record<Method, Record<typeof limits[number], string>>
type Job = {
  query: string, history: RecordText[], distractors: RecordText[],
  expected?: Record<typeof stages[number], Hashes>
}
const ctx = { actorId: 'local-replay-owner', scopeId: 'private-history', purpose: 'answer' }
function fromFirstRun(corpus: { id: string, text: string }[], query: string): Hashes {
  // Only the first 120 use this six-method reference. Holdout orders are
  // independently pinned to their three-method pre-grading digests instead.
  const hits = rankHybrid(corpus, query, embed(query).length ? { k: 60, embed, strictVector: true } : {})
  const ranked = compareFusion(hits)
  return Object.fromEntries(methods.map(m => [m, Object.fromEntries(limits.map(limit =>
    [limit, digest(limit === 'all' ? ranked[m] : ranked[m].slice(0, limit))]))])) as Hashes
}
function verify(job: Job) {
  const db = new SqliteStore(':memory:')
  const refs = new Map<string, RecordText>()
  const corpus: { id: string, text: string }[] = []
  const policy = (method: Method): MemoryPolicy => ({
    ...(method === 'bm25' ? {} : { embed }),
    ...(method === 'k5cos' ? { lookupFusion: { k: 5, weightByCosine: true } } : {}),
    authorize: (owner, action, scope) => owner.actorId === ctx.actorId && owner.purpose === ctx.purpose &&
      scope === ctx.scopeId && owner.scopeId === ctx.scopeId &&
      ['scope', 'source', 'propose', 'review', 'confirm', 'read', 'replace'].includes(action),
    verifyEvidence: (_, ref) => {
      const t = refs.get(ref.id)
      return !!t && t.role === ref.speaker && ref.version === 1 && ref.from === 0 && ref.to === t.content.length
    },
  })
  try {
    let active: Method = 'bm25'
    let memory = new MemoryManager(db, policy(active))
    memory.ensureScope(ctx, { namespaceId: ctx.actorId })
    let checks = 0
    for (const stage of stages) {
      for (const turn of stage === 'native' ? job.history : job.distractors) {
        refs.set(turn.key, turn)
        const body = ('[' + turn.date + '] ' + turn.role + '\n' + turn.content).trim()
        const claim = memory.propose(ctx, { text: body, sources: [{ id: turn.key,
          speaker: turn.role, version: 1, from: 0, to: turn.content.length }] }, { operationId: turn.key })
        const confirmed = memory.confirm(ctx, claim.id, claim.version)
        assert(confirmed.confirmed && confirmed.text === body && confirmed.topic === 'general' && !confirmed.subject)
        assert.equal(confirmed.id, 'memory-' + digest([ctx.scopeId, turn.key]))
        corpus.push({ id: confirmed.id, text: body + ' general' })
      }
      const expected = job.expected?.[stage] ?? fromFirstRun(corpus, job.query)
      for (const method of stage === 'native' ? methods : [...methods].reverse()) {
        if (method !== active) {
          memory = memory.replace(ctx, policy(method))
          active = method
        }
        const gaps = method === 'bm25' || !embed(job.query).length ? 1 : 0
        const all = memory.lookup(ctx, job.query, corpus.length)
        assert(!all.hasMore && all.gaps.length === gaps)
        for (const limit of limits) {
          const page = limit === 'all' ? all : limit === 10
            ? memory.lookup(ctx, job.query) : memory.lookup(ctx, job.query, limit)
          assert.equal(digest(page.items.map(r => r.id)), expected[method][limit])
          assert(page.hasMore === (page.items.length < all.items.length) && page.gaps.length === gaps)
          checks++
        }
      }
    }
    return { holdout: !!job.expected, checks, writes: corpus.length }
  } finally { db.close() }
}

assert(!process.env.MAXFO_VECTORS_FILE?.trim() && embeddingInfo().kind === 'builtin')
if (!isMainThread) {
  for (const job of workerData as Job[]) parentPort!.postMessage(verify(job))
} else {
  const file = (name: string) => readFileSync(resolve(out, name))
  const hashes = JSON.parse(file('holdout-order-hashes.json').toString('utf8'))
  const scoring = JSON.parse(file('holdout-scoring-plan.json').toString('utf8'))
  assert(hashes.plan === digest(scoring) && scoring.encoder === embeddingInfo().id)
  const inputs = holdoutInputs().inputs
  const initial = loadTrials()
  const frozen = JSON.parse(file('fusion-plan.json').toString('utf8'))
  assert.equal(sha256(readFileSync(resolve(import.meta.dirname, 'fusion.ts'))), frozen.scriptSha256['fusion.ts'])
  assert(initial.selection.sampleSha256 === frozen.sampleSha256 && initial.trials.length === 120 && inputs.length === 100)
  const jobs: Job[] = initial.trials.map(({ query, history, distractors }) => ({ query, history, distractors }))
  inputs.forEach(({ query, history, distractors }, i) => jobs.push({ query, history, distractors,
    expected: { native: hashes.native[i], pressure: hashes.pressure[i] } }))
  const workers = Math.max(1, Math.min(5, Math.floor(availableParallelism() / 3)))
  let done = 0
  const counts = { first: { cases: 0, checks: 0, writes: 0 }, holdout: { cases: 0, checks: 0, writes: 0 } }
  await Promise.all(Array.from({ length: workers }, (_, i) => new Promise<void>((finish, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: jobs.filter((_, j) => j % workers === i) })
    worker.on('error', reject)
    worker.on('exit', code => code ? reject(new Error('Lookup check stopped')) : finish())
    worker.on('message', ({ holdout, checks, writes }: ReturnType<typeof verify>) => {
      const group = holdout ? counts.holdout : counts.first
      group.cases++
      group.checks += checks
      group.writes += writes
      if (++done % 20 === 0) console.log('Verified %d / %d cases', done, jobs.length)
    })
  })))
  assert(counts.first.cases === 120 && counts.holdout.cases === 100)
  for (const g of Object.values(counts)) assert.equal(g.checks, g.cases * stages.length * methods.length * limits.length)
  const files = ['src/harness/rag/rank.ts', 'src/harness/memory/view.ts', 'src/harness/memory/types.ts',
    'src/host/embeddings.ts', 'scripts/scenarios/retrieval-pressure/lookup-check.ts']
  const report = { counts, methods, limits, stages, defaultLimitOmitted: 10, candidate: scoring.candidate,
    holdoutOrderSha256: sha256(file('holdout-order-hashes.json')), firstPlanSha256: sha256(file('fusion-plan.json')),
    sourceSha256: Object.fromEntries(files.map(path =>
      [path, sha256(readFileSync(resolve(import.meta.dirname, '../../..', path)))])),
  }
  writeFileSync(resolve(out, 'lookup-check.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(counts)
}
