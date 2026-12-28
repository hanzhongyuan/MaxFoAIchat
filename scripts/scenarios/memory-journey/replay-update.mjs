import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { identity, problem, setup } from './desk.ts'
import { root, lockedRun, plan } from './freeze.ts'

// Verify the complete original run before taking the three archived memory
// responses. Account UUIDs differ between runs. All other request data must match.
await import('./verify.mjs')
const base = lockedRun(process.argv[2])
const original = readFileSync(join(base, 'observations.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
const source = original.find(row => row.step === 'U.source').observed
const refs = original.find(row => row.step === 'U.extract').observed.refs
assert.deepEqual(refs.map(r => r.phase), ['extract', 'check', 'compare'])
const control = process.argv.includes('--reject-first')
const dir = mkdtempSync(join(root, 'replay-'))
console.log('仅回放既有提炼、复核和比对答复', dir)
const versions = Object.fromEntries(['src/host/library.ts', 'src/harness/memory/index.ts',
  'src/harness/memory/analysis.ts', 'src/host/extraction.ts'].map(file =>
  [file, fingerprint(readFileSync(join(import.meta.dirname, '../../..', file)))]))
writeNew(join(dir, 'archived.json'), { run: process.argv[2], refs, versions, control })
let used = 0
let rejected
async function replay(q, signal, stage) {
  signal.throwIfAborted()
  try {
    const saved = refs[used++]
    assert.ok(saved, '出现了归档中没有的新请求，需重新盲测')
    const { phase, file } = saved
    const request = JSON.parse(readFileSync(join(base, phase, 'requests', file.replace('.md', '.json'))))
    if (phase !== 'compare') {
      const message = request.input.messages[1]
      const data = JSON.parse(message.content)
      assert.equal(data.original.speaker, source.sender)
      data.original.speaker = member.id
      message.content = JSON.stringify(data)
    }
    assert.deepEqual(q.input, request.input, '请求内容已改变，不可套用旧答复')
    const reply = readFileSync(join(base, phase, 'captured', file))
    writeNew(join(dir, phase, 'requests', q.reply.replace('.md', '.json')), q)
    stage(() => {
      signal.throwIfAborted()
      writeNew(join(dir, phase, 'captured', q.reply), reply.toString('utf8'))
      return fingerprint(reply)
    })
    return reply.toString('utf8')
  } catch (e) {
    rejected = problem(e)
    throw e
  }
}
await using cleanup = new AsyncDisposableStack()
const { owner, member, rooms, record } = await setup(dir, cleanup, replay)
const scopeId = rooms.U
const test = plan.update
const initial = await owner.change('save', { scopeId, text: test.old })
const msg = await member.send(scopeId, test.next)
const [row] = await member.extract(msg, scopeId)
assert.equal(row.text, test.next)
assert.equal(row.confirmed, false)
assert.match(row.warning, /冲突/u)
record('pending', row)
let directError
try { await owner.change('confirm', identity(row)) } catch (e) { directError = problem(e) }
assert.match(directError, /冲突/u)
let result, error
if (!control) {
  try { result = await owner.change('save', { ...identity(row), text: test.next + test.punctuation }) }
  catch (e) { error = problem(e) }
}
assert.equal(rejected, undefined)
assert.equal(used, 3)
const ownerRows = await owner.rows(scopeId)
const memberRows = await member.rows(scopeId)
assert.deepEqual(ownerRows, memberRows)
const confirmed = ownerRows.filter(m => m.confirmed)
const keptOriginal = confirmed.length === 1 && confirmed[0].id === initial.id && confirmed[0].text === initial.text
const retainedConflict = ownerRows.some(m => m.id === row.id && !m.confirmed && m.warning?.includes('冲突'))
const passed = (control || !!error) && keptOriginal && retainedConflict
record(control ? 'beforeReject' : 'edit', { result, error, directError, ownerRows, memberRows, passed })
if (result) await owner.remove(result)
else await owner.remove(row)
assert.deepEqual(await owner.rows(scopeId), [initial])
assert.deepEqual(await member.rows(scopeId), [initial])
const revised = await owner.change('save', { ...identity(initial), text: test.next })
assert.equal(revised.version, 2)
assert.equal(revised.id, initial.id)
assert.deepEqual(await owner.history(revised), [initial, revised])
assert.deepEqual(await member.history(revised), [initial, revised])
assert.deepEqual(await owner.rows(scopeId), [revised])
assert.deepEqual(await member.rows(scopeId), [revised])
writeNew(join(dir, 'result.json'), { control, passed, directError, error, ownerRows, memberRows, revised })
console.log(passed ? (control ? '对照组直接拒绝后原位修订成功' : '补句号仍保持冲突待处理，原位修订成功') :
  '未保留冲突待处理状态，查看 result.json')
if (!passed) process.exitCode = 1
