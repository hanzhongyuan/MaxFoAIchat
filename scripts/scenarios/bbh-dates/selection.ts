import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { EvalCase } from '../../evals/types.ts'

export const root = resolve(import.meta.dirname, '../../../artifacts/bbh-dates')
export const revision = '9ee07bd481feebf959a6b59d61ea57bdcf30964d'
export const url = 'https://raw.githubusercontent.com/suzgunmirac/BIG-Bench-Hard/' + revision + '/'
export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const sources = [
  { task: 'date_understanding', count: 250, sha256: '0148d4ac5fca05b2f82373e5fef7208e15363b9c6079493034d77b3dab496bf5' },
  { task: 'temporal_sequences', count: 250, sha256: '92a1189faaa84aacc4c405aaa13f13f48c2992eb884772eedb622505252baef5' },
]
type Example = { input: string, target: string }

export function readSource({ task, sha256, count }: typeof sources[number]) {
  const bytes = readFileSync(join(root, 'source', task + '.json'))
  assert.equal(hash(bytes), sha256)
  const { examples } = JSON.parse(bytes.toString()) as { examples: Example[] }
  assert.equal(examples.length, count)
  return examples
}

export function buildCase(id: string, { input, target }: Example): EvalCase {
  const labels = [...input.matchAll(/^\(([A-Z])\) /gmu)].map(m => m[1])
  assert.ok(labels.length >= 2 && labels.join('') === 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.slice(0, labels.length))
  assert.ok(/^\([A-Z]\)$/u.test(target) && labels.includes(target[1]))
  return {
    id, prompt: input + '\n\nReply with exactly one uppercase option letter. Do not include parentheses or an explanation.',
    score(answer, trace) {
      if (trace.length || answer.length !== 1 || !labels.includes(answer)) return { passed: false, reason: 'invalid_answer_format' }
      const passed = answer === target[1]
      return { passed, reason: passed ? 'matched' : 'answer_mismatch' }
    },
  }
}

export function select() {
  const pools = sources.map(readSource)
  const chosen = Array.from({ length: 6 }, (_, k) => sources.map(({ task }, source) => {
    const pool = pools[source]
    const midpoint = Math.floor((2 * k + 1) * pool.length / 12)
    // The fifth anniversary in example 145 has no valid option. Excluded before dispatch.
    const index = midpoint + Number(task === 'date_understanding' && midpoint === 145)
    return { task, index, row: pool[index] }
  })).flat()
  const cases = chosen.map(({ row, task, index }) => buildCase('bbh/' + task + '.json#examples[' + index + ']', row))
  assert.equal(new Set(cases.map(item => item.prompt)).size, 12)
  const plan = {
    revision, url, sources,
    sampling: 'For each of two source files, take floor((2k+1)*N/12) for k=0..5, zero-based. Interleave the tasks. Groups of three.',
    exclusions: [{ task: 'date_understanding', index: 145, reason: 'No calendar-correct option', replacement: 146 }],
    scoring: 'First reply only, one uppercase letter. No tools, no second attempts. Missing, invalid or wrong replies count as zero.',
    questions: cases.map(({ prompt, id }, i) => ({
      name: 'q' + String(i + 1).padStart(2, '0') + '.json', id, group: 1 + Math.floor(i / 3),
      task: chosen[i].task, index: chosen[i].index, promptSHA256: hash(prompt),
    })),
  }
  return { plan, cases }
}

// Search only previous model requests. No previous answers enter sampling or grading.
export function checkPrior(cases: EvalCase[]) {
  const normalize = (s: string) => s.toLowerCase().replace(/\s+/gu, ' ').trim()
  const questions = cases.map(c => normalize(c.prompt.split('\nOptions:')[0]))
  assert.equal(new Set(questions).size, 12)
  const previous = resolve(root, '..')
  const files = readdirSync(previous, { recursive: true, encoding: 'utf8' })
    .map(s => s.replaceAll('\\', '/')).filter(s => !s.startsWith('bbh-dates/') && s.includes('/requests/') && s.endsWith('.json')).sort()
  assert.ok(files.length)
  const digests: string[] = []
  for (const path of files) {
    const data = readFileSync(join(previous, path), 'utf8')
    const normalized = normalize(data.replaceAll('\\n', ' ').replaceAll('\\r', ' '))
    assert.ok(!cases.some((item, i) => data.includes(item.id) || normalized.includes(questions[i])), path)
    digests.push(hash(path + '\n' + data))
  }
  return { priorRequests: files.length, priorSHA256: hash(digests.join('\n')), repeated: 0 }
}
