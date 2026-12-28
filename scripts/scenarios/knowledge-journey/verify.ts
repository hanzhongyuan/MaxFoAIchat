import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Coverage, Entry, KnowledgeItem, LookupResult } from '../../../src/harness/knowledge/index.ts'
import { fingerprint, writeNew, type Question } from '../../review/bridge.ts'
import { frozen, lanes, plan } from './freeze.ts'

type Receipt = { lane: typeof lanes[number]; file: string; ref: string; step: string;
  transmission: string; raw: string; digest: string; issued: string; returned: string }
type Snapshot = LookupResult & { coverage: Coverage[]; evidence: string[][]; search: LookupResult }
type Candidate = { entry?: Entry; error?: string; base?: string }
type Reply = { text?: string; conversationId?: string; agentId?: string; status: string }
const dir = frozen(process.argv[2])
const bytes = (...parts: string[]) => readFileSync(join(dir, ...parts))
const json = <T>(...parts: string[]) => JSON.parse(bytes(...parts).toString('utf8')) as T
const start = json<{ start: string; hashes: Record<string, string> }>('start.json')
const end = json<{ end: string; observations: string; receipts: string; hashes: Record<string, string> }>('end.json')
assert.equal(end.observations, fingerprint(bytes('observations.jsonl')))
assert.equal(end.receipts, fingerprint(bytes('receipts.json')))
const logs = bytes('observations.jsonl').toString('utf8').trim().split('\n').map(line =>
  JSON.parse(line) as { label: string; time: string; calls: number; value: unknown })
assert.equal(new Set(logs.map(r => r.label)).size, logs.length)
function logged<T>(label: string) {
  const row = logs.find(r => r.label === label)
  assert.ok(row, '未记录 ' + label)
  return row.value as T
}
const receipts = json<Receipt[]>('receipts.json')
assert.equal(new Set(receipts.map(r => r.transmission)).size, receipts.length)
assert.equal(new Set(receipts.map(r => r.ref)).size, receipts.length)
for (const lane of lanes) {
  const files = receipts.filter(r => r.lane === lane).map(r => r.file).sort()
  for (const box of ['requests', 'answers', 'captured']) {
    const expected = box === 'requests' ? files.map(name => name.replace(/\.md$/u, '.json')) : files
    assert.deepEqual(readdirSync(join(dir, lane, box)).sort(), expected)
  }
}
const captures = receipts.map(r => {
  assert.ok(lanes.includes(r.lane) && r.transmission && r.returned)
  assert.equal(r.file, 'auxiliary-' + r.ref.slice(0, 16) + '.md')
  const request = json<Question>(r.lane, 'requests', r.file.replace(/\.md$/u, '.json'))
  assert.equal(request.ref, r.ref)
  assert.equal(request.reply, r.file)
  assert.equal(request.role, 'auxiliary')
  assert.equal(fingerprint(JSON.stringify([r.transmission, request.role, request.input])), r.ref)
  const raw = bytes(r.lane, 'captured', r.file)
  assert.ok(raw.equals(bytes(r.lane, 'answers', r.file)))
  assert.equal(fingerprint(raw), r.raw)
  const content = raw.toString('utf8').trim()
  assert.equal(fingerprint(content), r.digest)
  return { ...r, input: request.input, content }
})
const documents = (['A', 'B'] as const).map(key => {
  const doc = plan.documents[key]
  const { progress } = logged<{ progress: Coverage }>('add-' + key)
  assert.equal(progress.title, doc.title)
  assert.equal(progress.sourceRev, '1')
  return { ...doc, key, id: progress.sourceId }
})
assert.notEqual(documents[0].id, documents[1].id)
const snapshots = ['empty', 'read-A', 'with-A', 'read-B', 'with-AB', 'after-removal'].map(label =>
  ({ label, ...logged<Snapshot>(label) }))
const snap = (label: string) => snapshots.find(s => s.label === label)!
assert.equal(snap('empty').search.items.length, 0)
let checked = 0
for (const s of snapshots) {
  assert.equal(s.items.length, s.evidence.length)
  for (const [i, row] of s.items.entries()) {
    assert.equal(row.evidence.length, s.evidence[i].length)
    for (const [j, e] of row.evidence.entries()) {
      const source = documents.find(d => d.id === e.sourceId)!
      assert.equal(e.chapterId, 'ch1')
      assert.equal(e.sourceRev, '1')
      assert.equal(e.scopeId, row.scopeId)
      const quote = source.text.slice(e.start, e.end)
      assert.ok(quote)
      assert.equal(quote, s.evidence[i][j])
      assert.equal(fingerprint(JSON.stringify(quote)), e.digest)
      if (row.level === 1) assert.equal(row.text, quote)
      checked++
    }
  }
}
const reading = documents.map(doc => {
  const calls = captures.filter(c => c.step === 'add-' + doc.key || c.step === 'resume-' + doc.key)
  const passes = calls.map(c => {
    const messages = c.input.messages
    assert.deepEqual(messages.map(m => m.role), ['system', 'user'])
    assert.equal(c.input.tools, undefined)
    const body = JSON.parse(messages[1].content)
    assert.equal(body.source.sourceId, doc.id)
    assert.equal(body.source.title, doc.title)
    if (c.lane === 'cross') {
      assert.ok(messages[0].content.includes('核对总则、正文'))
      assert.equal(body.chapters[0].text, doc.text)
      assert.ok(body.entries.every((e: Entry) => e.sourceId === doc.id))
    } else {
      assert.ok(messages[0].content.includes(c.lane === 'extract' ? '精读该章节' : '独立核对原始章节'))
      assert.deepEqual(Object.keys(body).sort(), ['after', 'before', 'chapter', 'end', 'source', 'start', 'workId'])
      assert.equal(body.chapter.text, doc.text)
      assert.equal(body.before + body.after, '')
      assert.equal(body.start, 0)
      assert.equal(body.end, doc.text.length)
    }
    return c.lane
  })
  const read = snap('read-' + doc.key)
  const progress = read.coverage.find(p => p.sourceId === doc.id)!
  const sentences = doc.text.split('\n').map((text, index) => {
    const rows = read.items.filter(r => r.sourceId === doc.id && r.text === text)
    return { id: doc.key + (index + 1), text, start: doc.text.indexOf(text), end: doc.text.indexOf(text) + text.length,
      levels: rows.map(r => r.level), direct: rows.some(r => r.level === 1) }
  })
  return { key: doc.key, title: doc.title, passes, complete: progress.complete, state: progress.state,
    attempts: progress.attempts, gaps: progress.gaps, sentences }
})
const expected = documents.flatMap((doc, i) => reading[i].sentences.map(r =>
  ({ ...r, title: doc.title, sourceId: doc.id, level: 1 })))
const derived = documents.map(doc => {
  const code = 'D' + doc.key
  const { entry, base, error } = logged<Candidate>(code)
  const limit = Number(doc.text.match(/最多 (\d+) 行/u)![1])
  const count = Math.ceil(plan.count / limit)
  const text = '导出 ' + plan.count + ' 行至少需要 ' + count + ' 批。'
  const direct = expected.find(r => r.id === doc.key + '1')!
  expected.push({ ...direct, id: code, text, level: 2, direct: false, levels: [] })
  const original = snap('read-' + doc.key).items.find(r => r.entryId === base && r.level === 1 && r.text === direct.text)
  const proof = entry?.verification
  const verified = !!original && entry?.text === text && entry.level === 2 && proof?.outcome === 'verified' &&
    proof.method === '整数向上取整 ' + plan.count + ' / ' + limit &&
    proof.traceId === fingerprint(JSON.stringify([base, plan.count, limit])) &&
    JSON.stringify(entry.evidence) === JSON.stringify(original.evidence)
  return { code, limit, count, verified, error, trace: proof?.traceId }
})
expected.push({ ...expected[0], id: 'U', text: plan.unverified, level: 3, direct: false, levels: [] })
const u = logged<Candidate>('U')
const unverified = !!u.entry && u.entry.level === 3 && !u.entry.verification &&
  snap('with-A').items.some(r => r.entryId === u.entry!.entryId && r.level === 3 &&
    r.text === plan.unverified && r.confidence === 'low')
const pair = (a: string, b: string) => {
  const rows = (id: string) => snap('read-B').items.filter(r => r.level === 1 && r.text === expected.find(e => e.id === id)!.text)
  const linked = rows(a).some(x => rows(b).some(y => x.conflicts.includes(y.entryId) && y.conflicts.includes(x.entryId)))
  const parts = [...rows(a), ...rows(b)].map(r =>
    ({ text: r.text, confidence: r.confidence, topic: r.topic, value: r.value, conditions: r.conditions }))
  return { a, b, linked, parts }
}
const questions = plan.questions.map(question => {
  const { results, lookup, text } = logged<{ results: LookupResult; lookup: LookupResult; text: string }>(question.id + '-search')
  assert.equal(text, question.text)
  const reply = logged<Reply>(question.id)
  const calls = captures.filter(c => c.step === question.id && c.lane === 'chat')
  const call = calls[0]
  const messages = call?.input.messages ?? []
  if (call) {
    assert.ok(messages.some(m => m.role === 'user' && m.content === text))
    assert.ok(messages.every(m => m.role !== 'assistant'))
  }
  const blocks = messages.map(m => m.content).filter(c => c.startsWith('【知识 '))
  const evidence = question.required.map(id => {
    const target = expected.find(e => e.id === id)!
    const same = (r: KnowledgeItem) => r.title === target.title && r.text === target.text
    const full = (r: KnowledgeItem) => same(r) && r.level === target.level
    const citation = '出处 《' + target.title + '》1 版 ch1 ' + target.start + '–' + target.end
    const sent = blocks.filter(c => c.endsWith('\n' + target.text) && c.includes('\n' + citation + '\n'))
    return { id, searchText: results.items.some(same), search: results.items.some(full), lookup: lookup.items.some(full),
      sentText: sent.length > 0, sent: sent.some(c => c.split('\n')[0].includes(' · ' + target.level + ' 级 · ')) }
  })
  return { id: question.id, status: reply.status, delivered: reply.status === 'sent' && reply.text === call?.content,
    first: call?.file, calls: calls.length, evidence, searchCount: results.items.length, modelCount: blocks.length,
    allSearch: evidence.every(r => r.search), allSent: evidence.every(r => r.sent) }
})
assert.equal(new Set(plan.questions.map(q => logged<Reply>(q.id).conversationId)).size, plan.questions.length)
const all = questions.flatMap(q => q.evidence)
const b = documents[1]
const removed = logged<{ removed: boolean }>('remove-B').removed &&
  !snap('after-removal').items.some(r => r.sourceId === b.id || r.evidence.some(e => e.sourceId === b.id)) &&
  !snap('after-removal').search.items.some(r => r.title === b.title) &&
  !captures.filter(c => c.step === 'q6').some(c => JSON.stringify(c.input).includes(b.title))
const result = {
  plan: fingerprint(bytes('plan.json')), transmissions: receipts.length, checked, reading, derived,
  unverified, conflicts: [pair('A1', 'B1'), pair('A3', 'B3')], removed, questions,
  totals: { required: all.length, searchText: all.filter(r => r.searchText).length,
    search: all.filter(r => r.search).length, sentText: all.filter(r => r.sentText).length,
    sent: all.filter(r => r.sent).length, echoes: questions.filter(q => q.delivered).length,
    direct: reading.flatMap(d => d.sentences).filter(r => r.direct).length },
  changedDuringRun: Object.keys(start.hashes).filter(path => start.hashes[path] !== end.hashes[path]),
}
if (process.argv[3] === '--save') writeNew(join(dir, 'audit.json'), result)
else assert.deepEqual(json('audit.json'), JSON.parse(JSON.stringify(result)))
console.log(JSON.stringify(result, null, 2))
// String presence alone cannot establish which claim an answer attributed to a passage.
// The human review in the report checks that association separately.
const anchors = questions.flatMap(q => q.evidence.flatMap(row => {
  const target = expected.find(e => e.id === row.id)!
  if (target.level !== 1) return []
  const text = logged<Reply>(q.id).text ?? ''
  return [{ id: q.id, source: row.id, present: text.includes('《' + target.title + '》1 版 ch1') &&
    text.includes(target.start + '–' + target.end) }]
}))
console.log('书名、章节和区间出现', anchors.filter(a => a.present).length, '/', anchors.length)
