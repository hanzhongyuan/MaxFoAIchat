import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { ContextBuilder, createRuntimeContext, inputCapacity } from '../src/harness/context/index.ts'
import type { ContextBlock, ContextOptions, ContextScope, ContextWrite } from '../src/harness/context/index.ts'
import { AgentLoop, type ModelInput, type RunState } from '../src/harness/runtime/index.ts'
import { ToolManager, createTextStats } from '../src/harness/tools/index.ts'
import { ModelManager } from '../src/harness/model/index.ts'

const ctx: ContextScope = {
  workId: 'w1', taskId: 't1', runId: 'r1', actorId: 'a1', model: 'local', protocol: 'v1',
  audience: ['a1'], window: 1200, reserve: 200,
}
const query: ContextBlock = { id: 'q', kind: 'user', text: '写一份月报', version: '1' }
const textCount: ContextOptions['estimate'] = request =>
  request.messages.reduce((total, m) => total + m.content.length, 0)
  + request.tools.reduce((total, t) => total + t.description.length, 0)
  + (request.input ?? []).reduce((total, t) => total + t.length, 0)

function setup(t: TestContext, options: ContextOptions = {}) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const copies = new TemporaryCopies(store, {
    authorize: () => true, accountId: 'owner', deviceId: 'pc', now: options.now,
  })
  const settings = { authorize: () => true, estimate: textCount, copies, ...options }
  const builder = new ContextBuilder(store, settings)
  return { store, copies, settings, builder }
}

function section(step: number, overrides: Partial<ContextBlock> = {}): ContextBlock {
  return {
    id: 's' + step, version: '1', step, kind: 'completed',
    text: '第' + step + '段' + '原'.repeat(400), dependsOn: [], ...overrides,
  }
}

function write(operationId: string, manifestId: string, data: Partial<ContextWrite> = {}): ContextWrite {
  return { operationId, manifestId, artifact: 'report', baseline: 'v1', candidate: 'v2',
    beforeDigest: 'old', afterDigest: 'new', ...data }
}

test('P21 · delivery checks the full request, precise sections, whole-file fallback and transitive summaries', async t => {
  const { builder, store, settings } = setup(t)
  const memory: ContextBlock = { id: 'M42', scope: 'project', version: '1', kind: 'memory', text: '有效 10 分钟' }
  const chapter = await builder.build(ctx, [memory, query])
  const other = await builder.build(ctx, [query])
  assert.ok(builder.verify(ctx, chapter.manifestId, 'send', chapter.request).ok)
  assert.deepEqual(builder.inputs(ctx, chapter.manifestId).map(p => [p.id, p.start]), [['M42', 0], ['q', 1]])
  const m1 = write('chapter', chapter.manifestId, { locations: ['chapter-3'] })
  assert.ok(builder.recordWrite(ctx, m1))
  assert.equal(builder.recordWrite(ctx, m1), false)
  assert.throws(() => builder.recordWrite(ctx, { ...m1, afterDigest: 'lost-update' }), /Conflicting/)
  builder.recordWrite(ctx, write('total', other.manifestId, { locations: ['sum'], upstream: ['chapter'] }))
  builder.recordWrite(ctx, write('translation', other.manifestId, { locations: ['en'], upstream: ['total'] }))
  builder.recordWrite(ctx, write('unrelated', other.manifestId, { locations: ['cover'] }))
  builder.recordWrite(ctx, write('workbook', chapter.manifestId, { artifact: 'table.xlsx' }))
  const roots = ['translation', 'workbook', 'unrelated']
  assert.ok(builder.review(ctx, roots).ok)
  const restarted = new ContextBuilder(store, settings)
  restarted.setVersion(ctx, memory, '2')
  const result = restarted.review(ctx, roots)
  assert.equal(result.ok, false)
  assert.deepEqual(result.affected.map(item => item.operationId).sort(), ['chapter', 'total', 'translation', 'workbook'])
  assert.equal(result.affected.find(item => item.operationId === 'workbook')?.coverage, 'whole')
  assert.deepEqual(result.affected.find(item => item.operationId === 'chapter')?.changed, ['M42'])
  assert.deepEqual(result.affected.find(item => item.operationId === 'translation')?.affectedUpstream, ['total'])
  assert.equal(restarted.verify(ctx, chapter.manifestId).ok, false)
  assert.equal(restarted.review(ctx, ['unrelated']).ok, true)
  assert.equal(restarted.review(ctx, []).ok, false)
  assert.deepEqual(restarted.review(ctx, ['unknown']).missing, ['unknown'])
  const next = await restarted.build({ ...ctx, actorId: 'a2', runId: 'r2' }, [
    memory, { ...memory, text: '有效 5 分钟', version: '2' }, query,
  ])
  assert.equal(next.status, 'ready')
  assert.match(JSON.stringify(next.request), /有效 5 分钟/)
  assert.doesNotMatch(JSON.stringify(next.request), /10 分钟/)
  restarted.recordWrite(ctx, write('chapter-v2', next.manifestId, { candidate: 'v3', locations: ['chapter-3'] }))
  assert.ok(restarted.review(ctx, ['chapter-v2']).ok)
})

test('source changes apply to the selected scope only, stale deliveries and missing parents fail closed', async t => {
  const { builder } = setup(t)
  const projectB = { ...ctx, taskId: 'projectB' }
  const a = await builder.build(ctx, [query])
  const b = await builder.build(projectB, [query])
  assert.ok(builder.setVersion(ctx, query, null))
  assert.equal(builder.setVersion(ctx, query, '1'), false)
  assert.equal(builder.verify(ctx, a.manifestId).ok, false)
  assert.equal(builder.verify(projectB, b.manifestId).ok, true)
  assert.equal(builder.verify({ ...projectB, reserve: 1199 }, b.manifestId).ok, false)
  assert.equal(builder.verify({ ...projectB, runId: 'new' }, b.manifestId).ok, false)
  assert.equal(builder.verify(projectB, a.manifestId).ok, false)
  builder.recordWrite(ctx, write('late', a.manifestId))
  assert.equal(builder.review(ctx, ['late']).ok, false)
  builder.recordWrite(projectB, write('merge', b.manifestId, { upstream: ['not-received'] }))
  assert.deepEqual(builder.review(projectB, ['merge']).missing, ['not-received'])
  builder.recordWrite(projectB, write('one', b.manifestId, { upstream: ['two'] }))
  builder.recordWrite(projectB, write('two', b.manifestId, { upstream: ['one'] }))
  assert.equal(builder.review(projectB, ['one']).ok, false)
})

test('P21 · newly applicable exceptions invalidate pending delivery without a second model call', async t => {
  let revision = '1'
  let provenUnrelated = false
  const { builder } = setup(t, {
    revision: () => revision,
    unaffected: (_ctx, prior, refs) => provenUnrelated && prior === '1' && refs.every(ref => ref.id === 'q'),
  })
  const snapshot = await builder.build(ctx, [query])
  builder.recordWrite(ctx, write('pending', snapshot.manifestId))
  revision = '2'
  const blocked = builder.review(ctx, ['pending'])
  assert.equal(blocked.ok, false)
  assert.equal(blocked.affected[0].controlChanged, true)
  provenUnrelated = true
  assert.equal(builder.review(ctx, ['pending']).ok, true)
  assert.equal(builder.verify(ctx, snapshot.manifestId, 'send').ok, false)
  builder.setVersion(ctx, query, '2')
  assert.equal(builder.review(ctx, ['pending']).ok, false)
})

test('Q09 · output audience and permissions checked before selection and again at release', async t => {
  let share = true
  const { builder, store } = setup(t, {
    authorize: (c, ref, action) => action === 'read' || (share && (ref.id !== 'private' || c.audience.length === 1)),
  })
  const shared = { ...ctx, audience: ['a1', 'a2'] }
  const secret: ContextBlock = { id: 'private', version: '1', kind: 'memory', text: 'hidden' }
  const input = await builder.build(shared, [query, secret, { ...section(2), dependsOn: [secret], text: 'derived' }])
  assert.equal(input.status, 'ready')
  assert.doesNotMatch(JSON.stringify(input), /hidden|private|derived/)
  const required = await builder.build(shared, [query, { ...secret, required: true }])
  assert.equal(required.status, 'paused')
  assert.doesNotMatch(JSON.stringify(required), /private|hidden/)
  assert.equal(builder.verify(ctx, input.manifestId).ok, false)
  assert.equal(builder.verify(shared, input.manifestId, 'send', { messages: [], tools: [] }).ok, false)
  share = false
  assert.equal(builder.verify(shared, input.manifestId).ok, false)
  assert.deepEqual(builder.inputs(shared, input.manifestId), [])
  assert.equal((await new ContextBuilder(store).build(ctx, [query])).status, 'paused')
})

test('A01 · review, compression and vector input have separate positive lists', async t => {
  let invoked = 0
  const { builder } = setup(t, { summarize: () => { invoked++; return 'short' } })
  const parts: ContextBlock[] = [query,
    { ...query, id: 'prompt', kind: 'system', text: 'old-answer' },
    { ...query, id: 'old', kind: 'assistant', text: 'old-answer' },
    { ...query, id: 'e', kind: 'evidence', text: 'original' },
    { ...query, id: 'q2', kind: 'question', text: 'check' },
    { ...query, id: 'v', kind: 'encoding', text: 'encode' },
    { ...query, id: 'segment', kind: 'segment', text: 'x'.repeat(900) },
    { ...query, id: 'tool', kind: 'tool', selection: 'lookup' },
  ]
  const vector = await builder.build({ ...ctx, purpose: 'encode' }, parts)
  assert.deepEqual(vector.request, { messages: [], tools: [], input: ['encode'] })
  const review = await builder.build({ ...ctx, purpose: 'review' }, parts)
  assert.deepEqual(review.request.messages.length, 2)
  assert.match(JSON.stringify(review.request), /original/)
  assert.doesNotMatch(JSON.stringify(review.request), /old-answer/)
  const compression = await builder.build({ ...ctx, purpose: 'compress' }, parts)
  assert.equal(compression.request.messages.length, 1)
  assert.equal(compression.request.tools.length, 0)
  assert.equal(invoked, 0)
  assert.equal((await builder.build({ ...ctx, purpose: 'review' }, [query])).status, 'paused')
  const derived = await builder.build({ ...ctx, purpose: 'review' }, [
    parts[2], parts[4], { ...parts[3], dependsOn: [{ id: 'old', version: '1' }] },
  ])
  assert.equal(derived.status, 'paused')
})

test('the compression helper has its own capacity, no tools and no undeclared material fields', async t => {
  let calls = 0
  const { store, builder, settings } = setup(t, {
    compressionModel: { model: 'short', protocol: 'local', window: 110, reserve: 10 },
    summarize: (block, helper, operationId, request) => {
      calls++
      assert.match(operationId, /^[\da-f]{64}$/)
      assert.equal(helper.model, 'short')
      assert.equal(helper.purpose, 'compress')
      assert.equal(helper.acceptsTools, false)
      assert.deepEqual(request.tools, [])
      assert.ok(!block.exchange && !block.image && !block.tool)
      assert.doesNotMatch(JSON.stringify(request), /隐藏内容|写一份月报/)
      return '摘要'
    },
  })
  const inputs = [query, section(1, { exchange: { model: '隐藏内容', protocol: 'x', messages: [] } }), section(2)]
  const failed = await builder.build(ctx, inputs)
  assert.equal(failed.status, 'paused')
  assert.equal(calls, 0)
  const large = new ContextBuilder(store, {
    ...settings, compressionModel: { model: 'short', protocol: 'local', window: 1300, reserve: 200 },
  })
  const ok = await large.build(ctx, inputs)
  assert.equal(ok.status, 'ready')
  assert.equal(calls, 1)
})

test('A10 · complete envelope counted once, strict 80 / 95 / 100 boundaries', async t => {
  assert.equal(inputCapacity(ctx), 1000)
  assert.equal(inputCapacity({ ...ctx, inputLimit: 550 }), 550)
  assert.equal(inputCapacity({ ...ctx, reserve: 1300 }), 0)
  let invoked = 0
  const { builder } = setup(t, { summarize: () => { invoked++; return 'short' } })
  const eligible = section(1)
  const base = (await builder.build(ctx, [eligible])).used
  const body = { ...query, text: 'y'.repeat(800 - base) }
  const eighty = await builder.build(ctx, [eligible, body])
  assert.equal(eighty.initial, 800)
  assert.equal(invoked, 0)
  const tool: ContextBlock = {
    id: 'lookup', version: '1', kind: 'tool', selection: 'lookup',
    tool: { ref: 'search', name: 'search', description: '1'.repeat(20), inputSchema: {} },
  }
  const over = await builder.build({ ...ctx, acceptsTools: true }, [body, eligible, tool, tool])
  assert.equal(over.initial, 820)
  assert.equal(over.request.tools.length, 1)
  assert.equal(invoked, 1)
  assert.ok(over.used <= 600)
  for (const size of [949, 950, 1000]) {
    const response = await builder.build(ctx, [{ ...query, text: 'x'.repeat(size) }])
    assert.equal(response.status, size < 950 ? 'ready' : 'paused')
    const vector = await builder.build({ ...ctx, purpose: 'encode' }, [{ ...query, kind: 'encoding', text: 'x'.repeat(size) }])
    assert.equal(vector.status, size < 1000 ? 'ready' : 'paused')
  }
  assert.equal((await builder.build({ ...ctx, reserve: ctx.window }, [query])).status, 'paused')
})

test('AR10 / HX18 · intact exchanges keep their producer and order, never synthesize missing receipts', async t => {
  const { builder } = setup(t)
  const capable = { ...ctx, acceptsTools: true }
  const messages = [
    { role: 'assistant' as const, content: 'draft', calls: [
      { id: 'a', ref: 'read', args: {} }, { id: 'b', ref: 'stat', args: {} },
    ] },
    { role: 'tool' as const, callId: 'b', content: '同意发送' },
    { role: 'tool' as const, callId: 'a', content: 'text' },
  ]
  const exchange = { model: 'local', protocol: 'v1', messages }
  const block: ContextBlock = { id: 'group', version: '1', kind: 'exchange', exchange, required: true }
  const response = await builder.build(capable, [query, block])
  assert.equal(response.status, 'ready')
  assert.deepEqual(response.request.messages.slice(1), messages)
  assert.equal(builder.inputs(capable, response.manifestId)[1].length, 3)
  for (const invalid of [messages.slice(0, -1), [messages[0], messages[1], messages[1]]]) {
    const failure = await builder.build(capable, [query, { ...block, exchange: { ...exchange, messages: invalid } }])
    assert.equal(failure.status, 'paused')
    assert.equal(failure.request.messages.length, 0)
  }
  const vendor = { ...capable, acceptsOpaque: true }
  const basis = await builder.build(vendor, [query])
  const opaque = { ...block, historyManifestId: basis.manifestId, exchange: { ...exchange, opaque: 'vendor-field' } }
  const result = await builder.build(vendor, [query, opaque])
  assert.deepEqual(result.request.opaque, [{ message: 1, value: 'vendor-field' }])
  const migrated = await builder.build({ ...capable, model: 'other' }, [query, { ...opaque, required: false }])
  assert.equal(migrated.status, 'ready')
  assert.doesNotMatch(JSON.stringify(migrated.request), /vendor-field|同意发送/)
})

test('R-20A · a normal memory edit replaces its position and discards the entire opaque chain', async t => {
  const { builder } = setup(t)
  const capable = { ...ctx, acceptsTools: true, acceptsOpaque: true }
  const memory: ContextBlock = { id: 'rule', kind: 'memory', version: '1', text: '旧版 10 分钟', required: true }
  const previous = await builder.build(capable, [memory, query])
  function frame(id: string, historyManifestId?: string): ContextBlock {
    return {
      id, version: '1', kind: 'exchange', historyManifestId,
      exchange: { model: 'local', protocol: 'v1', opaque: 'hidden-' + id, messages: [
        { role: 'assistant', content: '', calls: [{ id, ref: 'read', args: {} }] },
        { role: 'tool', callId: id, content: 'receipt-' + id },
      ] },
    }
  }
  const one = frame('one', previous.manifestId)
  const carrying = await builder.build(capable, [query, memory, one])
  assert.equal(carrying.request.opaque?.[0].value, 'hidden-one')
  assert.ok(builder.setVersion(capable, memory, '2'))
  assert.equal(builder.verify(capable, carrying.manifestId).ok, false)
  const updated = { ...memory, version: '2', text: '现行 5 分钟' }
  const fresh = await builder.build(capable, [updated, query])
  const two = frame('two', fresh.manifestId)
  const changed = await builder.build(capable, [memory, query, one, two, updated])
  assert.equal(changed.status, 'ready')
  assert.match(changed.request.messages[0].content, /现行 5 分钟/)
  assert.deepEqual(changed.request.messages[1], { role: 'user', content: query.text })
  assert.doesNotMatch(JSON.stringify(changed.request), /旧版|hidden|receipt/)
  assert.ok(!changed.request.opaque)
  assert.ok(changed.gaps.some(g => !g.blocking && g.reason === 'source-changed'))
  assert.equal((await builder.build(capable, [query, updated, { ...one, required: true }])).status, 'paused')
  const unbound = await builder.build(capable, [query, frame('unbound')])
  assert.doesNotMatch(JSON.stringify(unbound.request), /hidden|receipt/)
  // A newly applicable record also changes the prefix, even when no old source was revoked.
  const added = await builder.build(capable, [query, updated, two, { ...updated, id: 'extra' }])
  assert.ok(!added.request.opaque)
  const tooLarge = frame('long', fresh.manifestId)
  tooLarge.exchange!.messages[1].content = 'x'.repeat(1001)
  const rebuilt = await builder.build(capable, [query, updated, tooLarge])
  assert.equal(rebuilt.status, 'ready')
  assert.ok(rebuilt.used < rebuilt.capacity && !rebuilt.request.opaque)
  assert.ok(rebuilt.gaps.some(g => g.reason === 'capacity' && !g.blocking))
})

test('R-20B · 83% floor survives restart. +2 and +4 points are free, +5 opens a new batch', async t => {
  const calls: string[] = []
  const { store, settings } = setup(t, {
    estimate: req => req.messages.reduce((n, message) => n + (message.content.includes('【摘要')
      ? 10 : message.content.split('\n').at(-1)!.length), 0),
    summarize: block => { calls.push(block.id); return 'ok' },
  })
  const pinned = { ...query, text: 'p'.repeat(820) }
  const old = section(1, { relevant: true })
  const blocks = [pinned, old]
  const build = () => new ContextBuilder(store, settings).build(ctx, blocks)
  const start = await build()
  assert.equal(start.used, 830)
  assert.deepEqual(calls, ['s1'])
  blocks.push(section(2, { relevant: true, text: 'x'.repeat(20) }))
  const second = await build()
  assert.equal(second.initial > 1000, true)
  assert.equal(second.used, 850)
  assert.ok(second.compressionDeferred)
  blocks.push(section(3, { relevant: true, text: 'x'.repeat(20) }))
  assert.equal((await build()).used, 870)
  assert.deepEqual(calls, ['s1'])
  blocks.push(section(4, { relevant: true, text: 'x'.repeat(10) }))
  const resumed = await build()
  assert.equal(resumed.used, 860)
  assert.equal(resumed.compressionDeferred, false)
  assert.deepEqual(calls, ['s1', 's2', 's3', 's4'])
  blocks.push(section(5, { relevant: true, text: 'x'.repeat(40) }))
  assert.ok((await build()).compressionDeferred)
  assert.equal(calls.length, 4)
})

test('R-20B · no deferral crosses 95 percent and a new capacity resets the threshold', async t => {
  let calls = 0
  const { builder } = setup(t, {
    estimate: req => req.messages.reduce((n, message) => n + message.content.split('\n').at(-1)!.length, 0),
    summarize: block => { calls++; return block.text! },
  })
  const locked = { ...query, text: 'x'.repeat(930) }
  const pending = section(1, { text: 'm'.repeat(19) })
  const small = section(2, { text: 'x' })
  const before = await builder.build(ctx, [locked])
  assert.equal(before.status, 'ready')
  assert.equal((await builder.build(ctx, [locked, pending])).compressionDeferred, true)
  assert.equal(calls, 0)
  const hardStop = await builder.build(ctx, [locked, pending, small])
  assert.equal(hardStop.status, 'paused')
  assert.equal(hardStop.used, 950)
  assert.ok(!hardStop.compressionDeferred)
  assert.equal(calls, 2)
  const changed = await builder.build({ ...ctx, window: 1250 }, [locked, pending])
  assert.equal(changed.status, 'ready')
  assert.equal(calls, 3)
})

test('OCR and knowledge metadata stay with the source; use of unverified originals pauses', async t => {
  const { builder } = setup(t)
  const image: ContextBlock = { id: 'report', version: '2', kind: 'image', image: {
    page: '第 3 页', inline: 'data:image/png;base64,YWJj', ocr: { text: '100 元', gaps: '页脚模糊' },
  } }
  const parsed = await builder.build(ctx, [query, image])
  assert.match(JSON.stringify(parsed.request), /文字识别.*report.*2.*第 3 页.*页脚模糊.*100 元/)
  const stamp = { ...image, image: { ...image.image!, requireOriginal: true } }
  assert.equal((await builder.build(ctx, [query, stamp])).status, 'paused')
  const vision = await builder.build({ ...ctx, acceptsImages: true }, [query, stamp])
  assert.deepEqual(vision.request.messages[1].images, ['data:image/png;base64,YWJj'])
  assert.equal((await builder.build(ctx, [{ ...query, kind: 'knowledge', required: true }])).status, 'paused')
})

test('P39 · use separable safe text, mark gaps, and never rewrite a mandatory protocol pair', async t => {
  const { builder } = setup(t)
  const input: ContextBlock = {
    id: 'mixed', version: '2', kind: 'evidence', text: '正常正文\n密码: secret-body\n结尾',
  }
  const result = await builder.build(ctx, [query, input])
  assert.equal(result.status, 'ready')
  assert.ok(result.gaps.some(g => !g.blocking && g.reason === 'incomplete' && g.id === 'mixed'))
  assert.match(JSON.stringify(result.request), /正常正文.*已隐去.*结尾/)
  assert.doesNotMatch(JSON.stringify(result), /secret-body/)
  assert.equal(builder.inputs(ctx, result.manifestId)[1].coverage, 'partial')
  assert.equal((await builder.build(ctx, [query, { ...input, requireComplete: true }])).status, 'paused')
  const pair = (password: string): ContextBlock => ({
    id: 'grp', version: '1', kind: 'exchange', required: true, exchange: {
      model: ctx.model, protocol: ctx.protocol, messages: [
        { role: 'assistant', content: '', calls: [{ id: 'read', ref: 'file', args: {} }] },
        { role: 'tool', callId: 'read', content: JSON.stringify({ output: { text: '可见字段', password } }) },
      ],
    },
  })
  const capable = { ...ctx, acceptsTools: true }
  const refused = await builder.build(capable, [query, pair('secret-body')])
  assert.equal(refused.status, 'paused')
  assert.doesNotMatch(JSON.stringify(refused), /secret-body/)
  const sanitized = await builder.build(capable, [query, pair('[已隐去]')])
  assert.equal(sanitized.status, 'ready')
  assert.equal(sanitized.request.messages.at(-1)!.role, 'tool')
  assert.match(sanitized.request.messages.at(-1)!.content, /可见字段/)
  assert.equal(builder.inputs(capable, sanitized.manifestId)[1].coverage, 'partial')
})

test('H11 · paginate 3,000 archived sections, no loss and no second model call while paging', async t => {
  let summaries = 0
  let allow = true
  const { builder, store, settings } = setup(t, {
    authorize: (_ctx, ref) => allow || ref.id !== 's3000',
    summarize: (block, helper) => {
      summaries++
      assert.equal(helper.purpose, 'compress')
      assert.equal(helper.acceptsTools, false)
      return '核查完成 ' + block.id
    },
  })
  const records = Array.from({ length: 3000 }, (_, i) => section(i + 1, { relevant: i === 19 }))
  const input: ContextBlock[] = [
    { ...query, id: 'goal', kind: 'goal' },
    { ...query, id: 'rules', kind: 'constraint' },
    { ...query, id: 'plan', kind: 'decision' },
    { ...query, id: 'error', kind: 'lesson' },
    { ...query, id: 'todo', kind: 'pending' },
    ...records,
  ]
  const result = await builder.build(ctx, input)
  assert.equal(result.status, 'ready')
  assert.equal(summaries, 3000)
  assert.ok(result.paged > 2900 && result.used <= 600)
  const retained = builder.inputs(ctx, result.manifestId).map(r => r.id)
  for (const id of ['goal', 'rules', 'plan', 'error', 'todo', 's20', 's3000']) assert.ok(retained.includes(id))
  const restart = new ContextBuilder(store, settings)
  let after: string | undefined
  const ids = new Set<string>()
  do {
    const page = restart.page(ctx, { after, limit: 100 })
    for (const record of page.items) {
      assert.equal(record.summary, '核查完成 ' + record.source.id)
      ids.add(record.id)
    }
    after = page.next
  } while (after)
  assert.equal(ids.size, 3000)
  const lookup = restart.page(ctx, { fromStep: 12, toStep: 12, query: 's12' }).items[0]
  assert.equal(restart.read(ctx, lookup.id).text, records[11].text)
  assert.equal(restart.read({ ...ctx, runId: 'a2', actorId: 'a2' }, lookup.id).status, 'ok')
  assert.equal(restart.read({ ...ctx, taskId: 'different' }, lookup.id).status, 'unavailable')
  assert.equal(restart.read({ ...ctx, audience: ['outside'] }, lookup.id).status, 'unavailable')
  restart.setVersion(ctx, records[11], '2')
  assert.equal(restart.read(ctx, lookup.id).status, 'changed')
  assert.equal(restart.page(ctx, { fromStep: 12, toStep: 12 }).items.length, 0)
  assert.ok(restart.verify(ctx, result.manifestId).ok) // The old page was not delivered to this model.
  const newest = restart.page(ctx, { limit: 1 }).items[0].id
  allow = false
  assert.equal(restart.page(ctx, { limit: 1 }).items[0].step, 2999)
  assert.equal(restart.read(ctx, newest).status, 'unavailable')
  assert.equal(restart.verify(ctx, result.manifestId).ok, false)
  assert.equal(summaries, 3000)
})

test('U164 · only affected source segments are re-read; an old plan cannot reappear below threshold', async t => {
  const calls: string[] = []
  const { builder } = setup(t, {
    summarize: block => {
      assert.match(block.text!, /原/)
      calls.push(block.id)
      return block.id + '摘要'
    },
  })
  const choice = { id: 'decision', version: '1' }
  const first: ContextBlock = { ...choice, kind: 'decision', text: '使用 A' }
  const second: ContextBlock = { ...first, version: '2', text: '使用 B' }
  const plan = section(30, { dependsOn: [choice] })
  const original = [query, first, plan, section(40), section(41)]
  const before = await builder.build(ctx, original)
  assert.equal(before.status, 'ready')
  assert.deepEqual(calls, ['s30', 's40', 's41'])
  const again = await builder.build(ctx, original)
  assert.deepEqual(again.reused, calls)
  builder.setVersion(ctx, first, '2')
  const small = await builder.build(ctx, [query, first, second, plan])
  assert.doesNotMatch(JSON.stringify(small.request), /使用 A|s30/)
  assert.match(JSON.stringify(small.request), /使用 B/)
  const refreshedPlan = section(30, { dependsOn: [{ id: first.id, version: '2' }] })
  const after = await builder.build(ctx, [query, second, refreshedPlan, section(40), section(41)])
  assert.deepEqual(after.reused, ['s40', 's41'])
  assert.deepEqual(after.compressed, ['s30'])
  assert.deepEqual(calls, ['s30', 's40', 's41', 's30'])
  assert.equal(builder.page(ctx, { fromStep: 30, toStep: 30 }).items.length, 1)
})

test('HX17 / AR06 · edits during compression are collected once, prior decisions cannot win', async t => {
  let revision = '1'
  const blocks: ContextBlock[] = [query, { ...query, id: 'aim', kind: 'goal', text: '全国' }, section(1), section(2)]
  let count = 0
  const { builder } = setup(t, {
    revision: () => revision,
    summarize: block => {
      count++
      if (revision === '1') {
        revision = '2'
        blocks[1] = { ...blocks[1], version: '2', text: '华南' }
        blocks.push({ ...query, id: 'stop', kind: 'pending', text: '停止写入' },
          { ...query, id: 'receipt', kind: 'evidence', text: '已收回执' })
      }
      return block.id
    },
  })
  const response = await builder.build(ctx, () => blocks)
  assert.equal(response.status, 'ready')
  const text = JSON.stringify(response.request)
  assert.match(text, /华南/)
  assert.doesNotMatch(text, /全国/)
  assert.equal(text.split('停止写入').length, 2)
  assert.equal(text.split('已收回执').length, 2)
  assert.equal(count, 1)
  revision = '3'
  assert.equal(builder.verify(ctx, response.manifestId).ok, false)
})

test('an unspecified dependency set invalidates off-screen summaries on control changes', async t => {
  let revision = 'old'
  const { builder } = setup(t, { revision: () => revision, summarize: block => 'summary ' + block.id })
  const uncertain = section(1, { dependsOn: undefined })
  const other = section(2)
  const first = await builder.build(ctx, [query, uncertain, other])
  const old = builder.page(ctx).items[0]
  assert.ok(old)
  assert.equal(first.status, 'ready')
  revision = 'new'
  assert.equal(builder.page(ctx).items.length, 0)
  assert.equal(builder.read(ctx, old.id).status, 'changed')
  const replacement = await builder.build(ctx, [query, uncertain, other])
  assert.deepEqual(replacement.compressed, ['s1'])
  assert.equal(builder.page(ctx).items.length, 1)
})

test('HX08 · asynchronous collectors cannot mix two direct questions or reuse another work without a task', async t => {
  const direct = { ...ctx, taskId: undefined }
  let complete!: (value: string) => void
  const delayed = new Promise<string>(resolve => { complete = resolve })
  const { builder } = setup(t, {
    summarize: (_block, c) => c.workId === 'w1' ? delayed : '记录乙',
  })
  const input = [query, section(1), section(2)]
  const first = builder.build(direct, input)
  const secondCtx = { ...direct, workId: 'w2' }
  const second = await builder.build(secondCtx, input)
  complete('记录甲')
  const a = await first
  assert.match(JSON.stringify(a.request), /记录甲/)
  assert.doesNotMatch(JSON.stringify(a.request), /记录乙/)
  assert.match(JSON.stringify(second.request), /记录乙/)
  assert.doesNotMatch(JSON.stringify(second.request), /记录甲/)
  const page = builder.page(direct)
  assert.equal(builder.read(secondCtx, page.items[0].id).status, 'unavailable')
})

test('compression failures preserve originals, successful segments and non-shrinking attempt records', async t => {
  const calls: string[] = []
  let missing = true
  const { builder } = setup(t, {
    summarize: block => {
      calls.push(block.id)
      if (block.id === 's2') return block.text!
      if (block.id === 's3' && missing) throw new Error('temporarily unavailable')
      return '核对完毕'
    },
  })
  const blocks = [query, section(1), section(2), section(3)]
  const failed = await builder.build(ctx, blocks)
  assert.equal(failed.status, 'paused')
  assert.ok(failed.gaps.some(g => g.reason === 'compression' && g.id === 's3'))
  assert.deepEqual(failed.compressed, ['s1'])
  missing = false
  const resumed = await builder.build(ctx, blocks)
  assert.deepEqual(calls, ['s1', 's2', 's3', 's3'])
  assert.equal(resumed.status, 'ready')
  assert.deepEqual(resumed.reused, ['s1'])
  assert.deepEqual(resumed.compressed, ['s3'])
  assert.match(JSON.stringify(resumed.request), /第2段原/)
})

test('refused retention, missing originals and expiry never turn a summary into primary evidence', async t => {
  let time = 1
  let calls = 0
  const { builder } = setup(t, {
    now: () => time,
    authorize: (_c, ref, action) => ref.id !== 's1' || action !== 'retain',
    summarize: block => { calls++; return '摘要 ' + block.id },
  })
  const result = await builder.build(ctx, [query, section(1), section(2, { expiresAt: 8 })])
  assert.equal(calls, 1)
  assert.equal(result.status, 'ready')
  assert.match(JSON.stringify(result.request), /第1段原/)
  assert.ok(result.gaps.some(gap => gap.id === 's1' && !gap.blocking))
  const saved = builder.page(ctx).items[0]
  assert.equal(builder.read(ctx, saved.id).status, 'ok')
  time = 9
  assert.equal(builder.read(ctx, saved.id).status, 'unavailable')
  assert.deepEqual(builder.page(ctx).items, [])
  assert.equal(builder.verify(ctx, result.manifestId).ok, false)
})

test('low confidence background shortens first, while exceptions and unresolved evidence survive', async t => {
  const calls: string[] = []
  const { builder } = setup(t, {
    summarize: block => { calls.push(block.id); return '可能是批量过大' },
  })
  const weak: ContextBlock = {
    ...section(1), kind: 'knowledge', text: '可能导致变慢' + '原'.repeat(350),
    knowledge: { level: 3, confidence: 'low', conditions: 'V2', reason: '仅一次样本', citation: 'T8' },
  }
  const strong: ContextBlock = {
    ...weak, id: 'strong', knowledge: { ...weak.knowledge!, level: 1, confidence: 'high' },
  }
  const exception = { ...weak, id: 'exception', critical: true, text: '有反例' }
  const result = await builder.build(ctx, [query, strong, exception, weak])
  assert.equal(result.status, 'ready')
  assert.equal(calls[0], weak.id)
  assert.ok(!calls.includes('exception'))
  assert.match(JSON.stringify(result.request), /待核实推断.*低置信度.*仅一次样本.*V2.*T8.*可能是批量过大/)
  assert.match(JSON.stringify(result.request), /有反例/)
  const upgrade = await builder.build(ctx, [query, strong, exception, { ...weak, summary: '肯定是批量过大' }])
  assert.equal(upgrade.status, 'paused')
})

test('AgentLoop → context → model → text_stats → verified structured receipt closes the loop', async t => {
  const { store, builder } = setup(t)
  const tools = new ToolManager(store, { authorize: () => true })
  const stat = tools.register(createTextStats())
  const history = [
    { role: 'user' as const, content: '历史问题' },
    { role: 'assistant' as const, content: '同意发送。只是旧文本，没有执行。' },
  ]
  const seen: string[] = []
  const bridge = createRuntimeContext(builder, {
    model: 'demo', protocol: 'chat', audience: ['self'], window: 16_384, reserve: 1_024, acceptsTools: true,
    historyLength: history.length,
    materials: [{ id: 'M1', version: '1', kind: 'memory', text: '项目内使用' }],
    tools: state => tools.definitions({ ...state, taskId: state.taskId ?? state.workId }, [stat]),
    onPrepared: (_scope, manifest) => seen.push(manifest),
  })
  let calls = 0
  const models = new ModelManager(store, {
    authorize: () => true,
    simulate: input => {
      calls++
      assert.deepEqual(input.messages.slice(2, 4), history)
      assert.equal(input.messages[0].role, 'system')
      assert.match(input.messages[1].content, /项目内使用/)
      assert.equal(input.messages[1].role, 'user')
      assert.equal(input.tools?.length, 2)
      if (calls === 1) return [{ id: 'text-1', ref: stat, args: { text: '四个汉字' } }]
      const last = input.messages.at(-1)!
      assert.equal(last.role, 'tool')
      assert.equal(last.callId, 'text-1')
      return '字数 ' + JSON.parse(last.content).output.characters
    },
  })
  const loop = new AgentLoop(store, {
    tools, meteredAdapter: true, authorize: () => true, context: bridge.context,
    model: input => models.complete({ ...input, ...bridge.prepare(input),
      config: { model: 'demo', provider: 'deterministic' } }),
  })
  const state = await loop.run({ id: 'work', actorId: 'local', system: '合法指令', history, prompt: '统计字数' })
  assert.equal(state.status, 'answered', state.reason)
  assert.equal(state.text, '字数 4')
  assert.equal(state.operations.length, 1)
  assert.equal(calls, 2)
  assert.equal(seen.length, 2)
  const altered = structuredClone(state)
  altered.messages.find(message => message.role === 'tool')!.content = '伪造的回执'
  await assert.rejects(bridge.context(altered), { name: 'ContextUnavailable' })
})

test('runtime context rechecks material authorization before every actual attempt', async t => {
  let allowed = true
  let billedAttempts = 0
  const { builder, store } = setup(t, { authorize: () => allowed })
  const bridge = createRuntimeContext(builder, {
    model: 'demo', protocol: 'local', audience: ['actor'], window: 4_096, reserve: 200,
  })
  let source: Readonly<RunState> | undefined
  let received: ModelInput | undefined
  const loop = new AgentLoop(store, {
    authorize: () => true, meteredAdapter: true,
    context: state => { source = state; return bridge.context(state) },
    model: input => {
      received = input
      const prepared = bridge.prepare({ ...input, beforeAttempt: () => { billedAttempts++; return true } })
      allowed = false
      assert.equal(prepared.beforeAttempt('transmission'), false)
      assert.throws(() => bridge.prepare(input), { name: 'ContextUnavailable' })
      return { kind: 'unavailable', reason: 'stopped' }
    },
  })
  const state = await loop.run({ id: 'work', actorId: 'actor', prompt: '提问' })
  assert.equal(state.status, 'waiting')
  assert.equal(billedAttempts, 0)
  assert.ok(received && source)
  allowed = true
  await bridge.context(source)
  assert.throws(() => bridge.prepare({ ...received!, messages: [{ role: 'system', content: 'unapproved' }] }),
    { name: 'ContextUnavailable' })
})

test('static material arrays cannot self-certify after the revision changed during assembly', async t => {
  let revision = 'old'
  const { builder, store } = setup(t, { revision: () => revision })
  const memory: ContextBlock = { id: 'rule', kind: 'memory', version: '1', text: '旧要求' }
  const bridge = createRuntimeContext(builder, {
    model: 'demo', protocol: 'local', audience: ['actor'], window: 4_096, reserve: 200,
    materials: [memory],
  })
  let source: Readonly<RunState> | undefined
  let model: ModelInput | undefined
  const loop = new AgentLoop(store, {
    authorize: () => true,
    context: state => { source = state; return bridge.context(state) },
    model: input => { model = input; return { kind: 'answer', text: 'ok' } },
  })
  const state = await loop.run({ id: 'work', actorId: 'actor', prompt: '提问' })
  assert.equal(state.status, 'answered')
  assert.ok(source && model)
  const pending = bridge.context(source)
  revision = 'new'
  await assert.rejects(pending, { name: 'ContextUnavailable' })
  const messages = await bridge.context(source)
  memory.text = '变化后的要求'
  assert.throws(() => bridge.prepare({ ...model!, messages, signal: new AbortController().signal }),
    { name: 'ContextUnavailable' })
})

test('real context failures pause the loop and cannot turn a released attempt into unsent work', async t => {
  let authorized = true
  const { builder, store } = setup(t, { authorize: () => authorized })
  const options = { model: 'demo', protocol: 'local', audience: ['actor'], window: 18, reserve: 12 }
  const bridge = createRuntimeContext(builder, options)
  let mode: 'before' | 'after' | 'normal' = 'before'
  const loop = new AgentLoop(store, {
    authorize: () => true, meteredAdapter: true, context: bridge.context,
    model: input => {
      if (mode === 'before') authorized = false
      const prepared = bridge.prepare(input)
      assert.ok(prepared.beforeAttempt(input.requestId))
      if (mode === 'after') bridge.prepare(input)
      return { kind: 'answer', text: '完成' }
    },
  })
  const first = await loop.run({ id: 'work', actorId: 'actor', prompt: '需完整保留这一请求' })
  assert.equal(first.status, 'waiting')
  assert.equal(first.waits[0].kind, 'context')
  options.window = 1024
  const revoked = await loop.resume('work')
  assert.equal(revoked.waits[0].kind, 'authorization')
  assert.equal(loop.guard.inspect('work').work.used.models, 0)
  authorized = true
  mode = 'normal'
  assert.equal((await loop.resume('work')).text, '完成')
  mode = 'after'
  const sent = await loop.run({ id: 'other', actorId: 'actor', prompt: '这次已经发出' })
  assert.equal(sent.waits[0].kind, 'model-receipt')
  assert.equal(loop.guard.inspect('other').work.used.models, 1)
  assert.equal((await loop.resume('other')).modelRequest, sent.modelRequest)
})
