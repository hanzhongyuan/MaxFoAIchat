import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const project = resolve(import.meta.dirname, '../../..')
export const output = join(project, 'artifacts/toolqa-extra')
export const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
export const json = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
export const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// Compare the raw first line of earlier queue requests as well as upstream IDs.
export function history() {
  const summaries = globSync(['artifacts/evals/toolqa-*/summary.json',
    'artifacts/*/round-*/artifacts/evals/toolqa-*/summary.json'], { cwd: project })
    .map(s => s.replaceAll('\\', '/')).filter(s => !s.startsWith('artifacts/toolqa-extra/')).sort()
  const questions = new Map<string, string>()
  const prior = summaries.map(file => {
    const path = join(project, file)
    const summary = json(path)
    assert.equal(summary.suite, 'toolqa')
    for (const { id, number } of summary.cases) {
      const first = json(join(dirname(path), 'requests', String(number).padStart(4, '0') + '-01.json'))
      assert.equal(first.id, id)
      const key = normalize(first.messages.find((m: { role: string }) => m.role === 'user').content.split('\n')[0])
      if (questions.has(id)) assert.equal(questions.get(id), key)
      questions.set(id, key)
    }
    return { file, sha256: digest(path), count: summary.total }
  })
  assert.ok(questions.size >= 19 && prior.some(p => p.file.includes('toolqa-challenge/')))
  return { prior, ids: [...questions.keys()].sort(), keys: new Set(questions.values()) }
}
