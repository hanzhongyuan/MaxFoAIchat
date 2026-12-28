// Diagnostic controls for the archived R4 pilot. Every case gets its own in-memory database.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { KnowledgeManager, type CrossReview, type Entry, type Finding, type KnowledgeItem, type Reader,
  type ReadingRequest, type SourceInput, type SourceRef } from '../../../src/harness/knowledge/index.ts'
import { checkFindings, extractiveReader, makeBook, reconcile, refOf } from '../../../src/harness/knowledge/reading.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, writeNew, type Question } from '../../review/bridge.ts'
import { frozen, plan, root } from './freeze.ts'

const dir = frozen('run-Of8DJc')
const read = (...parts: string[]) => readFileSync(join(dir, ...parts))
const end = JSON.parse(read('end.json').toString()) as { receipts: string; observations: string }
assert.equal(fingerprint(read('receipts.json')), end.receipts)
assert.equal(fingerprint(read('observations.jsonl')), end.observations)
const receipts = JSON.parse(read('receipts.json').toString()) as {
  step: string; lane: string; file: string; ref: string; raw: string; transmission: string
}[]
const logs = read('observations.jsonl').toString().trim().split('\n').map(line =>
  JSON.parse(line) as { label: string; value: { items: KnowledgeItem[]; error?: string } })
const recorded = (label: string) => logs.find(r => r.label === label)!.value
type CrossInput = Parameters<NonNullable<Reader['crossCheck']>>[0]
function capture<I, O>(step: string, lane: string) {
  const row = receipts.find(r => r.step === step && r.lane === lane)!
  assert.match(row.file, /^auxiliary-[0-9a-f]{16}\.md$/u)
  const q = JSON.parse(read(lane, 'requests', row.file.replace(/\.md$/u, '.json')).toString()) as Question
  assert.equal(fingerprint(JSON.stringify([row.transmission, q.role, q.input])), row.ref)
  const raw = read(lane, 'captured', row.file)
  assert.equal(fingerprint(raw), row.raw)
  return { input: JSON.parse(q.input.messages[1].content) as I, output: JSON.parse(raw.toString()) as O }
}
function archive(key: 'A' | 'B') {
  const step = 'add-' + key
  const first = capture<ReadingRequest, Finding[]>(step, 'extract')
  const second = capture<ReadingRequest, Finding[]>(step, 'reread')
  const cross = capture<CrossInput, CrossReview>(step, 'cross')
  const ref = refOf(first.input.source)
  const source = { ...ref, ...plan.documents[key], operationId: ref.sourceId }
  return { key, first, second, cross, ref, source }
}
const A = archive('A')
const B = archive('B')
const [limitText, statement] = B.source.text.split('\n')
const base = recorded('read-B').items.find(i => i.sourceId === B.ref.sourceId && i.text === limitText)!
const record = (r: KnowledgeItem) => ({
  text: r.text, level: r.level, confidence: r.confidence, evidence: r.evidence,
  conditions: r.conditions, conflicts: r.conflicts, related: r.related, gaps: r.gaps, reason: r.reason,
})

function derive(kb: KnowledgeManager, row: Entry, operationId: string) {
  try {
    const value = kb.deriveBatches({ ...refOf(row), entryId: row.entryId, count: plan.count, operationId })
    return { ok: true as const, entry: value }
  } catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) } }
}
function inspect(kb: KnowledgeManager, item: KnowledgeItem) {
  const evidence = item.evidence.map(c => kb.readEvidence(c).text)
  if (item.level === 1) assert.deepEqual(evidence, [item.text])
  return { ...record(item), original: evidence }
}
const all = (scopeId: string) => ({ scopeId, query: '', limit: 100 })

async function pilot(includeA: boolean, omitGap: boolean) {
  const db = new SqliteStore()
  try {
    const bodies: string[] = []
    const open = (doc: typeof B) => {
      function check<I, O>(name: string, request: I, captured: { input: I; output: O }) {
        assert.deepEqual(JSON.parse(JSON.stringify(request)), captured.input)
        bodies.push(doc.key + '-' + name)
        return structuredClone(captured.output)
      }
      const reader: Reader = {
        extract: r => check('extract', r, doc.first),
        reread: r => check('reread', r, doc.second),
        crossCheck: r => {
          const raw = check('cross', r, doc.cross)
          if (doc.key === 'B' && omitGap) raw.gaps = []
          return raw
        },
      }
      return new KnowledgeManager(db, { authorize: (_, r) => r.scopeId === doc.ref.scopeId, reader })
    }
    if (includeA) {
      const first = open(A)
      await first.submitSource(A.source)
      const original = (await first.lookup(all(A.ref.scopeId))).items.find(i => i.text === A.source.text.split('\n')[0])!
      assert.ok(derive(first, original, 'control-A').ok)
      first.proposeEntry({ ...A.ref, operationId: 'control-U', evidence: original.evidence, text: plan.unverified })
    }
    const kb = open(B)
    const status = await kb.submitSource(B.source)
    const item = (await kb.lookup(all(B.ref.scopeId))).items.find(r => r.entryId === base.entryId)!
    assert.equal(item.level, 1)
    assert.deepEqual(item.evidence, base.evidence)
    const proof = inspect(kb, item)
    const result = derive(kb, item, 'control-B')
    if (!omitGap) {
      assert.ok(!result.ok)
      assert.equal(result.error, recorded('DB').error)
    } else assert.ok(result.ok)
    const derived = result.ok
      ? inspect(kb, (await kb.lookup(all(B.ref.scopeId))).items.find(r => r.entryId === result.entry.entryId)!)
      : { error: result.error }
    return { includeA, omitGap, bodies, state: status.state, chapters: status.chapters, source: proof, derived }
  } finally { db.close() }
}

const synthetic: SourceRef = { scopeId: 'fixture', sourceId: 'manual', sourceRev: '1' }
const exception = '校样模式例外，每批最多 300 行。'
async function sameBook(mode: 'plain' | 'exception' | 'unresolved' | 'missing') {
  const db = new SqliteStore()
  try {
    const input: SourceInput = { ...synthetic, title: '校样导出', operationId: 'create',
      chapters: [{ id: 'main', title: '总则', text: limitText }] }
    if (mode !== 'plain') input.chapters!.push({ id: 'note', title: '校样模式', kind: 'footnote',
      ...(mode === 'missing' ? {} : { text: exception }) })
    const reader: Reader = { ...extractiveReader, crossCheck: ({ entries }) => {
      if (entries.length === 1) return { links: [], gaps: [] }
      const left = entries.find(e => e.text === limitText)!.entryId
      const right = entries.find(e => e.text === exception)!.entryId
      return { links: [{ left, right, kind: 'exception' }],
        gaps: mode === 'unresolved' ? ['无法确定校样模式例外是否适用于本次导出。'] : [] }
    } }
    const kb = new KnowledgeManager(db, { authorize: (_, r) => r.scopeId === synthetic.scopeId, reader })
    const coverage = await kb.submitSource(input)
    const items = (await kb.lookup(all(synthetic.scopeId))).items
    const original = items.find(i => i.text === limitText)!
    const result = derive(kb, original, 'same-book')
    const prompt = '校样模式导出 251 行至少需要多少批'
    const hits = await kb.lookup({ scopeId: synthetic.scopeId, query: prompt, limit: 1 })
    const derived = result.ok
      ? inspect(kb, (await kb.lookup(all(synthetic.scopeId))).items.find(r => r.entryId === result.entry.entryId)!)
      : { error: result.error }
    return { mode, state: coverage.state, gaps: coverage.gaps, sources: items.map(i => inspect(kb, i)),
      derived, prompt, topOneWithLinks: hits.items.map(r => r.text) }
  } finally { db.close() }
}

async function expiration() {
  const db = new SqliteStore()
  let when = 109
  try {
    const kb = new KnowledgeManager(db, { now: () => when, authorize: (_, r) => r.scopeId === synthetic.scopeId })
    const validity = { effectiveAt: 100, expiresAt: 110 }
    await kb.submitSource({ ...synthetic, operationId: 'create', title: '限时规则', text: limitText, ...validity })
    const source = (await kb.lookup(all(synthetic.scopeId))).items[0]
    const before = derive(kb, source, 'before-expiry')
    assert.ok(before.ok)
    const active = (await kb.lookup(all(synthetic.scopeId))).items.map(i => inspect(kb, i))
    when = validity.expiresAt
    const at = derive(kb, source, 'at-expiry')
    const retry = derive(kb, source, 'before-expiry')
    const current = (await kb.lookup(all(synthetic.scopeId))).items
    const history = (await kb.lookup({ ...all(synthetic.scopeId), history: true })).items.map(i => inspect(kb, i))
    return { validity, activeAt109: active, newAt110: at, retryAt110: retry, currentAt110: current, historyAt110: history }
  } finally { db.close() }
}
function conditions(mode: 'original' | 'same' | 'reversed') {
  const book = makeBook(B.source, 12000)
  const part = book.fragments[0]
  part.findings = checkFindings(B.first.input, B.first.output)
  const reread = structuredClone(B.second.output)
  const match = reread.find(f => f.quote === statement)!
  const tags = structuredClone(B.first.output.find(f => f.quote === statement)!.conditions!)
  if (mode !== 'original') match.conditions = mode === 'same' ? tags : tags.reverse()
  const merged = reconcile(book, part, checkFindings(B.second.input, reread))
  return { mode, entries: merged.filter(e => e.text === statement).map(e =>
    ({ level: e.level, conditions: e.conditions, evidence: e.evidence })) }
}
const report = {
  pilot: { entryId: base.entryId, ...record(base), error: recorded('DB').error },
  controls: [await pilot(false, false), await pilot(true, false), await pilot(false, true), await pilot(true, true)],
  sameBook: [await sameBook('plain'), await sameBook('exception'), await sameBook('unresolved'), await sameBook('missing')],
  validity: await expiration(), conditions: [conditions('original'), conditions('same'), conditions('reversed')],
}
const output = join(root, 'analysis')
const path = join(output, 'boundaries.json')
if (process.argv[2] === '--save') {
  mkdirSync(output, { recursive: true, mode: 0o700 })
  writeNew(path, report)
} else assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(JSON.stringify(report)))
for (const r of [...report.controls, ...report.sameBook]) {
  console.log('mode' in r ? r.mode : [r.includeA, r.omitGap], r.state,
    'error' in r.derived ? r.derived.error : [r.derived.text, r.derived.level, r.derived.confidence],
    'topOneWithLinks' in r ? r.topOneWithLinks : '')
}
console.log(report.validity.newAt110, report.validity.retryAt110, report.validity.currentAt110)
console.log(report.conditions.map(c => [c.mode, c.entries.map(e => e.level)]))
