import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ContextBuilder, createRuntimeContext, type ContextScope } from '../src/harness/context/index.ts'
import { MemoryManager } from '../src/harness/memory/index.ts'
import { loadWordVectors } from '../src/harness/rag/index.ts'
import { AgentLoop, type DirectedReply, type WaitCondition } from '../src/harness/runtime/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('HX21 · 年报任务等待期间换记忆检索，接任者确认的单位只在下一轮生效', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const owner = { actorId: '甲', scopeId: 'annual', purpose: 'report' }
  const allow = { authorize: () => true }
  const original = new MemoryManager(db, allow)
  original.ensureScope(owner)
  const proposal = original.propose(owner, { text: '金额按元列示' })
  const first = original.confirm(owner, proposal.id, proposal.version)
  const edit = original.edit(owner, first.id, first.version, { text: '收入按万元列示' })
  const wait: WaitCondition = { kind: 'material', id: edit.id, revision: edit.version,
    responder: owner.actorId, subject: first.id }

  // The application resolves the active memory on each read. Keep the loop and bridge alive.
  let active = original
  const builder = new ContextBuilder(db, { ...allow, currentVersion(_, ref) {
    if (ref.scope !== owner.scopeId) return ref.version
    const row = active.read(owner, ref.id)
    return row && String(row.version)
  } })
  const manifests: [ContextScope, string][] = []
  const bridge = createRuntimeContext(builder, {
    model: 'local', protocol: 'chat', audience: [owner.actorId], window: 4096, reserve: 512,
    materials: () => active.lookup(owner, '金额').items.map(row => ({
      kind: 'memory', scope: row.scopeId, id: row.id, version: String(row.version), text: row.text, required: true,
    })),
    onPrepared: (ctx, id) => manifests.push([ctx, id]),
  })
  const prompts: string[] = []
  const loop = new AgentLoop(db, { ...allow, context: bridge.context, meteredAdapter: true, model(input) {
    const prepared = bridge.prepare(input)
    if (!prepared.beforeAttempt(input.requestId)) return { kind: 'unavailable', reason: '未放行' }
    const prompt = prepared.messages.map(m => m.content).join('\n')
    prompts.push(prompt)
    if (prompts.length === 1) return { kind: 'wait', waits: [wait] }
    const amount = /收入 (\d+) 元/u.exec(prompt)?.[1]
    if (!amount || !prompt.includes('按万元列示')) return { kind: 'invalid', reason: '缺少金额或单位' }
    return { kind: 'answer', text: '收入 ' + Number(amount) / 10000 + ' 万元' }
  } })
  const request = { id: 'draft', taskId: 'chapter3', actorId: owner.actorId, purpose: owner.purpose,
    prompt: '收入 1280000 元，等单位确认后起草第三章。', limits: { models: 2 } }
  const waiting = await loop.run(request)
  assert.equal(waiting.status, 'waiting')
  assert.deepEqual(waiting.waits, [wait])
  assert.match(prompts[0], /金额按元列示/u)
  assert.doesNotMatch(prompts[0], /万元/u)

  // The revision no longer contains the search term. Only the new encoder links 金额 and 收入.
  const vectors = loadWordVectors('2 2\n金额 1 0\n收入 1 0', () => true)
  active = original.replace(owner, { ...allow, embed: vectors.embed })
  assert.throws(() => original.confirm(owner, edit.id, edit.version), { code: 'stale' })
  assert.ok(builder.verify(...manifests[0]).ok)
  const revised = active.confirm(owner, edit.id, edit.version)
  assert.equal(revised.version, 2)
  assert.equal(builder.verify(...manifests[0]).ok, false)
  assert.deepEqual((await loop.resume(request.id)).waits, [wait])
  assert.equal(prompts.length, 1)

  // The receipt signals completion without handing the model the new wording.
  const reply: DirectedReply = { ...wait, channel: 'direct', outcome: 'satisfied',
    evidence: revised.id + '@' + revised.version }
  assert.equal(loop.supply(request.id, reply), 'received')
  assert.equal(loop.supply(request.id, reply), 'duplicate')
  const done = await loop.resume(request.id)
  assert.equal(done.workId, waiting.workId)
  assert.equal(done.status, 'candidate')
  assert.equal(done.text, '收入 128 万元')
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /收入按万元列示/u)
  assert.doesNotMatch(prompts[1], /金额按元列示/u)
  assert.deepEqual(builder.inputs(...manifests[1]).filter(r => r.kind === 'memory').map(r => [r.id, r.version]),
    [[first.id, '2']])

  // Switching back loses the synonym match, but preserves both the revision and completed work.
  active = active.replace(owner, allow)
  assert.deepEqual(active.lookup(owner, '金额').items, [])
  assert.deepEqual(active.read(owner, first.id), revised)
  assert.deepEqual(await loop.run(request), done)
  assert.equal(prompts.length, 2)
  assert.equal(loop.guard.inspect(request.id).work.used.models, 2)
})
