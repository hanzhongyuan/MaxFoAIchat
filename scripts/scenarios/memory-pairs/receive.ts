import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { directory } from './cases.ts'

// One verbatim pair per responder on stdin, encoded in UTF-8.
const root = directory()
const desk = process.argv[3]
assert.match(desk ?? '', /^d[1-6]$/u)
const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/u, '').trim()
const answers: unknown = JSON.parse(raw)
assert(Array.isArray(answers) && answers.length === 2 && answers.every(t => typeof t === 'string' && t.trim()))
const files = ['a', 'b'].map(letter => desk + letter + '-01.json')
for (const file of files) {
  assert(existsSync(join(root, 'requests', file)))
  assert(!existsSync(join(root, 'answers', file)))
}
writeNew(join(root, desk + '.json'), raw + '\n')
files.forEach((file, i) => writeNew(join(root, 'answers', file), { answer: answers[i] }))
