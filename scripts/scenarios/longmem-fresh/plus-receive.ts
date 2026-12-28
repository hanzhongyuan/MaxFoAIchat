import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { writeNew } from '../../review/bridge.ts'
import { read, decode } from '../longmem/run.ts'
import { directory, groups } from './plan.ts'

const [tag, reader] = process.argv.slice(2)
assert.match(tag, /^plus-[A-Za-z0-9]{6}$/)
assert.match(reader, /^[1-4]$/)
const out = join(directory, tag)
const plan = JSON.parse(read(join(out, 'plan.json')).toString('utf8'))
const raw = readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim()
const group = JSON.parse(raw)
const keys = groups[Number(reader) - 1]
assert.deepEqual(Object.keys(group).sort(), [...keys].sort())
assert.deepEqual(plan.blindGroups[Number(reader)-1], keys)
for (const slot of keys) {
  assert.equal(decode(Buffer.from(JSON.stringify({ answer: group[slot] }))), group[slot])
  read(join(out, 'local', slot, 'request.json'))
}
writeNew(join(out, 'local', 'reader-' + reader + '.json'), raw + '\n')
for (const slot of keys) writeNew(join(out, 'local', slot, 'answer.json'), { answer: group[slot] })
console.log('Recorded', keys)
