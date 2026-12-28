import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const dir = import.meta.dirname
export const root = resolve(dir, '../../..')
export const pathOf = (name: string) => resolve(dir, name)
export const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
const read = (name: string) => readFileSync(pathOf(name), 'utf8')
const protocolText = read('protocol.json').replaceAll('\r\n', '\n')
const protocolHash = hash(protocolText)
assert.equal(protocolHash, '988c87e93e2becb4061744dce1027b4f651ede2633e89280e316a59af5b7ab55')
export const protocol = JSON.parse(protocolText) as {
  version: string, authors: string[], memoriesPerAuthor: number, questionsPerAuthor: number,
  limits: number[], methods: {
    k60: { embed: true, k: number, weightByCosine: boolean },
    k5cos: { embed: true, k: number, weightByCosine: boolean },
    bm25: { embed: false },
  },
}
export type Method = keyof typeof protocol.methods
export const methods = Object.keys(protocol.methods) as Method[]

// Verification does not import the memory store, encoder, or any scoring code.
export function readSet() {
  const groups = protocol.authors.map(author => {
    const file = author + '.txt'
    const raw = read(file)
    const lines = raw.trim().split(/\r?\n/u)
    assert.equal(lines.length, protocol.memoriesPerAuthor + protocol.questionsPerAuthor)
    const records = lines.slice(0, protocol.memoriesPerAuthor).map((line, i) => {
      const columns = line.split('|')
      assert.equal(columns.length, 2, line)
      const [id, body] = columns
      assert.equal(id, author + String(i + 1).padStart(2, '0'))
      assert(body && body === body.trim())
      return { id, body, key: hash(body) }
    })
    const questions = lines.slice(protocol.memoriesPerAuthor).map((line, i) => {
      const columns = line.split('|')
      assert.equal(columns.length, 5, line)
      const [id, query, answer, ids, fragments] = columns
      assert.equal(id, 'Q' + author + (i + 1))
      assert(query && answer && query === query.trim() && answer === answer.trim())
      const gold = ids.split(';')
      const spans = fragments.split(';')
      assert.equal(gold.length, spans.length, line)
      assert.equal(gold.length, new Set(gold).size)
      for (const [j, ref] of gold.entries()) {
        const source = records.find(r => r.id === ref)
        assert(source && spans[j].length > 0 && source.body.includes(spans[j]), line)
      }
      return { id, author, query, answer, gold, spans }
    })
    return { file, sha256: hash(raw), records, questions }
  })
  const records = groups.flatMap(g => g.records).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  const questions = groups.flatMap(g => g.questions)
  assert.equal(new Set(records.map(r => r.key)).size, 80)
  assert.equal(new Set(questions.map(q => q.query)).size, 24)
  assert(questions.every(q => records.every(r => !r.body.includes(q.query))))
  const lock = {
    version: protocol.version, protocolHash,
    sources: Object.fromEntries(groups.map(g => [g.file, g.sha256])),
    mergedSha256: hash(JSON.stringify({ records, questions })),
    memories: records.length, questions: questions.length, evidence: questions.flatMap(q => q.gold).length,
    multi: questions.filter(q => q.gold.length > 1).map(q => q.id),
  }
  return { lock, records, questions }
}
export type Query = ReturnType<typeof readSet>['questions'][number]
export function checkedSet() {
  const dataset = readSet()
  assert.deepEqual(dataset.lock, JSON.parse(read('frozen.json')), 'Unexpected changes in the locked business set')
  return dataset
}
