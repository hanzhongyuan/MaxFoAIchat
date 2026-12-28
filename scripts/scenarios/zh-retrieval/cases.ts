import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const dir = import.meta.dirname
export const root = resolve(dir, '../../..')
export const digest = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
export const fileDigest = (file: string) => digest(readFileSync(resolve(root, file)))
const corpusFile = resolve(dir, 'holdout.txt')
export const lockFile = resolve(dir, 'holdout.lock.json')
const raw = readFileSync(corpusFile, 'utf8')

// This file does not import the retriever, encoder, or ranking experiments.
function parseMessage(line: string) {
  const kind = line[0]
  assert(['+', '~', '!', '-'].includes(kind) && line[1] === ' ', line)
  const marked = line.slice(2)
  const spans = [...marked.matchAll(/\[([^\[\]]+)\]/gu)].map(m => m[1])
  const text = marked.replace(/\[([^\[\]]+)\]/gu, '$1')
  assert(text.length > 0 && text === text.trim() && !/[\[\]]/u.test(text))
  assert.equal(spans.length > 0, kind === '+', line)
  return { key: digest(text), text, kind, spans }
}
function parseCase(block: string, category: string, section: number, position: number) {
  const [question, solution, ...messages] = block.trim().split('\n')
  assert(question.startsWith('? ') && solution.startsWith('= '), block)
  const query = question.slice(2)
  const answer = solution.slice(2)
  assert(query && answer)
  const rows = messages.map(parseMessage)
  const targets = rows.filter(r => r.kind === '+')
  const negatives = rows.filter(r => r.kind !== '+')
  assert.equal(negatives.length, 15, query)
  assert(negatives.filter(r => r.kind === '!').length >= 2, query)
  assert(negatives.filter(r => r.kind === '~').length >= 3, query)
  assert(negatives.filter(r => r.kind === '-').length >= 5, query)
  assert.equal(targets.length, section === 4 ? position < 2 ? 2 : 3 : 1, query)
  if (section === 0) {
    const letters = new Set(query.normalize('NFKC').match(/[\p{L}\p{N}]/gu))
    const overlap = [...targets[0].text.normalize('NFKC')].filter(c => letters.has(c))
    assert.deepEqual(overlap, [], query)
  }
  return { id: 'ABCDEF'[section] + (position + 1), category, query, answer, targets, negatives }
}

export function materialize() {
  const groups = raw.trim().replaceAll('\r\n', '\n').split(/^## /mu).slice(1)
  assert.equal(groups.length, 6)
  const trials = groups.flatMap((block, i) => {
    const [category, ...body] = block.trim().split('\n\n')
    assert.equal(body.length, 4, category)
    const family = body.map((item, j) => parseCase(item, category, i, j))
    return family.map(({ id, category, query, answer, targets, negatives }) => {
      // Five additional work chat messages from each other topic in this section.
      // Keep the 15 task-specific confusers even without this background traffic.
      const background = family.filter(t => t.id !== id).flatMap(t =>
        t.negatives.filter((_, j) => j % 3 === 0).map(r => ({ ...r, kind: 'background' })))
      assert.equal(background.length, 15)
      const records = [...targets, ...negatives, ...background]
        .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      assert.equal(new Set(records.map(r => r.key)).size, records.length)
      assert(records.every(r => !r.text.includes(query)))
      return { id, category, query, answer, records }
    })
  })
  assert.equal(new Set(trials.map(t => t.category)).size, 6)
  assert.equal(new Set(trials.map(t => t.query)).size, 24)
  const original = trials.flatMap(t => t.records.filter(r => r.kind !== 'background'))
  assert.equal(new Set(original.map(r => r.key)).size, original.length)
  const lock = {
    rawSha256: digest(raw), expandedSha256: digest(JSON.stringify(trials)),
    sections: groups.length, questions: trials.length, uniqueMessages: original.length,
    evidence: original.filter(r => r.kind === '+').length,
    localDistractorsPerQuestion: 15, backgroundPerQuestion: 15,
    zeroOverlapQuestions: 4, multiEvidenceQuestions: 4,
    methods: ['bm25', 'k60', 'k1', 'k5', 'k1cos', 'k5cos'], cutoffs: [1, 3, 5, 10, 20, 'all'],
    primary: 'complete@10', secondary: ['complete@3', 'complete@20', 'microRecall', 'macroRecall', 'meanTurns', 'meanChars', 'p95Chars'],
  }
  return { lock, trials }
}
export type Trial = ReturnType<typeof materialize>['trials'][number]

export function verifiedCases() {
  const data = materialize()
  assert.deepEqual(data.lock, JSON.parse(readFileSync(lockFile, 'utf8')), 'Frozen holdout does not match')
  return data
}
