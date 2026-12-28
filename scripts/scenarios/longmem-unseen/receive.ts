import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { writeNew } from '../../review/bridge.ts'
import { read, decode } from '../longmem/run.ts'
import { directory, pairs } from './plan.ts'

const [tag, reader] = process.argv.slice(2)
assert.match(tag, /^run-[A-Za-z0-9]{6}$/)
assert.match(reader, /^[1-6]$/)
const out = join(directory, tag)
const plan = JSON.parse(read(join(out, 'plan.json')).toString('utf8'))
const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim()
const pair = JSON.parse(raw)
const keys = pairs[Number(reader) - 1]
assert.deepEqual(Object.keys(pair).sort(), [...keys].sort())
assert.deepEqual(plan.blindPairs[Number(reader)-1], keys)
for (const slot of keys) {
  assert.equal(decode(Buffer.from(JSON.stringify({ answer: pair[slot] }))), pair[slot])
  read(join(out, 'local', slot, 'request.json'))
}
writeNew(join(out, 'local', 'reader-' + reader + '.json'), raw + '\n')
for (const slot of keys) writeNew(join(out, 'local', slot, 'answer.json'), { answer: pair[slot] })
console.log('Recorded', keys)
