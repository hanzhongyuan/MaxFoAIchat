// Post-run diagnostics. No network, Session or new model requests. Never change an answer file.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KnowledgeManager, type CrossReview, type Finding, type Reader, type ReadingRequest } from '../../../src/harness/knowledge/index.ts'
import { checkFindings, makeBook, reconcile, refOf } from '../../../src/harness/knowledge/reading.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, writeNew, type Question } from '../../review/bridge.ts'
import { frozen, plan } from './freeze.ts'

const dir = frozen(process.argv[2])
const file = (...path: string[]) => readFileSync(join(dir, ...path))
const end = JSON.parse(file('end.json').toString()) as { receipts: string }
assert.equal(fingerprint(file('receipts.json')), end.receipts)
const receipts = JSON.parse(file('receipts.json').toString()) as {
  step: string; lane: string; file: string; raw: string; transmission: string; ref: string
}[]
function capture<I, O>(lane: 'extract' | 'reread' | 'cross') {
  const receipt = receipts.find(r => r.step === 'add-B' && r.lane === lane)!
  assert.match(receipt.file, /^auxiliary-[0-9a-f]{16}\.md$/u)
  const q = JSON.parse(file(lane, 'requests', receipt.file.replace(/\.md$/u, '.json')).toString()) as Question
  assert.equal(fingerprint(JSON.stringify([receipt.transmission, q.role, q.input])), receipt.ref)
  const raw = file(lane, 'captured', receipt.file)
  assert.equal(fingerprint(raw), receipt.raw)
  return { input: JSON.parse(q.input.messages[1].content) as I, output: JSON.parse(raw.toString()) as O }
}
const extract = capture<ReadingRequest, Finding[]>('extract')
const reread = capture<ReadingRequest, Finding[]>('reread')
const cross = capture<Parameters<NonNullable<Reader['crossCheck']>>[0], CrossReview>('cross')
const ref = refOf(extract.input.source)
const source = { ...ref, ...plan.documents.B, operationId: ref.sourceId }
const statement = source.text.split('\n')[1]
const revised = structuredClone(reread.output)
const x = extract.output.find(f => f.quote === statement)!
const y = revised.find(f => f.quote === statement)!
assert.equal(x.start, y.start)
assert.notDeepEqual(x.conditions, y.conditions)
y.conditions = structuredClone(x.conditions)

function match(values: Finding[]) {
  const book = makeBook(source, 12000)
  const part = book.fragments[0]
  part.findings = checkFindings(extract.input, extract.output)
  const rows = reconcile(book, part, checkFindings(reread.input, values)).filter(e => e.text === statement)
  return rows.map(e => ({ level: e.level, conditions: e.conditions }))
}

async function replay(omitGap: boolean) {
  const db = new SqliteStore()
  const calls: string[] = []
  // All three production reading inputs, including entry ids and work ids, must match the live run.
  function replayPart<I, O>(stage: string, request: I, original: { input: I; output: O }) {
    assert.deepEqual(JSON.parse(JSON.stringify(request)), original.input)
    calls.push(stage)
    return structuredClone(original.output)
  }
  try {
    const library = new KnowledgeManager(db, {
      authorize: (_, r) => r.scopeId === ref.scopeId && r.sourceId === ref.sourceId,
      reader: {
        extract: r => replayPart('extract', r, extract),
        reread: r => replayPart('reread', r, reread),
        crossCheck: r => {
          const answer = replayPart('cross', r, cross)
          if (omitGap) answer.gaps = []
          return answer
        },
      },
    })
    const coverage = await library.submitSource(source)
    const attempts = calls.length
    const resume = await library.resume(ref)
    const result = await library.lookup({ scopeId: ref.scopeId, query: '每批最多 80 行', limit: 20 })
    const base = result.items.find(r => r.text === source.text.split('\n')[0] && r.level === 1)!
    assert.ok(base)
    let derived
    try {
      const d = library.deriveBatches({ ...ref, entryId: base.entryId, count: plan.count, operationId: 'diagnose' })
      derived = { text: d.text, level: d.level, method: d.verification?.method }
    } catch (error) { derived = { error: error instanceof Error ? error.message : String(error) } }
    return { omitGap, calls, state: coverage.state, gaps: coverage.gaps,
      resumeCalls: calls.length - attempts, afterResume: resume.state, base: base.text, level: base.level, derived }
  } finally { db.close() }
}

const report = {
  source: plan.documents.B.title, statement, original: match(reread.output),
  sameConditionsOnly: match(revised), exactReplay: await replay(false), omitGapOnly: await replay(true),
}
if (process.argv[3] === '--save') writeNew(join(dir, 'diagnostics.json'), report)
else assert.deepEqual(JSON.parse(file('diagnostics.json').toString()), report)
console.log(JSON.stringify(report, null, 2))
