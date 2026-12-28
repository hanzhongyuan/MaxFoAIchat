import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { ModelManager, type ModelRequest } from '../src/harness/model/index.ts'
import {
  compareClaims, createMemoryModel, MemoryManager, type MemoryCandidate, type MemoryContext, type MemoryInput,
  type MemoryPolicy, type MemorySource
} from '../src/harness/memory/index.ts'

const ctx: MemoryContext = { actorId: 'u', scopeId: 'P', purpose: 'chat' }
const atScope = (scopeId: string): MemoryContext => ({ ...ctx, scopeId })
const source = (id: string, text: string, version = 1): MemorySource => ({ id, version, text, speaker: 'u' })
const policy: MemoryPolicy = { authorize: () => true, now: () => 10 }

function fixture(t: TestContext, extra: Partial<MemoryPolicy> = {}, initialize = true) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const m = new MemoryManager(store, { ...policy, ...extra })
  if (initialize) m.ensureScope(ctx)
  return m
}

function save(m: MemoryManager, input: MemoryInput, where = ctx) {
  return accept(m, m.propose(where, input), where)
}
function accept(m: MemoryManager, c: MemoryCandidate, where = ctx) {
  return m.confirm(where, c.id, c.version)
}

test('M01/M09 · 提炼排除临时、引语、否定、摘要和审查自身，双轮独立复核只保留一条证据', async t => {
  const m = fixture(t)
  const inputs: MemorySource[] = [
    source('a', '这次报告写短一点。'), source('b', '她说“以后周报都一页”。'),
    source('c', '我不喜欢这个规则。'), { ...source('d', '以后给我写周报'), kind: 'summary' },
    { ...source('e', '以后给我写周报'), kind: 'review' }
  ]
  assert.equal((await m.extract(ctx, inputs)).candidates.length, 0)
  const phases: string[] = []
  const model = fixture(t, { analyze: async (original, phase) => {
    phases.push(phase)
    return [{ quote: original.text }, { quote: original.text }]
  } })
  const item = source('s', '以后我的周报最多1页')
  const result = await model.extract(ctx, [item, item])
  assert.deepEqual(phases, ['extract', 'check'])
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].sources.length, 1)
  assert.equal(result.candidates[0].value, 1)
  assert.deepEqual(await model.search(ctx, '周报'), [])
  assert.equal(accept(model, result.candidates[0]).text, item.text)
  const hallucination = fixture(t, { analyze: async () => [{ quote: '以后我的周报最多3页' }] })
  assert.equal((await hallucination.extract(ctx, [item])).coverage[0].status, 'incomplete')
  assert.deepEqual(hallucination.pending(ctx), [])
})

test('M02/M10 · 失败后只重查未完成来源，原始版本已过期的迟到结果不得落库', async t => {
  const seen: string[] = []
  let fail = true
  let wake!: () => void
  const waiting = new Promise<void>(resolve => { wake = resolve })
  const m = fixture(t, {
    async analyze(s) {
      seen.push(s.id)
      if (s.id === 's2' && fail) throw new Error('offline')
      if (s.id === 's3' && s.version === 1) await waiting
      return [{ quote: s.text, topic: '验证码' }]
    }
  })
  const old = source('s1', '以后验证码有效期10分钟')
  const next = source('s2', '验证码有效期5分钟')
  const first = await m.extract(ctx, [old, next])
  assert.equal(first.coverage[1].status, 'incomplete')
  assert.equal(first.candidates.length, 1)
  accept(m, first.candidates[0])
  fail = false
  const retry = await m.extract(ctx, [old, next])
  assert.equal(seen.filter(id => id === 's1').length, 2)
  assert.equal(retry.candidates[0].comparisons[0].kind, 'conflict')
  assert.throws(() => accept(m, retry.candidates[0]), { code: 'conflict' })
  const delayed = m.extract(ctx, [source('s3', '旧验证码')])
  const duplicate = await m.extract(ctx, [source('s3', '旧验证码')])
  assert.equal(duplicate.coverage[0].reason, 'busy')
  const revised = await m.extract(ctx, [source('s3', '新验证码', 2)])
  wake()
  assert.equal((await delayed).candidates.length, 0)
  assert.equal(revised.candidates.length, 1)
  assert.ok(m.pending(ctx).every(c => c.text !== '旧验证码'))
  assert.equal((await m.extract(ctx, [source('s3', '旧验证码')])).coverage[0].reason, 'changed')
})

test('M03/M15/P21 · 未来例外、生效边界、检索截断与交付前的变更检查', async t => {
  let now = 10
  const m = fixture(t, { now: () => now })
  const general = save(m, { text: '一般周报最多一页', topic: '篇幅', value: 1, unit: '页', operator: 'max' })
  const finance = { ...ctx, conditions: { report: 'finance' } }
  const basis = m.basis(finance, ['篇幅'])
  const exception = save(m, {
    text: '财务明细必须完整', topic: '财务明细', conditions: { report: 'finance' }, validFrom: 20,
    relations: [{ kind: 'exception', id: general.id, version: 1 }]
  })
  assert.ok(m.revalidate(finance, basis).valid)
  now = 20
  const changed = m.revalidate(finance, basis)
  assert.equal(changed.valid, false)
  assert.deepEqual(changed.changed, [exception.id])
  assert.equal((await m.search(finance, '周报', 1)).length, 2)
  assert.deepEqual(m.list(ctx).map(x => x.id), [general.id])
  accept(m, m.edit(ctx, general.id, general.version, { text: '普通周报改为两页', validFrom: 30 }))
  assert.ok(m.revalidate(finance, changed.current).valid)
  now = 30
  assert.equal(m.read(ctx, general.id)?.version, 2)
  assert.equal(m.basis(finance).gaps.length, 1)
  assert.throws(() => m.edit(ctx, general.id, 2, {
    relations: [{ id: exception.id, version: 1, kind: 'exception' }]
  }), { code: 'conflict' })
})

test('M04/M11/M13 · 分层授权，跨项目隔离，源聊天权限与看记忆权限独立', async t => {
  let attached = true
  const m = fixture(t, { authorize: (_, action) => action !== 'attach' || attached })
  const a = atScope('A'), q = atScope('Q'), u = atScope('U')
  m.ensureScope(a, { parentScopeId: 'P' })
  m.ensureScope(q)
  m.ensureScope(u, { namespaceId: 'personal' })
  assert.throws(() => m.reviseScope(ctx, 1, { parentScopeId: 'A' }), { code: 'invalid' })
  assert.throws(() => m.reviseScope(a, 1, { parentScopeId: 'U' }), { code: 'invalid' })
  const record = save(m, { text: 'P 周报验证码 5 分钟', inherit: true })
  save(m, { text: '内部周报' })
  save(m, { text: 'Q 周报' }, q)
  save(m, { text: '私人偏好', purposes: ['chat'] }, u)
  const scoped = { ...a, extraScopes: ['U'] }
  assert.equal(m.list(scoped).length, 2)
  assert.equal(m.list({ ...scoped, purpose: 'deliver' }).length, 1)
  assert.equal((await m.search(scoped, '周报'))[0].id, record.id)
  assert.equal((await m.search(scoped, '验证码'))[0].id, record.id)
  assert.equal((await m.search(q, '验证码')).length, 0)
  attached = false
  assert.equal(m.list(scoped).length, 1)
  m.reviseScope(a, 1, { parentScopeId: 'Q' })
  assert.deepEqual(m.list(scoped), [])
  assert.throws(() => m.list(atScope('missing')), { code: 'denied' })
  const filtered = fixture(t, { authorize: (who, action) => who.actorId === 'u' || action !== 'source' })
  const extracted = (await filtered.extract(ctx, [source('s', '以后周报要完整')])).candidates[0]
  accept(filtered, extracted)
  assert.deepEqual(filtered.list({ ...ctx, actorId: 'reader' })[0].sources, [])
})

test('M05 · 短期记忆须有明确终点，事件无法核实时暂停采用', t => {
  let now = 10
  let condition: 'open' | 'unknown' | 'ended' = 'open'
  const m = fixture(t, { now: () => now, condition: () => condition })
  assert.throws(() => m.propose(ctx, { text: '没有结束条件', retention: 'short' }))
  save(m, { text: '代班', retention: 'short', validUntil: 20, endConditionRef: 'week' })
  assert.equal(m.list(ctx).length, 1)
  condition = 'unknown'
  assert.deepEqual(m.list(ctx), [])
  assert.ok(m.basis(ctx).gaps.length)
  condition = 'open'
  now = 20
  assert.deepEqual(m.list(ctx), [])
  assert.deepEqual(m.basis(ctx).gaps, [])
})

test('M06/M13/M14 · 并发编辑、取消、改稿、重送和单次授权不会覆盖其他版本', t => {
  let allowConfirm = false
  const m = fixture(t, { authorize: (_, action) => action !== 'confirm' || allowConfirm })
  const draft = m.propose(ctx, { text: '一页' }, { operationId: 'req' })
  assert.equal(m.propose(ctx, { text: '一页' }, { operationId: 'req' }).id, draft.id)
  assert.throws(() => accept(m, draft), { code: 'denied' })
  allowConfirm = true
  const initial = accept(m, draft)
  const pending = m.edit(ctx, initial.id, 1, { text: '不同段落' })
  m.reject(ctx, pending.id, pending.version)
  assert.throws(() => accept(m, pending), { code: 'changed' })
  const late = m.edit(ctx, initial.id, 1, { text: '旧端' })
  const edit = m.edit(ctx, initial.id, 1, { text: '新端' })
  const fixed = m.amend(ctx, edit.id, 1, { text: '三页' })
  assert.throws(() => accept(m, edit), { code: 'changed' })
  const previous = m.list(ctx)
  const current = accept(m, fixed)
  assert.equal(previous[0].text, '一页')
  assert.equal(m.list({ ...ctx, actorId: 'another' })[0].text, '三页')
  assert.throws(() => accept(m, late), { code: 'changed' })
  assert.deepEqual(accept(m, fixed), current)
  assert.equal(m.history(ctx, initial.id).length, 2)
  assert.equal(m.changes(ctx).filter(e => e.action === 'revision').length, 2)
})

test('M07/HX09 · 两个提炼项分别确认，删除一项阻断原段再提与备份回放', async t => {
  const m = fixture(t)
  const msg = source('s18', '我喜欢红色；我偏好大字体')
  const { candidates } = await m.extract(ctx, [msg, msg])
  assert.equal(candidates.length, 2)
  const r = accept(m, candidates[0])
  accept(m, candidates[1])
  const derived = save(m, { text: '摘录红色', relations: [{ id: r.id, version: 1, kind: 'derived' }] })
  const backup = m.snapshot(ctx)
  const replica = fixture(t, {}, false)
  replica.restore(ctx, backup.frame, backup.manifest)
  const plan = m.requestDelete(ctx, r.id, r.version)
  assert.deepEqual(plan.impact?.dependents, [derived.id])
  const erased = accept(m, plan)
  assert.equal(erased.deleted, true)
  assert.deepEqual(accept(m, plan), erased)
  assert.deepEqual(m.history(ctx, r.id), [])
  assert.deepEqual(m.history(ctx, derived.id), [])
  assert.equal((await m.extract(ctx, [{ ...msg, version: 2 }])).coverage[0].status, 'excluded')
  assert.equal(m.list(ctx)[0].text, '我偏好大字体')
  const delta = m.snapshot(ctx, backup.frame.through)
  assert.equal(replica.restore(ctx, delta.frame, delta.manifest), 'applied')
  assert.equal(replica.restore(ctx, delta.frame, delta.manifest), 'duplicate')
  assert.throws(() => replica.restore(ctx, backup.frame, backup.manifest), { code: 'gap' })
  assert.ok(!JSON.stringify(replica.snapshot(ctx)).includes('红色'))
  assert.equal(replica.list(ctx).length, 1)
  assert.equal((await replica.extract(ctx, [msg])).candidates.length, 0)
})

test('M08/P24 · 替换前检查语义和版本，失败保留原实现，成功后旧写端失效', t => {
  const full: MemoryPolicy = { ...policy, condition: () => 'open' }
  const m = fixture(t, full)
  const note = save(m, { text: '本周代班', endConditionRef: 'week', extensions: { format: 'v3' } })
  const pending = m.edit(ctx, note.id, 1, { text: '下周代班' })
  assert.throws(() => m.replace(ctx, policy), { code: 'incompatible' })
  assert.throws(() => m.replace(ctx, { ...full, condition: () => 'unknown' }), { code: 'incompatible' })
  assert.throws(() => m.replace(ctx, { ...full, understands: () => false }), { code: 'incompatible' })
  assert.equal(m.pending(ctx).length, 1)
  const upgraded = m.replace(ctx, full)
  assert.throws(() => accept(m, pending), { code: 'stale' })
  assert.equal(accept(upgraded, pending).version, 2)
  assert.deepEqual(accept(upgraded, pending).extensions, { format: 'v3' })
  assert.equal(upgraded.history(ctx, note.id).length, 2)
})

test('M12 · 追溯纠正与当时的记录分开查询', t => {
  let now = 3
  const m = fixture(t, { now: () => now })
  const rule = save(m, { text: '一页' })
  now = 7
  accept(m, m.edit(ctx, rule.id, 1, { text: '两页', validFrom: 3 }))
  assert.equal(m.list(ctx, { at: 5 })[0].text, '两页')
  assert.equal(m.list(ctx, { at: 5, knownAt: 5 })[0].text, '一页')
  assert.deepEqual(m.list(ctx, { at: 2 }), [])
})

test('P36 · 分页不完整不上线，换批后的迟到页不能覆盖撤权', t => {
  const m = fixture(t), replica = fixture(t, {}, false)
  const r = save(m, { text: '初稿' })
  const first = m.snapshot(ctx)
  replica.restore(ctx, first.frame, first.manifest)
  save(m, { text: '增加一项' })
  const older = m.snapshotPages(ctx, 2, first.frame.through)
  assert.equal(replica.receivePage(ctx, older.pages[0], older.manifest), 'partial')
  assert.equal(replica.receivePage(ctx, older.pages[0], older.manifest), 'duplicate')
  assert.equal(replica.list(ctx).length, 1)
  m.revoke(ctx, r.id)
  const newer = m.snapshotPages(ctx, 2, first.frame.through)
  replica.applyControls(ctx, newer.manifest)
  assert.equal(replica.read(ctx, r.id), undefined)
  assert.throws(() => replica.snapshot(ctx), { code: 'gap' })
  assert.equal(replica.receivePage(ctx, newer.pages[0], newer.manifest), 'partial')
  assert.equal(replica.receivePage(ctx, older.pages[1], older.manifest), 'stale')
  for (const page of newer.pages.slice(1).reverse()) replica.receivePage(ctx, page, newer.manifest)
  assert.equal(replica.read(ctx, r.id), undefined)
  assert.equal(replica.list(ctx)[0].text, '增加一项')
  assert.equal(replica.receivePage(ctx, older.pages[1], older.manifest), 'stale')
  const clean = fixture(t, {}, false)
  const changed = structuredClone(first.frame)
  changed.rows.pop()
  assert.throws(() => clean.restore(ctx, changed, first.manifest), { code: 'gap' })
  assert.throws(() => clean.list(ctx), { code: 'denied' })
})

test('P24 · 关闭数据库后重建待办，旧确认只计一次，手工编辑可恢复', () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-memory-'))
  const first = SqliteStore.forAccount(dir.path, 'user')
  let second: SqliteStore | undefined
  try {
    const a = new MemoryManager(first, policy)
    a.ensureScope(ctx)
    const note = save(a, { text: '英译' })
    const draft = a.edit(ctx, note.id, 1, { text: '中英双语' })
    first.close()
    second = SqliteStore.forAccount(dir.path, 'user')
    const b = new MemoryManager(second, policy)
    assert.equal(b.pending(ctx)[0].id, draft.id)
    accept(b, draft)
    assert.equal(accept(b, draft).version, 2)
    assert.equal(b.history(ctx, note.id).length, 2)
  } finally {
    second?.close()
    first.close()
    dir.remove()
  }
})

test('单位等价、强制约束和语义向量排序，不把无权条目交给编码器', async t => {
  const encoded: string[] = []
  const m = fixture(t, { embed: s => { encoded.push(s); return s.includes('汽车') || s.includes('轿车') ? [1, 0] : [0, 1] } })
  const a = save(m, { topic: '时限', text: '5 分钟', value: 5, unit: '分钟', strength: 'locked' })
  const b = m.propose(ctx, { topic: '时限', text: '300 秒', value: 300, unit: '秒' })
  assert.equal(compareClaims(a, b), 'equivalent')
  assert.throws(() => m.propose(ctx, { text: '覆盖', relations: [{ kind: 'replaces', id: a.id, version: 1 }] }),
    { code: 'conflict' })
  save(m, { text: '轿车停放' })
  const q = atScope('Q')
  m.ensureScope(q)
  save(m, { text: '私人轿车' }, q)
  assert.equal((await m.search(ctx, '汽车', 1))[0].text, '轿车停放')
  assert.ok(encoded.every(s => !s.includes('私人轿车')))
})

test('权限策略缺失时默认拒绝', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const m = new MemoryManager(store)
  assert.throws(() => m.ensureScope(ctx), { code: 'denied' })
  assert.throws(() => m.propose(ctx, { text: '越权' }), { code: 'denied' })
  assert.throws(() => m.snapshot(ctx), { code: 'denied' })
})

test('R-05 · 同段两项的签名提议，改稿后删除仍冻结原段，换实现和指代回读不能复活', async t => {
  const original = source('opaque-origin', '我喜欢红色；我偏好大字体')
  let reads = 0, analyzed = 0
  const analysis: MemoryPolicy = {
    ...policy,
    resolveSource() { ++reads; return original },
    async analyze(s) {
      ++analyzed
      return s.text.split('；').map(quote => ({ quote }))
    }
  }
  const m = fixture(t, analysis)
  assert.equal(m.sourceState(ctx, original.id), 'new')
  const proposals = await m.analyze(ctx, original)
  assert.equal(proposals.length, 2)
  assert.equal(m.pending(ctx).length, 0)
  const rows = proposals.map((item, i) => m.propose(ctx, { text: item.text }, {
    originId: original.id, operationId: ['opaque-a', 'opaque-b'][i], reviews: item.reviews
  }))
  assert.equal(m.sourceState(ctx, original.id), 'processed')
  const left = accept(m, m.amend(ctx, rows[0].id, 1, { text: '我偏好红色' }))
  const right = accept(m, rows[1])
  accept(m, m.requestDelete(ctx, left.id, left.version))
  const successor = m.replace(ctx, analysis)
  assert.equal(successor.sourceState(ctx, original.id), 'excluded')
  assert.deepEqual(await successor.analyze(ctx, original), [])
  assert.throws(() => successor.propose(ctx, { text: '晚到' }, {
    originId: original.id, operationId: 'opaque-late'
  }), { code: 'denied' })
  const indirect = { ...source('s2', '以后就按我说过的要求来'), contextRefs: [{ id: original.id, version: 1 }] }
  assert.equal((await successor.extract(ctx, [indirect])).coverage[0].status, 'incomplete')
  assert.equal(reads, 0)
  assert.equal(analyzed, 2)
  assert.equal(successor.read(ctx, right.id)?.text, '我偏好大字体')
  assert.ok(!JSON.stringify(successor.snapshot(ctx)).includes('红色'))
})

test('R-05 · 连续水位禁止改号重提，缺页、重复页和旧备份不推进', async t => {
  const m = fixture(t)
  const first = { ...source('s1', '我喜欢红色'), stream: 'inbox', position: 1 }
  const row = accept(m, (await m.extract(ctx, [first])).candidates[0])
  accept(m, m.requestDelete(ctx, row.id, 1))
  const copy = fixture(t, {}, false)
  const { frame, manifest } = m.snapshot(ctx)
  copy.restore(ctx, frame, manifest)
  const replay = { ...first, id: 'different-id' }
  const second = { ...source('s2', '以后用大字体'), stream: 'inbox', position: 2 }
  const third = { ...source('s3', '以后下班前反馈'), stream: 'inbox', position: 3 }
  const result = await copy.extract(ctx, [replay, third, second, second, third])
  assert.deepEqual(result.coverage.map(row => row.status), ['excluded', 'incomplete', 'processed', 'excluded', 'processed'])
  assert.equal(result.coverage[1].reason, 'gap')
  assert.equal(result.candidates.length, 2)
  assert.ok(!JSON.stringify(copy.snapshot(ctx)).includes('红色'))
})

test('R-05 · 先收到删除控制记录的副本在数据页到齐前也不能提炼或访问', async t => {
  const m = fixture(t)
  const message = source('s14', '今后报告加页码')
  const note = accept(m, (await m.extract(ctx, [message])).candidates[0])
  const before = m.snapshot(ctx)
  const replica = fixture(t, {}, false)
  replica.restore(ctx, before.frame, before.manifest)
  accept(m, m.requestDelete(ctx, note.id, 1))
  const delta = m.snapshotPages(ctx, 2, before.frame.through)
  replica.applyControls(ctx, delta.manifest)
  assert.equal(replica.read(ctx, note.id), undefined)
  assert.equal(replica.sourceState(ctx, message.id), 'excluded')
  assert.deepEqual(await replica.analyze(ctx, message), [])
  assert.throws(() => replica.replace(ctx, policy), { code: 'gap' })
  for (const page of delta.pages) replica.receivePage(ctx, page, delta.manifest)
  assert.equal(replica.sourceState(ctx, message.id), 'excluded')
  assert.deepEqual(replica.list(ctx), [])
})

test('ModelManager 联调 · 两轮只读原句、独立冲突审查、逐次重验与模型答复清理', async t => {
  const calls: ModelRequest[] = []
  const store = new SqliteStore()
  t.after(() => store.close())
  const manager = new ModelManager(store, {
    simulate(req) {
      calls.push(req)
      const data = JSON.parse(req.messages[1].content)
      if (req.purpose === 'memory.compare') return JSON.stringify({ kind: 'conflict', ...data })
      return JSON.stringify({ claims: [{ quote: data.original.text, topic: '周报', kind: 'agreement' }] })
    }
  })
  const m = new MemoryManager(store, {
    ...policy,
    ...createMemoryModel({ manager, config: { model: 'fixture', provider: 'deterministic' } })
  })
  m.ensureScope(ctx)
  const old = save(m, { text: '周报恰好一页', topic: '周报' })
  const proposed = source('s24', '以后周报恰好三页')
  const result = await m.extract(ctx, [proposed])
  assert.deepEqual(calls.map(c => c.purpose), ['memory.extract', 'memory.check', 'memory.compare'])
  assert.ok(calls.every(c => c.tools?.length === 0 && c.outputFormat === 'json'))
  assert.equal(calls[0].messages[1].content, calls[1].messages[1].content)
  assert.ok(!calls[1].messages[1].content.includes(old.text))
  assert.deepEqual(result.candidates[0].reviews, [{ id: old.id, version: 1, kind: 'conflict' }])
  assert.throws(() => accept(m, result.candidates[0]), { code: 'conflict' })
  assert.equal(m.list(ctx).length, 1)
  assert.ok(!JSON.stringify(store.list('harness.model.requests')).includes(proposed.text))
  await m.extract(ctx, [proposed])
  assert.equal(calls.length, 3)
})

test('ModelManager 联调 · 模型企图附加控制字段、材料撤权及复核不一致一律不上线', async t => {
  for (const scenario of ['control', 'withdraw', 'disagree'] as const) {
    let allow = true, calls = 0
    const store = new SqliteStore()
    t.after(() => store.close())
    const manager = new ModelManager(store, {
      simulate(req) {
        ++calls
        if (scenario === 'control') return JSON.stringify({ claims: [{ quote: '以后周报完整', confirmed: true }] })
        if (scenario === 'withdraw') allow = false
        if (scenario === 'disagree' && req.purpose === 'memory.check') return JSON.stringify({ claims: [] })
        return JSON.stringify({ claims: [{ quote: '以后周报完整' }] })
      }
    })
    const m = new MemoryManager(store, {
      authorize: (_, action) => action !== 'model' || allow,
      ...createMemoryModel({ manager, config: { model: 'fixture', provider: 'deterministic' } })
    })
    m.ensureScope(ctx)
    const result = await m.extract(ctx, [source('s25', '以后周报完整')])
    assert.equal(result.coverage[0].status, 'incomplete')
    assert.deepEqual(m.pending(ctx), [])
    assert.equal(calls, scenario === 'disagree' ? 2 : 1)
  }
})

test('R-05 · 已准用前文在提炼途中删除，停止后续复核，不发布派生候选', async t => {
  const previous = source('earlier', '我以前喜欢红色')
  const running = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const m = fixture(t, {
    resolveSource: () => previous,
    async analyze(source, _phase, run) {
      calls++
      assert.equal(run.support[0].id, previous.id)
      running.resolve()
      await release.promise
      return [{ quote: source.text }]
    }
  })
  const r = accept(m, m.propose(ctx, { text: previous.text }, { originId: previous.id }))
  const next = { ...source('new', '以后照之前的习惯'), contextRefs: [{ id: previous.id, version: 1 }] }
  const result = m.extract(ctx, [next])
  await running.promise
  accept(m, m.requestDelete(ctx, r.id, 1))
  release.resolve()
  assert.equal((await result).coverage[0].status, 'incomplete')
  assert.equal(calls, 1)
  assert.deepEqual(m.pending(ctx), [])
  assert.deepEqual(m.list(ctx), [])
})

test('R-05 · 结果未知时收回模型草稿，旧回调不能重新扣费，明确准许后才重试', async t => {
  let calls = 0, cleaned = 0, consent = false
  const m = fixture(t, {
    authorize: (_, action) => action !== 'confirm' || consent,
    ...createMemoryModel({
      manager: {
        async complete(req) {
          calls++
          if (calls === 1) return { requestId: req.requestId, callsMade: 1, kind: 'unknown', draft: '原消息' }
          return { requestId: req.requestId, callsMade: 1, kind: 'answer', text: '{"claims":[]}' }
        },
        discard() { cleaned++; return true }
      },
      config: { model: 'fixture', provider: 'deterministic' }
    })
  })
  const msg = source('uncertain', '以后按原口径')
  assert.equal((await m.extract(ctx, [msg])).coverage[0].reason, 'uncertain')
  await m.extract(ctx, [msg])
  assert.equal(calls, 1)
  assert.equal(cleaned, 1)
  assert.throws(() => m.permitRetry(ctx, msg.id, 1), { code: 'denied' })
  consent = true
  m.permitRetry(ctx, msg.id, 1)
  assert.equal((await m.extract(ctx, [msg])).coverage[0].status, 'processed')
  assert.equal(calls, 3)
})

test('只保存有完整边界的陈述，未改变的交付依据可随检查点往返', async t => {
  const m = fixture(t)
  const result = await m.extract(ctx, [source('mixed', '这次多写点。以后周报保留明细。')])
  assert.deepEqual(result.candidates.map(c => c.text), ['以后周报保留明细'])
  accept(m, result.candidates[0])
  const snapshot = JSON.parse(JSON.stringify(m.basis(ctx)))
  assert.equal(m.revalidate(ctx, snapshot).valid, true)
  const clipped = fixture(t, { async analyze() { return [{ quote: '以后报告一页' }] } })
  const conditional = await clipped.extract(ctx, [source('scoped', '以后报告一页，财务报告除外。')])
  assert.equal(conditional.coverage[0].status, 'incomplete')
})

test('M05 · 到期清理只处理已获准的短期记录和过期证据候选，长期内容保留', async t => {
  let now = 0
  const m = fixture(t, { now: () => now })
  const temporary = save(m, { text: '临时窗口', retention: 'short', validUntil: 8 })
  const permanent = save(m, { text: '永久约定', validUntil: 8 })
  const result = await m.extract(ctx, [{ ...source('ends', '我喜欢浅色'), expiresAt: 8 }])
  assert.equal(result.candidates.length, 1)
  now = 8
  const cleanup = m.expire(ctx)
  assert.deepEqual(cleanup.expired, [temporary.id])
  assert.deepEqual(cleanup.rejected, [result.candidates[0].id])
  assert.equal(m.history(ctx, permanent.id).length, 1)
  assert.deepEqual(m.history(ctx, temporary.id), [])
  assert.ok(!JSON.stringify(m.snapshot(ctx)).includes('浅色'))
  assert.ok(!JSON.stringify(m.snapshot(ctx)).includes('临时窗口'))
})

test('删除影响清单逐项绑定候选版本，期间改稿须再次确认', t => {
  const m = fixture(t)
  const official = save(m, { text: '现有条目' })
  const edit = m.edit(ctx, official.id, 1, { text: '草稿' })
  const first = m.requestDelete(ctx, official.id, 1)
  m.amend(ctx, edit.id, 1, { text: '新草稿' })
  assert.throws(() => accept(m, first), { code: 'changed' })
  const second = m.requestDelete(ctx, official.id, 1)
  assert.notEqual(second.id, first.id)
  assert.ok(accept(m, second).deleted)
  assert.deepEqual(m.pending(ctx), [])
})
