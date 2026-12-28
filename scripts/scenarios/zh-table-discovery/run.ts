import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runEvaluation, type EvalReply } from '../../evals/engine.ts'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { grade, hash, load, suite, summarize, type Desk, type Packet } from './cases.ts'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function decode(bytes: Buffer): EvalReply {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.ok(object(value) && Object.keys(value).length === 1)
  if (typeof value.answer === 'string' && value.answer.trim()) return { answer: value.answer }
  assert.ok(Array.isArray(value.calls) && value.calls.length)
  return { calls: value.calls.map(item => {
    assert.ok(object(item) && Object.keys(item).length === 2 && typeof item.name === 'string' && item.name.trim() && object(item.args))
    return { name: item.name, args: item.args }
  }) }
}

export function snapshot(path: string) {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 256_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}

export interface Witness {
  name: string
  issued: string
  request: string
  received?: string
  reply?: string
}

async function run(root: string, desk: Desk) {
  const folder = join(root, 'local', desk.id)
  for (const part of ['requests', 'answers']) mkdirSync(join(folder, part), { mode: 0o700, recursive: true })
  const packets: Packet[] = [], witnesses: Witness[] = []
  const result = await runEvaluation(suite, desk.scenario, async ({ id, turn, messages, tools }, signal) => {
    assert.equal(id, desk.id)
    assert.equal(turn, packets.length + 1)
    const name = 'turn-' + String(turn).padStart(2, '0') + '.json'
    const request = join(folder, 'requests', name), answer = join(folder, 'answers', name)
    assert.equal(realpathSync.native(join(folder, 'requests')), join(folder, 'requests'))
    assert.equal(realpathSync.native(join(folder, 'answers')), join(folder, 'answers'))
    assert.ok(!existsSync(answer))
    const packet = { messages, tools }
    const raw = JSON.stringify(packet, null, 2) + '\n'
    const witness: Witness = { name, issued: new Date().toISOString(), request: hash(raw) }
    witnesses.push(witness)
    packets.push(packet)
    writeNew(request, raw)
    console.log(desk.id, name)
    return waitForReply(answer, signal, 200, snapshot, bytes => {
      assert.equal(hash(snapshot(request)), witness.request)
      witness.received = new Date().toISOString()
      witness.reply = hash(bytes)
      return decode(bytes)
    })
  }, { deliveryMode: 'discover' })
  const score = grade(desk, result, packets)
  writeNew(join(root, 'results', desk.id + '.json'), { score, witnesses, ledgerDigest: hash(JSON.stringify(result.trace)) })
  return score
}

if (import.meta.main) {
  delete process.env.MAXFO_VECTORS_FILE
  const { desks, plan } = load()
  const base = resolve('artifacts', suite)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync.native(base), base)
  const root = mkdtempSync(join(base, 'run-'))
  mkdirSync(join(root, 'results'), { mode: 0o700 })
  writeNew(join(root, 'plan.json'), { started: new Date().toISOString(), plan })
  console.log(root)
  const summary = summarize(await Promise.all(desks.map(desk => run(root, desk))))
  writeNew(join(root, 'summary.json'), summary)
  console.log(summary)
  if (summary.passed !== desks.length) process.exitCode = 1
}
