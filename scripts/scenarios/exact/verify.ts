import assert from 'node:assert/strict'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chatPayload } from '../../../src/harness/model/codec.ts'
import type { ModelMessage } from '../../../src/harness/model/types.ts'
import { fingerprint as identity } from '../../../src/harness/runtime/identity.ts'
import { intentDigest, ToolManager } from '../../../src/harness/tools/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { EvalReply } from '../../evals/engine.ts'
import { fingerprint } from '../../review/bridge.ts'
import { desks, lookupRef, scenarios, type Desk } from './cases.ts'
import { score, summarize, type Evidence } from './score.ts'

delete process.env.MAXFO_VECTORS_FILE
assert.match(process.argv[2] ?? '', /^run-[a-zA-Z0-9_-]{6}$/u)
const root = resolve('artifacts/exact', process.argv[2])
assert.equal(realpathSync.native(root), root)
function read(...parts: string[]) {
  const path = join(root, ...parts)
  assert.equal(realpathSync.native(path), path)
  return readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')
}
const plan = JSON.parse(read('plan.json'))
assert.deepEqual(plan.plan, desks.map(({ id, scenario, version }) => ({ id, scenario: scenario.id, version })))
assert.equal(plan.casesDigest, fingerprint(JSON.stringify(scenarios)))
assert.equal(plan.scoreDigest, fingerprint(readFileSync(new URL('./score.ts', import.meta.url), 'utf8')))
assert.deepEqual(plan.encoder, embeddingInfo())
const seen = new Set<string>()
const packetBytes = { v1: { named: 0, descriptionOnly: 0 }, v2: { named: 0, descriptionOnly: 0 } }
function unique(id?: string) {
  assert.ok(id && !seen.has(id), '缺失或重复的标识')
  seen.add(id)
}

/** Reconstruct the messages and aliases from the actual ledger. Only local catalogue lookups are replayed. */
async function verify(desk: Desk) {
  const { id, scenario, version } = desk
  const { data, result }: { data: Evidence; result: ReturnType<typeof score> } = JSON.parse(read('results', id + '.json'))
  const { actorId, workId, operations, witnesses, executions } = data
  unique(actorId)
  unique(workId)
  const files = witnesses.map((_, index) => 'turn-' + String(index + 1).padStart(2, '0') + '.json')
  for (const part of ['requests', 'answers']) assert.deepEqual(readdirSync(join(root, id, part)).sort(), files)
  const db = new SqliteStore(':memory:')
  const ctx = { actorId, taskId: workId, main: true, runId: 'audit', purpose: 'answer' }
  const messages: ModelMessage[] = [{ role: 'user', content: scenario.prompt }]
  let time = Date.parse(plan.started)
  try {
    const catalog = lookupRef(version)
    const allowed = new Set([catalog, ...scenario.fixtures.map(f => f.ref)])
    const tools = new ToolManager(db, {
      ...(version === 'v2' ? { exactNameLookup: true } : {}), embed, maxRetries: 0,
      authorize: (scope, tool) => scope.main && scope.actorId === actorId && scope.taskId === workId &&
        tool.effect === 'read' && allowed.has(tool.ref),
    })
    for (const fixture of scenario.fixtures) tools.register({
      ...fixture.definition, execute: () => { throw new Error('不可重放业务操作') },
    })
    const config = { model: 'office-local', provider: 'openai-compatible' } as const
    const calls = []
    for (const [index, w] of witnesses.entries()) {
      assert.equal(w.name, files[index])
      assert.ok(time <= Date.parse(w.issued) && Date.parse(w.issued) <= Date.parse(w.received))
      time = Date.parse(w.received)
      unique(w.transmission)
      const requestId = data.modelRequests[index]
      unique(requestId)
      assert.equal(requestId, identity([workId, index + 1, '1']))
      const input = read(id, 'requests', w.name)
      const raw = read(id, 'answers', w.name)
      assert.equal(fingerprint(input), w.request)
      assert.equal(fingerprint(raw), w.reply)
      const definitions = tools.definitions(ctx, tools.selected(ctx).map(t => t.ref))
      const { body, byName } = chatPayload({ config, requestId, workId, actorId, messages, tools: definitions }, messages)
      const expected = JSON.parse(JSON.stringify({ messages: body.messages, tools: body.tools }))
      const packet = JSON.parse(input)
      assert.deepEqual(packet, expected)
      packetBytes[version][scenario.named ? 'named' : 'descriptionOnly'] += Buffer.byteLength(JSON.stringify(packet))
      const reply: EvalReply = JSON.parse(raw)
      const [transmission] = data.transmissions[index]
      assert.equal(transmission.transmissionId, w.transmission)
      assert.equal(transmission.finishReason, 'answer' in reply ? 'stop' : 'tool_calls')
      const step = index + 1
      const batch = operations.filter(op => op.step === step)
      if ('answer' in reply) {
        assert.equal(step, witnesses.length)
        assert.deepEqual(reply, { answer: data.text })
        assert.equal(batch.length, 0)
        continue
      }
      assert.ok(step < witnesses.length && batch.length)
      assert.deepEqual(reply, { calls: reply.calls.map(({ name, args }) => ({ name, args })) })
      assert.deepEqual(reply.calls.map(c => ({ ref: byName.get(c.name), args: c.args })),
        batch.map(op => ({ ref: op.call.ref, args: op.call.args })))
      messages.push({ role: 'assistant', content: '', calls: batch.map(op => op.call) })
      for (const [i, op] of batch.entries()) {
        calls.push(op)
        unique(op.id)
        unique(op.call.id)
        assert.equal(op.id, identity([workId, workId, step, i]))
        assert.ok(op.result)
        const { status, output, receipt, reason } = op.result
        const call = { ...op.call, id: op.id }
        unique(op.result.requestId)
        assert.equal(op.result.digest, intentDigest(ctx, call))
        if (op.call.ref === catalog) {
          const replay = await tools.execute(ctx, call)
          assert.deepEqual({ status, output, reason, receipt },
            { status: replay.status, output: replay.output, reason: replay.reason, receipt: replay.receipt })
        } else {
          const record = executions.find(e => e.operationId === op.id)
          assert.ok(record)
          assert.equal(record.ref, op.call.ref)
          assert.deepEqual(record.args, op.call.args)
          assert.equal(record.requestId, op.result.requestId)
          assert.deepEqual(record.response.output, output)
          assert.equal(record.response.receipt, receipt)
        }
        messages.push({ role: 'tool', callId: op.call.id, content: JSON.stringify({ status, output, receipt, reason }) })
      }
    }
    assert.deepEqual(calls, operations)
    assert.equal(data.meters.models, witnesses.length)
    assert.equal(data.meters.tools, operations.reduce((n, op) => n + op.result!.attempts, 0))
    const computed = score(desk, data)
    assert.deepEqual(computed, result)
    return computed
  } finally {
    db.close()
  }
}

const results = []
for (const desk of desks) results.push(await verify(desk))
const summary = summarize(results)
assert.deepEqual(summary, JSON.parse(read('summary.json')))
console.table(results)
console.log(summary.all)
console.log('各轮 messages 和 tools 压缩为单行 JSON 后累计的 UTF-8 字节数', packetBytes)
if (results.some(row => !row.passed)) process.exitCode = 1
