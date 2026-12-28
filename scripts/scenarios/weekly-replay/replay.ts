import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { fingerprint, writeNew } from '../../review/bridge.ts'

// Regression only. All proposals come from an already verified run, and only
// after the live host has emitted a matching new packet. Never score as blind.
const source = process.argv[2]
assert.match(source, /^round-[a-zA-Z0-9]{6}$/)
const root = resolve('artifacts/weekly-replay')
const original = join(root, source)
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const verify = (round: string, record = false) => {
  const result = execFileSync(process.execPath, [join(import.meta.dirname, 'verify.ts'), round, ...(record ? ['--record'] : [])],
    { encoding: 'utf8', windowsHide: true })
  return JSON.parse(result)
}
const baseline = verify(source)
assert.equal(baseline.replayOf, null)
const archive = join(original, read(join(original, 'channel.json')).inbox)
const seal = fingerprint(readFileSync(join(original, 'score.json')))
const prior = read(join(original, 'run.json'))
const normalize = (path: string) => {
  const packet = read(path)
  const ids = new Map<string, string>()
  for (const message of packet.messages) {
    if (message.role === 'user') message.content = message.content.replace(
      /^【原始证据 attachment-[a-f0-9-]{36}@[a-f0-9]{64}】/u, '【原始证据 attachment】')
    for (const call of message.tool_calls ?? []) {
      assert.ok(!ids.has(call.id))
      const tag = 'call-' + ids.size
      ids.set(call.id, tag)
      call.id = tag
    }
    if (message.role === 'tool') {
      assert.ok(ids.has(message.tool_call_id))
      message.tool_call_id = ids.get(message.tool_call_id)
    }
  }
  return packet
}
const child = spawn(process.execPath, [join(import.meta.dirname, 'run.ts')], {
  stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, timeout: 120_000,
})
const ended = once(child, 'close')
let round = '', target = '', responses = 0, matched = 0, mismatch: unknown
for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
  const directory = line.match(/^本轮 .*?(round-[a-zA-Z0-9]{6}) 模型目录 /u)
  if (directory) {
    round = directory[1]
    assert.notEqual(round, source)
    const dest = join(root, round)
    const { inbox } = read(join(dest, 'channel.json'))
    assert.match(inbox, /^artifacts\/live-desk\/run-[a-zA-Z0-9]{6}$/)
    target = join(dest, inbox)
    writeNew(join(dest, 'replay-source.json'), { source, seal, kind: 'archived-answers', independent: false })
    console.log('录制重放', round)
  }
  const packet = line.match(/requests\/(\d+\.json)/u)
  if (!packet) continue
  const name = packet[1]
  assert.ok(round && target)
  try {
    if (mismatch) throw mismatch
    assert.equal(prior.calls[matched].name, name)
    assert.deepEqual(normalize(join(target, 'requests', name)), normalize(join(archive, 'requests', name)))
    matched++
    if (name === baseline.cancelled) continue
    const bytes = readFileSync(join(archive, 'answers', name))
    const receipt = read(join(archive, 'captured', name))
    assert.equal(receipt.answerDigest, fingerprint(bytes))
    writeFileSync(join(target, 'answers', name), bytes, { flag: 'wx', mode: 0o600 })
    responses++
  } catch (error) {
    mismatch = error
    // A malformed proposal causes the desktop adapter to fail closed. This
    // lets the host dispose of the temporary account if a request has changed.
    if (name !== baseline.cancelled) writeNew(join(target, 'answers', name), { mismatch: true })
  }
}
const [exitCode] = await ended
if (mismatch) throw mismatch
assert.equal(exitCode, 0)
assert.equal(matched, baseline.requests)
assert.equal(responses, baseline.receipts)
const rerun = verify(round, true)
assert.equal(rerun.replayOf, source)
assert.deepEqual(rerun.observedDrift, [])
const fields = ['requests', 'receipts', 'cancelled', 'textsDeliveredByModel', 'toolExecutions', 'hostStops',
  'officialDeliveries', 'searches', 'loads', 'resumedDirectoryCalls', 'statistics', 'loadedRef', 'denials', 'official']
for (const field of fields) assert.deepEqual(rerun[field], baseline[field])
const summary = { source, seal, round, matched, responses, fields, independent: false }
writeNew(join(root, round, 'comparison.json'), summary)
console.log(summary)
