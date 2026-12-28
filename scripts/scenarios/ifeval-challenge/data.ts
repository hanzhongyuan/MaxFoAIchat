import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { revision, selectSamples, type Sample } from '../../evals/ifeval/data.ts'

const path = revision + '/instruction_following_eval/data/input_data.jsonl'
const cache = new URL('../../../.cache/ifeval-challenge/selected.jsonl', import.meta.url)
export const source = {
  url: 'https://raw.githubusercontent.com/google-research/google-research/' + path,
  card: 'https://huggingface.co/datasets/google/IFEval',
  license: 'Apache-2.0', revision, rows: 541,
  originalSampleSha256: '2f2e9d5106ff3037311dd168388896a2efc6dee8fa68fa6de799a3aaad63bc24',
  selectedSha256: '1bc7ce81dbee924fb83c64af1ec97d7d137a72acd1ebf787a59779d2cc7edd17',
  keys: [1069, 1237, 1325, 1825, 1897, 19, 2380, 260, 2909, 3084, 3287, 349],
}

function checked(text: string): Sample[] {
  assert.equal(createHash('sha256').update(text).digest('hex'), source.selectedSha256)
  const samples = text.trimEnd().split('\n').map(line => JSON.parse(line) as Sample)
  assert.deepEqual(samples.map(s => s.key), source.keys)
  return samples
}

export const load = () => checked(readFileSync(cache, 'utf8'))

// Only this explicit command makes a network request. It never updates the original cache.
if (import.meta.main) {
  const response = await fetch(source.url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  const raw = await response.text()
  selectSamples(raw) // Validate upstream row count and original eight-record digest.
  const selected = raw.trimEnd().split(/\r?\n/).filter(line => source.keys.includes(JSON.parse(line).key)).join('\n') + '\n'
  checked(selected)
  mkdirSync(new URL('./', cache), { recursive: true })
  writeFileSync(cache, selected, { flag: 'wx' })
}
