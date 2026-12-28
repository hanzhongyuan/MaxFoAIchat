import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { DomainStore } from '../src/kernel/store/domain.ts'
import { ModelManager } from '../src/harness/model/index.ts'
import {
  KnowledgeManager, NotExecutedError, createKnowledgeReader, formatKnowledgeItem, type CatalogPage, type Chapter, type KnowledgeOptions,
  type Permission, type Reader, type ReadingRequest, type SourceInput, type SourceRef,
} from '../src/harness/knowledge/index.ts'

const scopeId = 'topic:export'
const ref = { scopeId, sourceId: 'manual', sourceRev: '1' }
const manual = {
  ...ref, title: '导出手册', text: '每批最多 500 行。', operationId: 'manual:add',
}
const all = { scopeId, query: '', limit: 64 }
function manager(t: TestContext, options: Partial<KnowledgeOptions> = {}) {
  const db = new SqliteStore()
  t.after(() => db.close())
  const config: KnowledgeOptions = { authorize: (_action, source) => source.scopeId === scopeId, ...options }
  return { kb: new KnowledgeManager(db, config), reopen: () => new KnowledgeManager(db, config) }
}

function extract(request: ReadingRequest) { return [{ quote: request.chapter.text }] }
const reader: Reader = { extract, reread: extract }

test('精读从入库时启动，标题定位、明确空章、数字、表注及缺失识别分开保存', async t => {
  const { kb } = manager(t)
  const status = await kb.submitSource({
    ...manual, text: '第1章 限制\n每批最多 500 行。\n第2章 版本\n仅适用于 V2。\n附录 A\n',
  })
  assert.equal(status.total, 3)
  assert.equal(status.checked, 3)
  assert.equal(status.complete, true)
  assert.equal(status.attempts, 7)
  assert.equal(kb.readEvidence({ ...ref, chapterId: 'ch2' }).text, '第2章 版本\n仅适用于 V2。\n')
  const chapters: Chapter[] = [
    { id: 'page:1', title: '表格', kind: 'table', text: 'A 50', header: '批量', notes: '仅后台适用' },
    { id: 'page:2', title: '图', kind: 'image' },
    { id: 'page:3', title: '说明', kind: 'text', text: '另见附录。', references: ['appendix'] },
  ]
  const partial = await kb.submitSource({ ...ref, sourceId: 'spreadsheet', operationId: 'sheet', title: '表格', chapters })
  assert.equal(partial.total, 3)
  assert.equal(partial.checked, 1)
  assert.equal(partial.complete, false)
  assert.match(partial.gaps.join(' '), /单位.*识别结果.*交叉引用/)
  assert.throws(() => kb.readEvidence({ ...partial, chapterId: 'page:2' }))
})

test('HX10 十章中第三章回读失败，断点续读不重做九章，也不给回读提供候选', async t => {
  let fail = true
  const calls: string[] = []
  const { kb, reopen } = manager(t, {
    parallelism: 3,
    reader: {
      extract(input) {
        calls.push('extract:' + input.chapter.id)
        return extract(input)
      },
      reread(input) {
        calls.push('reread:' + input.chapter.id)
        assert.equal('findings' in input, false)
        if (input.chapter.id === '3' && fail) throw new NotExecutedError()
        return input.chapter.id === '6' ? [] : extract(input)
      },
      crossCheck(input) {
        calls.push('cross')
        assert.equal(input.chapters.length, 10)
        return {}
      },
    },
  })
  const chapters = Array.from({ length: 10 }, (_, i) => ({ id: String(i + 1), title: '章节', text: '段落 ' + (i + 1) }))
  const input = { ...ref, chapters, operationId: 'read', title: '阅读清单' }
  const result = await kb.submitSource(input)
  assert.equal(result.checked, 9)
  assert.equal(result.complete, false)
  assert.equal(result.chapters[2].extracted, 1)
  assert.equal(calls.length, 20)
  assert.deepEqual(await kb.submitSource(input), result)
  assert.equal(calls.length, 20)
  fail = false
  const next = reopen()
  const finished = await next.resume(ref)
  assert.equal(finished.complete, true)
  assert.deepEqual(calls.slice(20), ['reread:3', 'cross'])
  await next.resume(ref)
  assert.equal(calls.length, 22)
  assert.equal((await next.lookup(all)).items.find(e => e.evidence[0].chapterId === '6')?.level, 3)
})

test('模型断流先核对回执，按请求号补入，不重复调用，重启与代次变化都受控', async t => {
  let calls = 0
  let writable = true
  const { kb, reopen } = manager(t, {
    canCommit: () => writable,
    reader: { ...reader, extract() { calls++; throw new Error('unknown') } },
  })
  const status = await kb.submitSource(manual)
  assert.equal(status.unsettled.length, 1)
  const id = status.unsettled[0].workId
  const second = reopen()
  await second.resume(ref)
  assert.equal(calls, 1)
  assert.equal(second.reconcileReading(ref, 'other', { outcome: 'not-executed' }), false)
  writable = false
  assert.throws(() => second.reconcileReading(ref, id, { outcome: 'not-executed' }), /资格/)
  writable = true
  const result = { outcome: 'received' as const, result: [{ quote: manual.text }] }
  assert.equal(second.reconcileReading(ref, id, result), true)
  assert.equal(second.reconcileReading(ref, id, result), false)
  assert.equal((await second.resume(ref)).complete, true)
  assert.equal(calls, 1)
})

test('跨章引用以同一修订为界，旧模型结果迟到不补新版，重复提交不得覆盖同一修订', async t => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const { kb } = manager(t, {
    reader: {
      ...reader,
      async extract(input) {
        if (input.source.sourceRev === '1') await pending
        return extract(input)
      },
    },
  })
  const first = kb.submitSource(manual)
  const repeated = await kb.submitSource(manual)
  assert.equal(repeated.unsettled.length, 1)
  await assert.rejects(kb.submitSource({ ...manual, operationId: 'another', text: '改写。' }), /不能覆盖/)
  const second = { ...manual, sourceRev: '2', text: '每批最多 300 行。', operationId: 'second' }
  await assert.rejects(kb.submitSource(second), /修订/)
  await kb.submitSource({ ...second, expectedSourceRev: '1' })
  release()
  await first
  assert.equal(kb.progress(second).complete, true)
  assert.equal(kb.readEvidence({ ...ref, chapterId: 'ch1' }).text, manual.text)
  const active = await kb.lookup(all)
  assert.deepEqual(active.items.map(e => e.text), [second.text])
  assert.equal((await kb.lookup({ ...all, ...ref })).items[0]?.historical, true)
})

test('无法定位的引文不发布，漏掉否定词或两次一致的推测只可作为线索', async t => {
  const { kb } = manager(t, {
    reader: {
      extract: () => [{ quote: '允许提交。' }, { quote: '不允许提交。', text: '可能影响速度。' }],
      reread: () => [{ quote: '允许提交。' }, { quote: '不允许提交。', text: '可能影响速度。' }],
    },
  })
  const bad = await kb.submitSource(manual)
  assert.equal(bad.checked, 0)
  assert.match(bad.gaps.join(' '), /校验/)
  const second = { ...manual, sourceId: '2', operationId: 'new', text: '不允许提交。' }
  await kb.submitSource(second)
  const { items } = await kb.lookup({ ...all, sourceId: '2' })
  assert.equal(items.length, 2)
  assert.ok(items.every(x => x.level === 3 && x.confidence === 'low'))
})

test('P22 同一版本冲突来源成组返回，相关性排名不能提高证据等级，其他版本不混入', async t => {
  const { kb } = manager(t)
  await kb.submitSource({ ...manual, version: '2', target: 'desktop' })
  await kb.submitSource({
    ...manual, version: '2', target: 'desktop', sourceId: 'appendix', title: '补充规范',
    operationId: 'alternative', text: '每批最多 1,000 行。',
  })
  await kb.submitSource({ ...manual, sourceRev: 'old', operationId: 'old', version: '1', target: 'desktop' })
  const query = { scopeId, query: '导出', target: 'desktop', version: '2', limit: 1 }
  const current = await kb.lookup(query)
  assert.equal(current.items.length, 2)
  assert.deepEqual(new Set(current.items.map(e => e.sourceId)), new Set(['manual', 'appendix']))
  for (const answer of current.items) {
    assert.equal(answer.confidence, 'low')
    assert.equal(answer.conflicts.length, 1)
    assert.equal(kb.readEvidence(answer.evidence[0]).text, answer.text)
    assert.throws(() => kb.readEvidence({ ...answer.evidence[0], start: 1 }))
  }
  const old = await kb.lookup({ ...query, version: '1' })
  assert.equal(old.items.length, 1)
  assert.equal(old.items[0].sourceRev, 'old')
  assert.equal(old.items[0].confidence, 'high')
  assert.deepEqual((await kb.lookup({ ...query, version: '3' })).items, [])
})

test('三级知识有独立证据链，升级保留历史，已否定的判断退出普通检索', async t => {
  const { kb } = manager(t, {
    verify(proposal, excerpts) {
      assert.deepEqual(excerpts, [manual.text])
      return {
        outcome: proposal.proofId === 'trial' ? 'verified' : 'refuted',
        method: '受控对照试验', traceId: proposal.proofId!, conditions: ['仅限本次测试环境'],
      }
    },
  })
  await kb.submitSource(manual)
  const source = (await kb.lookup(all)).items[0]
  assert.equal(source.level, 1)
  assert.equal(source.confidence, 'high')
  const calculated = kb.deriveBatches({ ...ref, entryId: source.entryId, operationId: 'math', count: 800 })
  assert.equal(calculated.level, 2)
  assert.match(calculated.text, /2 批/)
  const hypothesis = { ...ref, operationId: 'maybe', text: '分批可能增加耗时', evidence: [...source.evidence, ...source.evidence] }
  const first = kb.proposeEntry(hypothesis)
  assert.equal(first.evidence.length, 1)
  assert.equal(first.level, 3)
  assert.deepEqual(kb.proposeEntry(hypothesis), first)
  assert.equal((await kb.lookup(all)).items.find(i => i.level === 3)?.confidence, 'low')
  const promote = { ...hypothesis, entryId: first.entryId, expectedRevision: 1, operationId: 'check', proofId: 'trial' }
  const verified = kb.proposeEntry(promote)
  assert.equal(verified.level, 2)
  assert.equal(verified.revision, 2)
  assert.ok(verified.conditions.includes('仅限本次测试环境'))
  assert.throws(() => kb.proposeEntry({ ...promote, operationId: 'stale' }), /版本/)
  kb.proposeEntry({ ...promote, expectedRevision: 2, operationId: 'disprove', proofId: 'counter' })
  assert.equal(kb.history(ref, first.entryId).length, 3)
  assert.equal((await kb.lookup(all)).items.some(e => e.entryId === first.entryId), false)
})

test('P36 分页断点、换批、先撤权、后收旧页，只有完整清单会调整视图', async t => {
  const { kb, reopen } = manager(t)
  const books = [ref, { ...ref, sourceId: 'b' }, { ...ref, sourceId: 'c' }]
  for (const source of books) await kb.submitSource({ ...manual, ...source, operationId: 'add' + source.sourceId })
  const page = (revision: number, index: number, entries: SourceRef[]): CatalogPage =>
    ({ scopeId, batchId: 'batch:' + revision, revision, total: 3, index, entries })
  assert.equal(kb.syncPage(page(1, 1, [ref])), 'partial')
  const next = reopen()
  assert.equal(next.sources(scopeId).length, 3)
  const removed = { ...books[1], operationId: 'revoke', reason: 'revoked' as const }
  next.invalidate(removed)
  assert.equal((await next.lookup(all)).items.length, 2)
  assert.throws(() => next.readEvidence({ ...books[1], chapterId: 'ch1' }))
  assert.equal(next.syncPage(page(2, 1, [ref])), 'partial')
  assert.equal(next.syncPage(page(1, 2, [books[1]])), 'stale')
  assert.equal(next.syncPage(page(2, 3, [])), 'partial')
  assert.equal(next.sources(scopeId).length, 2)
  assert.equal(next.syncPage(page(2, 2, [books[1]])), 'complete')
  assert.deepEqual(next.sources(scopeId).map(s => s.sourceId), ['manual'])
  await assert.rejects(next.submitSource({ ...manual, ...books[1], operationId: 'reintroduce' }), /失效/)
  assert.equal(next.syncPage(page(3, 2, books)), 'partial')
  next.syncPage(page(3, 1, []))
  next.syncPage(page(3, 3, []))
  assert.equal(next.sources(scopeId).length, 2)
})

test('交接校验和、增量、旧备份回放及撤销屏障', async t => {
  const { kb } = manager(t)
  const next = manager(t).kb
  await kb.submitSource(manual)
  const handover = kb.exportState(scopeId)
  const tampered = structuredClone(handover)
  tampered.books[0].chapters[0].text = '替换正文'
  assert.throws(() => next.importState(tampered), /校验/)
  assert.deepEqual(next.sources(scopeId), [])
  next.importState(JSON.parse(JSON.stringify(handover)))
  assert.deepEqual(next.sources(scopeId), kb.sources(scopeId))
  assert.equal(next.readEvidence({ ...ref, chapterId: 'ch1' }).text, manual.text)
  kb.invalidate({ ...ref, operationId: 'gone', reason: 'deleted' })
  next.importState(kb.exportState(scopeId, handover.control.seq))
  assert.throws(() => next.importState(handover), /连续位置/)
  assert.deepEqual(next.sources(scopeId), [])
  assert.deepEqual((await next.lookup(all)).items, [])
})

test('读原文、保留和交给模型分别授权，模型等待时撤权不泄露结果', async t => {
  const denied = new Set<Permission>(['retain'])
  const { kb } = manager(t, {
    authorize: (action, source) => source.scopeId === scopeId && !denied.has(action),
    reader,
  })
  await assert.rejects(kb.submitSource(manual), /权限/)
  assert.deepEqual(kb.sources(scopeId), [])
  denied.clear()
  denied.add('model')
  const status = await kb.submitSource(manual)
  assert.equal(status.attempts, 0)
  assert.equal(status.complete, false)
  assert.match(status.gaps.join(' '), /未获准/)
  denied.clear()
  assert.equal((await kb.resume(ref)).complete, true)
  denied.add('evidence')
  assert.throws(() => kb.readEvidence({ ...ref, chapterId: 'ch1' }), /权限/)
  denied.add('read')
  assert.deepEqual(await kb.lookup(all), { items: [], gaps: [] })
  assert.deepEqual(kb.sources(scopeId), [])
  assert.throws(() => kb.exportState(scopeId))
  assert.deepEqual(await kb.lookup({ ...all, scopeId: 'other' }), { items: [], gaps: [] })
})

test('跨章节例外与缺口，关联引用不会因只取第一名而丢失', async t => {
  const { kb } = manager(t)
  const input: SourceInput = {
    ...ref, title: '容量', operationId: 'new',
    chapters: [
      { id: '18', title: '总则', text: '后台导出最多 5,000 行。', references: ['19'] },
      { id: '19', title: '脚注', kind: 'footnote', text: '桌面端最多 500 行。' },
    ],
  }
  assert.equal((await kb.submitSource(input)).complete, true)
  const { items } = await kb.lookup({ scopeId, query: '后台导出', limit: 1 })
  assert.equal(items.length, 2)
  assert.ok(items.every(e => e.related.length === 1))
})

test('适用时点、生效边界和过期不回退，按源版本显式读旧原文', async t => {
  let now = 100
  const { kb } = manager(t, { now: () => now })
  await kb.submitSource(manual)
  await kb.submitSource({
    ...manual, sourceRev: '2', expectedSourceRev: '1', operationId: 'rev',
    effectiveAt: 110, expiresAt: 120, text: '每批最多 100 行。',
  })
  assert.equal((await kb.lookup(all)).items[0].sourceRev, '1')
  now = 110
  assert.equal((await kb.lookup(all)).items[0].sourceRev, '2')
  const history = await kb.lookup({ ...all, history: true })
  assert.deepEqual(history.items.find(e => e.sourceRev === '2')?.conflicts, [])
  now = 120
  assert.deepEqual((await kb.lookup(all)).items, [])
  assert.equal(kb.readEvidence({ ...ref, chapterId: 'ch1' }).text, manual.text)
})

test('不同页码和同值的书写精度不构成冲突，真实限值冲突保留双方', async t => {
  const { kb } = manager(t)
  const input = { ...manual, text: '第 18 页。每批最多 500 行。第 19 页。每批最多 500.00 行。' }
  assert.equal((await kb.submitSource(input)).state, 'complete')
  const second = await kb.submitSource({
    ...input, sourceRev: '2', expectedSourceRev: '1', operationId: 'new', text: input.text + '每批最多 800 行。',
  })
  assert.equal(second.complete, true)
  assert.equal(second.state, 'conflict')
  assert.ok(second.conflicts.length >= 2)
})

test('长章分段带上下文，每次只提交预算内的步骤，同段结果不重算', async t => {
  const offsets: number[] = []
  const { kb, reopen } = manager(t, {
    maxFragmentChars: 9,
    maxStagesPerBatch: 2,
    reader: {
      ...reader,
      extract(input) {
        offsets.push(input.start)
        if (input.start > 0) assert.ok(input.before)
        return extract(input)
      },
    },
  })
  let status = await kb.submitSource({ ...manual, text: '一二三四五六七八。甲乙丙丁戊己庚辛。最后一行。' })
  for (let retries = 0; retries < 5 && !status.complete; retries++) status = await reopen().resume(ref)
  assert.equal(status.complete, true)
  assert.deepEqual(offsets, [0, 9, 18])
  assert.equal(status.attempts, 7)
})

test('知识岗位通过模型服务完成独立提炼、回读与总核，错误输出不当作原文', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const seen: string[] = []
  let malformed = true
  const models = new ModelManager(store, {
    simulate(req) {
      seen.push(req.purpose!)
      assert.equal(req.messages.length, 2)
      assert.equal(req.outputFormat, 'json')
      assert.equal(req.tools, undefined)
      assert.equal(req.messages[0].role, 'system')
      const raw = JSON.parse(req.messages[1].content)
      if (req.purpose === 'knowledge.crossCheck') {
        assert.equal(raw.entries[0].level, 1)
        return JSON.stringify({ links: [], gaps: [] })
      }
      assert.equal(raw.findings, undefined)
      if (malformed) return 'invalid'
      return JSON.stringify([{ quote: raw.chapter.text }])
    },
  })
  const kb = new KnowledgeManager(store, {
    authorize: () => true,
    reader: createKnowledgeReader({
      actorId: 'review', selectModel: () => ({ model: 'review', provider: 'deterministic' }),
      complete: request => models.complete(request), authorize: () => true,
    }),
  })
  const first = await kb.submitSource(manual)
  assert.equal(first.complete, false)
  assert.equal(first.unsettled.length, 0)
  assert.match(first.gaps.join(' '), /校验/)
  malformed = false
  assert.equal((await kb.resume(ref)).complete, true)
  assert.deepEqual(seen, ['knowledge.extract', 'knowledge.extract', 'knowledge.reread', 'knowledge.crossCheck'])
})

test('交接传递撤销后继的版本屏障，拒绝其他数据域同位置增量', async t => {
  const { kb } = manager(t)
  await kb.submitSource(manual)
  const revision = { ...manual, sourceRev: '2', operationId: 'next', expectedSourceRev: '1', text: '每批最多 100 行。' }
  await kb.submitSource(revision)
  kb.invalidate({ ...revision, operationId: 'revoke', reason: 'revoked' })
  const next = manager(t).kb
  const state = kb.exportState(scopeId)
  next.importState(state)
  next.importState(state)
  assert.equal(next.sources(scopeId).length, 1)
  assert.deepEqual((await next.lookup(all)).items, [])
  assert.equal(next.readEvidence({ ...ref, chapterId: 'ch1' }).text, manual.text)
  const unrelated = manager(t).kb
  await unrelated.submitSource(manual)
  await unrelated.submitSource(revision)
  unrelated.invalidate({ ...revision, operationId: 'revoke', reason: 'revoked' })
  assert.throws(() => next.importState(unrelated.exportState(scopeId, state.control.seq)), /来源/)
})

test('引用外部来源的假设随证据撤销，不能从旧投影、历史或导出恢复', async t => {
  const { kb } = manager(t)
  await kb.submitSource(manual)
  const other = { ...manual, sourceId: 'time', operationId: 'time', text: '本次耗时 3 分钟。' }
  await kb.submitSource(other)
  const { items } = await kb.lookup(all)
  const proposed = kb.proposeEntry({
    ...ref, text: '耗时可能受分批影响', operationId: 'suggest', evidence: items.flatMap(e => e.evidence),
  })
  const next = manager(t).kb
  const state = kb.exportState(scopeId)
  next.importState(state)
  kb.invalidate({ ...other, operationId: 'deactivate', reason: 'revoked' })
  next.importState(kb.exportState(scopeId, state.control.seq))
  for (const instance of [kb, next]) {
    assert.equal(instance.history(ref, proposed.entryId).length, 0)
    assert.equal(JSON.stringify(instance.exportState(scopeId)).includes(proposed.text), false)
    assert.deepEqual((await instance.lookup(all)).items.map(e => e.text), [manual.text])
  }
})

test('查询时重新核对权限，已撤权资料不出现在结果和计数中，语义退化单独说明', async t => {
  let allowed = true
  let remove = false
  const { kb } = manager(t, {
    authorize: () => allowed,
    embed: () => {
      if (remove) allowed = false
      throw new Error('编码服务模拟断开')
    },
  })
  await kb.submitSource(manual)
  const question = { scopeId, query: '导出' }
  const first = await kb.lookup(question)
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0].confidence, 'high')
  assert.match(first.gaps.join(' '), /语义检索不可用/)
  remove = true
  assert.deepEqual(await kb.lookup(question), { items: [], gaps: [] })
})

test('已核实的推论遇到新反证需要同时附两份原始依据，提示词中保留限定', async t => {
  const { kb } = manager(t)
  await kb.submitSource(manual)
  const original = (await kb.lookup(all)).items[0]
  const derived = kb.deriveBatches({ ...ref, count: 800, operationId: 'derive', entryId: original.entryId })
  await kb.submitSource({ ...manual, sourceId: 'contrary', operationId: 'new', text: '每批最多 600 行。' })
  const hits = await kb.lookup({ ...all, query: '800', limit: 1 })
  assert.equal(hits.items.length, 3)
  const answer = hits.items.find(e => e.entryId === derived.entryId)!
  assert.equal(answer.confidence, 'low')
  assert.equal(answer.level, 2)
  assert.match(formatKnowledgeItem(answer), /导出手册.*2级，置信度低.*2 批.*500 行.*矛盾/)
})

test('本机授权语义匹配有效，查询向量生成时撤权就不再交出正文', async t => {
  let withdraw = false
  let visible = true
  const sent: string[] = []
  const { kb } = manager(t, {
    authorize: () => visible,
    embed(text) {
      sent.push(text)
      if (withdraw) visible = false
      return [0, 1]
    },
  })
  await kb.submitSource(manual)
  const query = { scopeId, query: 'capacity' }
  assert.equal((await kb.lookup(query)).items.length, 1)
  sent.length = 0
  withdraw = true
  assert.deepEqual(await kb.lookup(query), { items: [], gaps: [] })
  assert.deepEqual(sent, ['capacity'])
})

test('来源被撤销后模型结果迟到，不能恢复正文、索引或工作', async t => {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const { kb } = manager(t, {
    reader: { ...reader, async extract(input) {
      await wait
      return extract(input)
    } },
  })
  const reading = kb.submitSource(manual)
  const workId = kb.progress(ref).unsettled[0].workId
  kb.invalidate({ ...ref, operationId: 'revoke', reason: 'revoked' })
  release()
  await assert.rejects(reading, /不可用/)
  assert.throws(() => kb.reconcileReading(ref, workId, { outcome: 'not-executed' }))
  assert.deepEqual(await kb.lookup(all), { items: [], gaps: [] })
  assert.equal(JSON.stringify(kb.exportState(scopeId)).includes(manual.text), false)
})

test('跨 256 行事务上限的阅读清单按段保存，撤权后分批清理', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const domain = new DomainStore(db, scopeId, 'knowledge', 1)
  const kb = new KnowledgeManager(domain, { authorize: () => true })
  const chapters = Array.from({ length: 300 }, (_, i) => ({
    id: 'section' + i, title: '章' + i, text: '原句。第 ' + i + ' 条。',
  }))
  const progress = await kb.submitSource({ ...ref, chapters, operationId: 'large', title: '长资料' })
  assert.equal(progress.checked, 300)
  assert.equal(progress.attempts, 601)
  kb.invalidate({ ...ref, operationId: 'deactivate', reason: 'deleted' })
  assert.deepEqual(kb.sources(scopeId), [])
  assert.equal(JSON.stringify(kb.exportState(scopeId)).includes('原句'), false)
})
