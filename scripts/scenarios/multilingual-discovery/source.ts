import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { questions, revision } from '../../evals/bfcl/source.ts'
import { fingerprint } from '../../review/bridge.ts'
import type { Question, Key } from '../../evals/bfcl/index.ts'

export { revision }
const root = new URL('../../../artifacts/multilingual-discovery/source/', import.meta.url)
function source(category: string, answers: boolean, rows: number, bytes: number, sha256: string) {
  const path = (answers ? 'possible_answer/' : '') + 'BFCL_v4_live_' + category + '.json'
  return { path, answers, rows, bytes, sha256, api: new URL(path + '?ref=' + revision, questions.api).href }
}

export const files = [
  source('irrelevance', false, 884, 2209534, '6559fda2beaceb609a2cd2e504c65b4a56cb448e1ef88fddfd199e163d163349'),
  source('multiple', false, 1053, 3891277, 'fd8ccfad4d911420d0e3341dbe2fff77d1d341da934248b9bb2bda24ab3a10c8'),
  source('parallel', false, 16, 15649, '6c26e9fdc3350cf596e6d1ea9c179cbff834761bccf562f4141ed29a839ca421'),
  source('parallel_multiple', false, 24, 82332, '21d4b9319c1faac431e22757b367ea28917fe467364c3a4b17f16ec06d4f6e79'),
  source('multiple', true, 1053, 199668, '97e90d59c5bd76c55a2920ce93e5566e9046307d3f558578f085f9d3a56c3084'),
  source('parallel', true, 16, 4972, '8a9f189ff0e832ebbbbdade1fd95a7dbcc67406e9177df3f0aad76f59ab00350'),
  source('parallel_multiple', true, 24, 7420, 'f5b5f360556c5feb51db46fb9f56ee4b304f4b45b161599bbb14161c98a2873f'),
]

function verify(file: typeof files[number], bytes: Buffer) {
  assert.equal(bytes.length, file.bytes, file.path)
  assert.equal(fingerprint(bytes), file.sha256, file.path)
}

if (import.meta.main && process.argv[2] === '--download') {
  for (const file of files) {
    const local = new URL(file.path, root)
    if (existsSync(local)) { verify(file, readFileSync(local)); continue }
    const res = await fetch(file.api, {
      headers: { Accept: 'application/vnd.github.raw+json' }, redirect: 'error', signal: AbortSignal.timeout(30000),
    })
    assert.equal(res.status, 200)
    const bytes = Buffer.from(await res.arrayBuffer())
    verify(file, bytes)
    mkdirSync(new URL('.', local), { recursive: true })
    writeFileSync(local, bytes, { flag: 'wx', mode: 0o600 })
  }
}

export function load() {
  const questions = new Map<string, Question>()
  const keys = new Map<string, Key>()
  for (const file of files) {
    const bytes = readFileSync(new URL(file.path, root))
    verify(file, bytes)
    const lines = bytes.toString('utf8').trimEnd().split('\n')
    assert.equal(lines.length, file.rows)
    for (const line of lines) {
      const data = JSON.parse(line)
      const target = file.answers ? keys : questions
      assert.ok(!target.has(data.id))
      target.set(data.id, data)
    }
  }
  for (const id of questions.keys()) assert.equal(keys.has(id), !id.startsWith('live_irrelevance_'))
  return { questions, keys }
}
