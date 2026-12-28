import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { globSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const project = resolve(import.meta.dirname, '../../..')
export const output = join(project, 'artifacts/annual-table-trial')
export const source = join(output, 'sources')
export const revision = '870accc41953dcde885aabeb963d94aabdc0fbc3'
export const hashes = {
  'tatqa_dataset_dev.json': '8da095a819af6db3c14877c6df2d4d29960e41d1a63dd1fa853507bd2a616af5',
  'tatqa_metric.py': '2aeeac479f89f8c76300af1cc0e8d098eb86af84bc386b38b6ab4af484a6dea8',
  'tatqa_utils.py': 'a84bb2f960737cf0a53733637a674cc4b20ef030a2be6a4b21dc2c4356f415ec',
  'tatqa_eval.py': 'a4110626c477e7ed88f42b5edeb8449eaa9a4370740a627631b4a462bcf43762',
  LICENSE: '46e27ffbc49c3fd44a9595c2213f8a5f4319a81b53238e49ce1eec39e7e25662',
}
export const digest = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
export const read = (path: string) => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
interface Question {
  uid: string
  question: string
  scale: string
  answer: number | string[]
  answer_from: string
  answer_type: string
  req_comparison: boolean
}
interface Context {
  table: { uid: string, table: string[][] }
  paragraphs: { order: number, text: string }[]
  questions: Question[]
}

// Zero-based developer split indices. The final column is a predeclared local
// rubric for rows / paragraphs carrying the numerical evidence. Never sent to responders.
const picks: [number, number, string][] = [
  [127, 0, 'R7 P4'], [23, 5, 'P5 P6'], [91, 5, 'R5 R7'],
  [24, 4, 'R3 P2'], [126, 3, 'R3'], [89, 3, 'R5'],
  [232, 5, 'R3 R6'], [272, 3, 'R5'], [159, 3, 'R7'],
  [264, 3, 'R4'], [248, 4, 'R6'], [32, 5, 'R7'],
  [164, 3, 'R3'], [18, 5, 'R6'], [241, 4, 'R3 R6'],
  [236, 5, 'P7'], [133, 5, 'P3'], [120, 5, 'R6'],
]
export function select() {
  for (const [file, expected] of Object.entries(hashes)) assert.equal(digest(join(source, file)), expected)
  const all: Context[] = read(join(source, 'tatqa_dataset_dev.json'))
  assert.equal(all.length, 278)
  assert.equal(all.flatMap(item => item.questions).length, 1668)
  const items = picks.map(([context, question, basis], i) => {
    const item = all[context]
    const q = item.questions[question]
    const values = Array.isArray(q.answer) ? q.answer : [q.answer]
    assert.equal(values.length, 1)
    const target = Number(values[0])
    assert.ok(Number.isFinite(target) && Number(target.toFixed(2)) === target)
    const table = Object.fromEntries(item.table.table.map((cells, j) => ['R' + (j + 1), cells]))
    const notes = Object.fromEntries(item.paragraphs.map(p => ['P' + p.order, p.text]))
    const required = basis.split(' ')
    assert.ok(required.every(key => Object.hasOwn(table, key) || Object.hasOwn(notes, key)))
    return { context, question, number: i + 1, group: i % 3 + 1, q, target, required, table, notes, tableId: item.table.uid }
  })
  assert.equal(new Set(items.map(x => x.tableId)).size, items.length)
  assert.equal(new Set(items.map(x => normalize(x.q.question))).size, items.length)
  return items
}
export type Item = ReturnType<typeof select>[number]

export function history(items: Item[]) {
  const files = globSync('artifacts/**/requests/*-01.json', { cwd: project })
    .map(s => s.replaceAll('\\', '/')).filter(s => !s.startsWith('artifacts/annual-table-trial/')).sort()
  const checked = []
  for (const file of files) {
    const path = join(project, file)
    const packet = read(path)
    const prompt = packet.messages?.find((m: {role: string}) => m.role === 'user')?.content
    if (typeof prompt !== 'string') continue
    const text = normalize(prompt)
    assert.ok(!items.some(x => packet.id === x.q.uid || text.includes(normalize(x.q.question))), 'Historical duplicate ' + file)
    checked.push([file, digest(path)])
  }
  assert.ok(checked.length > 100)
  return checked
}
