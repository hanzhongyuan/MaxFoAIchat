import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ContextBuilder, createRuntimeContext, type ContextBlock } from '../src/harness/context/index.ts'
import { MemoryManager, type MemoryRevision, type MemoryService } from '../src/harness/memory/index.ts'
import { ModelManager, type ModelConfig, type ModelRequest } from '../src/harness/model/index.ts'
import { RoleManager, type RoleBinding, type RoleChange } from '../src/harness/roles/index.ts'
import { AgentLoop, type LoopOptions, type RuntimeModel, type ToolPort } from '../src/harness/runtime/index.ts'
import { intentDigest, ToolManager, type ToolContext, type ToolDefinition, type ToolResult } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const owner = { actorId: '甲', scopeId: 'annual', purpose: 'report' }
const allow = { authorize: () => true }
const config: ModelConfig = { provider: 'deterministic', model: 'specified', acceptsTools: true,
  reasoningEffort: 'high', supportedEfforts: ['high'] }
const request = { id: owner.scopeId, actorId: owner.actorId, purpose: owner.purpose, modelId: config.model,
  taskId: 'chapter3', prompt: '把核准段落交给丙，收到回执后复述金额。', limits: { models: 2, tools: 1 } }
const paragraph = '收入 128 万元'
const sheet: ContextBlock = { id: '底表', version: '3', kind: 'evidence', required: true, text: '收入 1,280,000 元' }

// This reader only implements the two public operations used by the sample application.
// It owns a detached revision index and has no store or connection to the original manager.
function revisionIndex(rows: MemoryRevision[], onRead: () => void): Pick<MemoryService, 'read' | 'history'> {
  const index = new Map(rows.map(r => [r.version, structuredClone(r)]))
  const history: MemoryService['history'] = (ctx, id) => ctx.actorId === owner.actorId &&
    ctx.scopeId === owner.scopeId && ctx.purpose === owner.purpose
    ? structuredClone([...index.values()].filter(r => r.id === id && r.scopeId === ctx.scopeId)
      .sort((a, b) => b.version - a.version)) : []
  return { history, read(ctx, id, version) {
    onRead()
    return history(ctx, id).find(row => version === undefined || version === row.version)
  } }
}

// A separate recovery-only ToolPort. It receives a public definition and one inspected operation,
// never ToolManager's ledger. New actions and authority changes are outside its grant.
function receiptPort(definition: ToolDefinition, pending: ToolResult, onReceipt: () => void): ToolPort {
  let result = structuredClone(pending)
  const matches = (ctx: ToolContext, id: string) => ctx.taskId === request.taskId &&
    ctx.actorId === request.actorId && ctx.purpose === request.purpose && id === pending.id
  const blocked = (id: string): ToolResult => ({ id, ref: definition.ref, status: 'blocked', attempts: 0 })
  return {
    load(ctx, ref) {
      if (!matches(ctx, pending.id) || ref !== definition.ref) throw new Error('Unavailable')
      return structuredClone(definition)
    },
    inspect(ctx, id) { return matches(ctx, id) ? structuredClone(result) : undefined },
    approve(_, id) { return blocked(id) },
    async execute(ctx, call) {
      return matches(ctx, call.id) && intentDigest(ctx, call) === pending.digest
        ? structuredClone(result) : blocked(call.id)
    },
    reconcile(ctx, id, proof) {
      if (!matches(ctx, id) || proof.operationId !== id || proof.ref !== definition.ref ||
          proof.effectId !== pending.effectId || proof.digest !== pending.digest || proof.outcome !== 'committed' ||
          !proof.receipt || (result.receipt && result.receipt !== proof.receipt)) return blocked(id)
      if (result.status === 'unknown') onReceipt()
      result = { ...result, status: 'succeeded', receipt: proof.receipt }
      return structuredClone(result)
    },
  }
}

for (const slot of ['memory', 'context', 'model', 'tools'] as const) {
  test('HX21 · 年报未决发送期间单独更换 ' + slot + '，拒绝漏项后交接并恢复', async t => {
    const dir = mkdtempDisposableSync(join(tmpdir(), 'harness-slot-'))
    const path = join(dir.path, 'annual.db')
    let db = new SqliteStore(path)
    t.after(() => { db.close(); dir.remove() })
    const memory = new MemoryManager(db, allow)
    memory.ensureScope(owner)
    const initial = memory.propose(owner, { text: '金额按元列示' }, { originId: 'M42' })
    const first = memory.confirm(owner, initial.id, initial.version)
    const edit = memory.edit(owner, first.id, first.version, { text: '金额按万元列示' })
    const current = memory.confirm(owner, edit.id, edit.version)
    const note = memory.propose(owner, { text: '旧批注发给乙' })
    const obsolete = memory.confirm(owner, note.id, note.version)
    const deletion = memory.requestDelete(owner, obsolete.id, obsolete.version)
    memory.confirm(owner, deletion.id, deletion.version)

    const mailbox: unknown[] = []
    const tools = new ToolManager(db, { ...allow, preapproved: () => true,
      filters: [(_, __, call) => call.args.to === '丙' && call.args.text === paragraph
        ? { type: 'allow' } : { type: 'deny' }] })
    const ref = tools.register({ service: 'fixture', bindingRef: 'outbox', name: 'send', version: '1',
      description: '交付核准段落', effect: 'external', recoverable: true,
      inputSchema: { type: 'object', required: ['to', 'text'], additionalProperties: false,
        properties: { to: { type: 'string' }, text: { type: 'string' } } },
      execute(args) { mailbox.push(args); return { outcome: 'unknown' } } })
    const sender = { ...request, runId: 'replay', main: true }
    const definition = tools.load(sender, ref)
    const inputs: string[] = []
    const model = new ModelManager(db, { ...allow, simulate(input) {
      inputs.push(JSON.stringify(input.messages))
      if (input.messages.some(m => m.role === 'tool')) return paragraph
      return [{ id: 'mail', ref, args: { to: '丙', text: paragraph } }]
    } })
    const changes: string[] = []
    const roles: RoleManager = new RoleManager(db, {
      accountId: owner.actorId,
      environment: d => ({ trusted: true, contract: d.contract, purpose: d.purpose,
        capabilities: [], dependencies: {}, permissionRevision: '1' }),
      readyToReplace: () => original.get(request.id)?.status === 'waiting',
    })
    function plan(implementation: string) {
      return roles.prepare({ roleId: slot, purpose: owner.purpose, contract: 'annual/' + slot,
        implementation, version: '1', publisher: 'fixture', artifactDigest: 'fixture/' + implementation,
        schemaVersions: ['1'] })
    }
    const baseline = plan('original')
    const old = await roles.activate(slot, baseline.bindingId, { start: () => true, verify: s => s.records })
    function record(id: string, kind: 'fact' | 'effect', bodyRef: string): RoleChange {
      return { kind: 'set', id, expectedRevision: 0, record: { scopeId: owner.scopeId, kind, bodyRef, schemaVersion: '1' } }
    }
    roles.commit(old, 'basis', [record('M42', 'fact', current.id + '@2'), record('comment', 'fact', obsolete.id)])
    roles.commit(old, 'withdraw', [{ id: 'comment', kind: 'delete', proofRef: deletion.id, expectedRevision: 1 }])

    // The application explicitly wires the active role and fences the previous loop via authorize.
    // RoleManager does not discover, construct or dispatch any of these implementations by itself.
    function open(ticket: RoleBinding, port: ToolPort, reader: Pick<MemoryService, 'read' | 'history'>) {
      const alternate = ticket.definition.implementation === 'alternate'
      const materials = (): ContextBlock[] => {
        const unit = reader.read(owner, current.id)!
        return [{ id: 'M42', version: String(unit.version), kind: 'memory', text: unit.text, required: true }, sheet]
      }
      const bridge = createRuntimeContext(new ContextBuilder(db, allow), { model: config.model, protocol: 'chat',
        window: 8192, reserve: 512, audience: [owner.actorId], acceptsTools: true, materials, tools: () => [definition] })
      const plain: NonNullable<LoopOptions['context']> = state => {
        changes.push('context')
        const data = materials().map(b => b.id + '@' + b.version + ' ' + b.text).join('\n')
        return [{ role: 'user', content: data }, ...state.messages]
      }
      const usePlain = alternate && slot === 'context'
      const run: RuntimeModel = input => {
        const prepared = usePlain ? { messages: input.messages, tools: [definition], beforeAttempt: input.beforeAttempt }
          : bridge.prepare(input)
        if (!alternate || slot !== 'model') return model.complete({ ...input, ...prepared, config })
        changes.push('model')
        if (input.modelId !== config.model || !prepared.beforeAttempt(input.requestId)) {
          return { kind: 'unavailable', reason: '指定模型不可用' }
        }
        inputs.push(JSON.stringify(prepared.messages))
        const text = prepared.messages.map(m => m.content).join('\n')
        const amount = /收入 ([\d,]+) 元/u.exec(text)?.[1]
        if (!amount || !text.includes('金额按万元列示')) return { kind: 'invalid', reason: '缺少依据' }
        return { kind: 'answer', text: '收入 ' + Number(amount.replaceAll(',', '')) / 10000 + ' 万元' }
      }
      return new AgentLoop(db, { authorize: () => roles.active(slot).bindingId === ticket.bindingId,
        tools: port, context: usePlain ? plain : bridge.context, model: run, meteredAdapter: true })
    }
    const original = open(old, tools, memory)
    const candidate = plan('alternate')
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const trial = roles.activate(slot, candidate.bindingId, {
      async start(input) {
        started.resolve()
        assert.deepEqual(input.tools, [])
        assert.ok(!input.snapshot.records.some(r => r.kind === 'effect'))
        await finish.promise
        return true
      },
      verify: s => s.records.filter(r => r.kind !== 'effect'),
    })
    await started.promise
    const waiting = await original.run(request)
    assert.equal(waiting.reason, 'tool-receipt')
    const op = waiting.operations[0]
    const pending = tools.inspect(sender, op.id)!
    assert.equal(pending.status, 'unknown')
    assert.ok(pending.effectId && pending.digest)
    const checkpoint = [record(op.id, 'effect', pending.effectId)]
    roles.commit(old, 'send', checkpoint)
    finish.resolve()
    await assert.rejects(trial, /Incomplete role handoff/)
    assert.equal(roles.active(slot).bindingId, old.bindingId)
    assert.equal((await original.resume(request.id)).status, 'waiting')
    assert.deepEqual(roles.commit(old, 'send', checkpoint), { position: 3, duplicate: true })
    assert.equal(inputs.length, 1)
    assert.deepEqual(mailbox, [{ to: '丙', text: paragraph }])

    const incomplete = plan('alternate')
    await assert.rejects(roles.activate(slot, incomplete.bindingId, {
      start: () => true, verify: s => s.records.filter(r => r.state !== 'deleted'),
    }), /Incomplete role handoff/)
    assert.equal(roles.active(slot).bindingId, old.bindingId)
    assert.deepEqual(original.get(request.id)?.waits, waiting.waits)
    const retry = plan('alternate')
    const next = await roles.activate(slot, retry.bindingId, { start: () => true, verify(snapshot) {
      assert.equal(snapshot.records.find(r => r.id === 'comment')?.state, 'deleted')
      assert.equal(snapshot.records.find(r => r.id === op.id)?.bodyRef, pending.effectId)
      return snapshot.records
    } })
    assert.equal(next.generation, old.generation + 1)
    assert.throws(() => roles.commit(old, 'send', checkpoint), /Stale role writer/)
    await assert.rejects(original.resume(request.id), /Access denied/)
    const reader = slot === 'memory' ? revisionIndex(memory.history(owner, current.id), () => changes.push('memory')) : memory
    const port = slot === 'tools' ? receiptPort(definition, pending, () => changes.push('tools')) : tools
    const loop = open(roles.active(slot), port, reader)
    assert.deepEqual(reader.read(owner, current.id, 1), first)
    assert.deepEqual(reader.read(owner, current.id), current)
    assert.equal(reader.read(owner, obsolete.id), undefined)
    assert.equal(reader.history(owner, current.id).length, 2)
    changes.length = 0
    const replay = { ...op.call, id: op.id }
    assert.equal((await port.execute(sender, replay)).status, 'unknown')
    assert.equal((await port.execute(sender, { ...replay, args: { ...replay.args, to: '乙' } })).status, 'blocked')
    assert.equal((await loop.resume(request.id)).status, 'waiting')
    const proof = { operationId: op.id, effectId: pending.effectId, digest: pending.digest,
      ref, receipt: 'mail-1', outcome: 'committed' as const }
    assert.throws(() => loop.reconcile(request.id, { ...proof, effectId: 'other' }), /Unverified evidence/)
    assert.deepEqual(loop.get(request.id)?.waits, waiting.waits)
    for (let i = 0; i < 2; i++) loop.reconcile(request.id, proof)
    assert.equal(port.inspect(sender, op.id)?.status, 'succeeded')
    if (slot === 'tools') {
      assert.equal(tools.inspect(sender, op.id)?.status, 'unknown')
      assert.deepEqual(changes, ['tools'])
    }
    const done = await loop.resume(request.id)
    assert.equal(done.status, 'candidate')
    assert.equal(done.text, paragraph)
    assert.equal(done.workId, waiting.workId)
    assert.equal(done.operations.length, 1)
    assert.equal(done.operations[0].result?.receipt, proof.receipt)
    assert.equal(done.messages.filter(m => m.role === 'tool').length, 1)
    assert.equal(done.modelRequests.length, 2)
    assert.deepEqual([...new Set(changes)], [slot])
    assert.equal(inputs.length, 2)
    for (const input of inputs) {
      assert.match(input, /M42@2/u)
      assert.match(input, /底表@3/u)
      assert.doesNotMatch(input, /按元列示|旧批注/u)
    }
    assert.match(inputs[1], /mail-1/u)
    assert.equal(loop.guard.inspect(request.id).work.used.tools, 1)
    assert.equal(loop.guard.inspect(request.id).work.used.models, 2)
    roles.commit(next, 'receipt', [{ kind: 'consume', id: op.id, expectedRevision: 1, proofRef: proof.receipt }])
    assert.deepEqual(roles.snapshot(next, 3).records.map(r => [r.id, r.state, r.proofRef]),
      [[op.id, 'consumed', proof.receipt]])
    db.close()
    db = new SqliteStore(path)
    const reopened = new AgentLoop(db, { ...allow, model: () => { throw new Error('Unexpected model call') } })
    assert.deepEqual(await reopened.run(request), done)
    assert.deepEqual(mailbox, [{ to: '丙', text: paragraph }])
  })
}

test('HX13 · 原请求仍在执行时新连接核对回执，迟到答复不能覆盖核对结果', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'harness-model-swap-'))
  const path = join(dir.path, 'ledger.db')
  const original = new SqliteStore(path)
  const next = new SqliteStore(path)
  t.after(() => { original.close(); next.close(); dir.remove() })
  const input: ModelRequest = { ...owner, requestId: 'amount', workId: owner.scopeId, config,
    messages: [{ role: 'user', content: '按万元核算收入 1,280,000 元' }] }
  const sent = Promise.withResolvers<void>()
  const late = Promise.withResolvers<string>()
  const upstream = t.mock.fn(() => { sent.resolve(); return late.promise })
  const first = new ModelManager(original, { ...allow, simulate: upstream })
  const inFlight = first.complete(input)
  await sent.promise
  const unexpected = t.mock.fn(() => '重复调用')
  const second = new ModelManager(next, { ...allow, simulate: unexpected,
    lookup: async (_, call) => ({ transmissionId: call.transmissionId, providerId: 'bill-1',
      usage: { total: 9 }, answer: paragraph }) })
  try {
    const [attempt] = second.attempts(input.requestId)
    assert.equal(attempt.status, 'sent')
    assert.equal((await second.complete(input)).kind, 'unknown')
    assert.equal((await second.reconcile(input, 'unrelated')).kind, 'invalid')
    const unsupported = await second.complete({ ...input, requestId: 'unavailable',
      config: { ...config, supportedEfforts: ['low'] } })
    assert.equal(unsupported.kind, 'unavailable')
    assert.deepEqual(unsupported.choices, ['low'])
    assert.deepEqual(second.attempts('unavailable'), [])
    for (let i = 0; i < 2; i++) {
      const result = await second.reconcile(input, attempt.transmissionId)
      assert.equal(result.kind, 'answer')
      assert.equal(result.text, paragraph)
    }
  } finally { late.resolve('旧连接迟到答复') }
  const result = await inFlight
  assert.equal(result.kind, 'answer')
  assert.equal(result.text, paragraph)
  assert.deepEqual(await second.complete(input), result)
  assert.equal(upstream.mock.callCount(), 1)
  assert.equal(unexpected.mock.callCount(), 0)
  assert.deepEqual(first.attempts(input.requestId).map(a => [a.status, a.effort, a.providerId, a.usage?.total]),
    [['ok', 'high', 'bill-1', 9]])
})

test('HX09 · 候选无法读待确认版本时留旧写者，隔离库续接确认后保留历史与删除', async t => {
  const source = new SqliteStore()
  const destination = new SqliteStore()
  t.after(() => { source.close(); destination.close() })
  const old = new MemoryManager(source, allow)
  old.ensureScope(owner)
  const note = old.propose(owner, { text: '旧批注发给乙' })
  const obsolete = old.confirm(owner, note.id, note.version)
  const deletion = old.requestDelete(owner, obsolete.id, 1)
  old.confirm(owner, deletion.id, deletion.version)
  const initial = old.propose(owner, { text: '金额按元列示' }, { originId: 'M42' })
  const first = old.confirm(owner, initial.id, initial.version)
  const edit = old.edit(owner, first.id, first.version, { text: '金额按万元列示', extensions: { unit: 'wan' } })
  const staged = old.snapshot(owner)
  const incompatible = { ...allow, understands: (item: { extensions?: Record<string, unknown> }) =>
    item.extensions?.unit !== 'wan' }
  assert.throws(() => old.replace(owner, incompatible), { code: 'incompatible' })
  const trial = new MemoryManager(destination, incompatible)
  assert.throws(() => trial.restore(owner, staged.frame, staged.manifest), { code: 'incompatible' })
  assert.deepEqual(trial.changes(owner), [])
  const next = new MemoryManager(destination, { ...allow, embed: text => text.includes('金额') ? [1, 0] : [0, 1] })
  assert.equal(next.restore(owner, staged.frame, staged.manifest), 'applied')
  assert.deepEqual(next.pending(owner), [edit])
  const confirmed = old.confirm(owner, edit.id, edit.version)
  const delta = old.snapshot(owner, staged.frame.through)
  old.replace(owner, allow)
  assert.throws(() => old.confirm(owner, edit.id, edit.version), { code: 'stale' })
  assert.equal(next.restore(owner, delta.frame, delta.manifest), 'applied')
  assert.equal(next.restore(owner, delta.frame, delta.manifest), 'duplicate')
  assert.deepEqual(next.confirm(owner, edit.id, edit.version), confirmed)
  assert.deepEqual(next.pending(owner), [])
  assert.deepEqual(next.history(owner, first.id).sort((a, b) => a.version - b.version), [first, confirmed])
  assert.deepEqual(next.snapshot(owner).manifest.withdrawn, [obsolete.id])
  assert.deepEqual(next.history(owner, obsolete.id), [])
  assert.deepEqual(await next.search(owner, '金额'), [confirmed])
})

test('HX08 · 同库接管能复核旧稿，空库仅有公开输入引用不能补出原写入依据', async t => {
  const source = new SqliteStore()
  const empty = new SqliteStore()
  t.after(() => { source.close(); empty.close() })
  const scope = { workId: owner.scopeId, runId: 'draft', actorId: owner.actorId, taskId: request.taskId,
    audience: [owner.actorId], model: config.model, protocol: 'chat', window: 4096, reserve: 512 }
  const unit: ContextBlock = { kind: 'memory', id: 'M42', version: '1', required: true, text: '金额按元列示' }
  const builder = new ContextBuilder(source, allow)
  const frame = await builder.build(scope, [sheet, unit, { kind: 'user', id: 'q', version: '1', text: '写收入段落' }])
  assert.equal(frame.status, 'ready')
  const draft = { operationId: 'draft', manifestId: frame.manifestId, artifact: 'report', baseline: 'empty',
    candidate: 'v1', beforeDigest: 'empty', afterDigest: 'old', locations: ['第三章'] }
  assert.equal(builder.recordWrite(scope, draft), true)
  const refs = builder.inputs(scope, frame.manifestId)
  assert.ok(refs.some(r => r.id === 'M42' && r.version === '1'))
  const independent = new ContextBuilder(empty, allow)
  assert.equal(independent.verify(scope, frame.manifestId).ok, false)
  assert.throws(() => independent.recordWrite(scope, draft), /Unavailable input manifest/)
  assert.deepEqual(independent.review(scope, ['draft']), { ok: false, affected: [], missing: ['draft'] })
  const replacement = new ContextBuilder(source, { ...allow, strategy: 'alternate' })
  assert.deepEqual(replacement.inputs(scope, frame.manifestId), refs)
  assert.equal(replacement.review(scope, ['draft']).ok, true)
  replacement.setVersion(scope, unit, '2')
  const check = replacement.review(scope, ['draft'])
  assert.equal(check.ok, false)
  assert.deepEqual(check.affected.map(a => [a.changed, a.locations]), [[['M42'], ['第三章']]])
  assert.equal(builder.verify(scope, frame.manifestId, 'deliver').ok, false)
  assert.deepEqual(replacement.inputs(scope, frame.manifestId), [])
})

test('HX13 / HX15 · 空库只重登相同模型和工具无法核对原操作，试发在最后放行点拦住', async t => {
  const original = new SqliteStore()
  const empty = new SqliteStore()
  t.after(() => { original.close(); empty.close() })
  const send = t.mock.fn(() => ({ outcome: 'unknown' as const }))
  const run = t.mock.fn(() => paragraph)
  function open(db: SqliteStore) {
    const models = new ModelManager(db, { ...allow, simulate: run })
    const tools = new ToolManager(db, { ...allow, preapproved: () => true })
    const ref = tools.register({ name: 'send', service: 'fixture', bindingRef: 'outbox', version: '1',
      description: '模拟投递', effect: 'external', recoverable: true, execute: send,
      inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] } })
    return { models, tools, ref }
  }
  const before = open(original)
  const after = open(empty)
  assert.equal(before.ref, after.ref)
  const sender = { ...request, main: true, runId: 'initial' }
  const call = { id: 'mail', ref: before.ref, args: { to: '丙' } }
  const pending = await before.tools.execute(sender, call)
  assert.equal(pending.status, 'unknown')
  assert.ok(pending.effectId && pending.digest)
  const proof = { operationId: pending.id, ref: pending.ref, effectId: pending.effectId,
    digest: pending.digest, outcome: 'committed' as const, receipt: 'mail-1' }
  assert.equal(after.tools.inspect(sender, call.id), undefined)
  assert.throws(() => after.tools.reconcile(sender, call.id, proof), { code: 'UNAVAILABLE' })
  const effects: string[] = []
  const replay = await after.tools.execute({ ...sender, beforeAttempt(a) { effects.push(a.effectId); return false } }, call)
  assert.equal(replay.reason, 'ATTEMPT_WITHHELD')
  assert.equal(effects.length, 1)
  assert.notEqual(effects[0], pending.effectId)
  assert.equal(before.tools.reconcile(sender, call.id, proof).status, 'succeeded')
  assert.equal(send.mock.callCount(), 1)

  const input: ModelRequest = { ...owner, config, workId: owner.scopeId, requestId: 'amount',
    messages: [{ role: 'user', content: '核算收入' }] }
  assert.equal((await before.models.complete(input)).kind, 'answer')
  const [attempt] = before.models.attempts(input.requestId)
  assert.deepEqual(after.models.attempts(input.requestId), [])
  assert.equal((await after.models.reconcile(input, attempt.transmissionId)).kind, 'invalid')
  const block = t.mock.fn(() => false)
  assert.equal((await after.models.complete({ ...input, beforeAttempt: block })).kind, 'unavailable')
  assert.equal(block.mock.callCount(), 1)
  assert.equal(run.mock.callCount(), 1)
})
