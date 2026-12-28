import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmdirSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  indexText, loadWordVectors, RagIndex, rankHybrid, type LocalEncoder, type RagOptions,
  type RagPage, type RagQuery, type RagRecord,
} from '../src/harness/rag/index.ts'
import { TopScores } from '../src/harness/rag/rank.ts'

const q = (query = '周报', fields: Partial<RagQuery> = {}): RagQuery => ({
  query, scopeIds: ['project'], purpose: 'draft', subjectId: 'writer', ...fields,
})
const doc = (id: string, text: string, fields: Partial<RagRecord> = {}): RagRecord =>
  ({ id, text, scopeId: 'project', revision: 1, ...fields })

function setup(t: TestContext, fields: Partial<RagOptions> = {}) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const options = { owner: 'memory', authorize: () => true, ...fields }
  const rag = new RagIndex(store, options)
  return { rag, store, options }
}

function encoder(embed: LocalEncoder['embed']): LocalEncoder {
  return { id: 'two-dimensional-fixture/1', dimensions: 2, allow: () => true, embed }
}

test('Q13: Han unigrams preserve single-character recall, identifiers and negation', () => {
  const terms = indexText('今天不需要签章，禁止验收 ＲＥＱ－２１.４').counts
  assert.equal(terms['w:天不'], undefined)
  assert.equal(terms['w:禁止'], 1)
  assert.equal(terms['c:章'], 1)
  assert.equal(terms['i:req-21.4'], 1)
  const items = [doc('a', '公章'), doc('b', '含税'), doc('c', '设备验收'), doc('d', '不予验收')]
  assert.equal(rankHybrid(items, '合同要盖什么章')[0]?.id, 'a')
  assert.equal(rankHybrid(items, '怎么算税')[0]?.id, 'b')
  assert.deepEqual(rankHybrid(items, '验收').map(hit => hit.id).sort(), ['c', 'd'])
  assert.equal(rankHybrid([doc('a', 'req 21.4'), doc('z', 'REQ-21.4')], 'req-21.4')[0]?.id, 'z')
  assert.equal(indexText('协同审批', ['同审']).counts['w:同审'], 1)
  assert.deepEqual(rankHybrid(items, 'weekend'), [])
})

test('authorized lists fuse BM25 and cosine by rank, never by raw similarity', () => {
  const items = [
    { id: 'a', text: '验证码', vector: [0.8, 0.6] },
    { id: 'b', text: '动态口令的有效期', vector: [1, 0] },
    { id: 'c', text: '测试验证码的全部步骤', vector: [0, 1] },
  ]
  const result = rankHybrid(items, '验证码', { queryVector: [1, 0] })
  assert.deepEqual(result.map(hit => hit.id), ['a', 'b', 'c'])
  assert.equal(result[0].score, 1 / 61 + 1 / 62)
  assert.equal(result[1].bm25, 0)
  assert.equal(result[1].cosine, 1)
  assert.equal(result[2].cosine, 0)
  assert.deepEqual(rankHybrid([...items, items[0]], '验证码', { queryVector: [1, 0] }), result)
  assert.throws(() => rankHybrid([...items, { ...items[0], text: '其他版本' }], '验证码'), /Conflicting/)
  assert.deepEqual(rankHybrid([...items].reverse(), '', { limit: 2 }).map(x => x.id), ['a', 'b'])
  assert.deepEqual(rankHybrid(items, '验证码', { limit: 0 }), [])
  assert.throws(() => rankHybrid(items, '验证码', { limit: -1 }), RangeError)
})

test('offline retrieval is deterministic, strict encoders distinguish failures and compatible vectors', () => {
  const items = [doc('b', '周报'), doc('a', '周报')]
  const baseline = rankHybrid(items, '周报')
  assert.deepEqual(baseline.map(r => r.id), ['a', 'b'])
  for (const embed of [
    () => { throw new Error('private provider diagnostic') },
    () => [NaN], () => [0], () => [] as number[],
  ]) {
    assert.deepEqual(rankHybrid(items, '周报', { embed }), baseline)
    assert.throws(() => rankHybrid(items, '周报', { embed, strictVector: true }), /Query vector unavailable/)
  }
  assert.throws(() => rankHybrid(items, '周报', {
    queryVector: [1, 2, 3], embed: () => [3, 1], strictVector: true,
  }), /Document vector unavailable/)
  assert.equal(rankHybrid(items, 'weekly', { embed: () => [Number.MAX_VALUE, 0] })[0].cosine, 1)
})

test('bounded scoring keeps the exact best candidates with stable tie breaking', () => {
  const scores = new TopScores(17)
  const all: [string, number][] = []
  for (let i = 0; i < 2000; i++) {
    const value: [string, number] = ['d' + (2000 - i), i * 31 % 43]
    all.push(value)
    scores.add(...value)
  }
  all.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  assert.deepEqual(scores.sorted(), all.slice(0, 17))
})

test('HX20: unauthorized records cannot change results, scores, fingerprint, gaps or model input', t => {
  const seen: string[] = []
  const { rag, store, options } = setup(t, {
    authorize: (ctx, row) => !row.id.startsWith('private') && ctx.purpose === 'draft'
      && ctx.subjectId === 'writer' && !ctx.audience?.includes('external'),
    encoder: encoder(text => { seen.push(text); return [1, 0] }),
    window: 1,
  })
  const query = q('周报', {limit: 1})
  rag.upsert(doc('visible', '周报的限制'))
  const before = rag.search(query)
  assert.equal(before.hits[0].id, 'visible')
  assert.deepEqual(before.gaps, [])
  store.transaction(() => {
    for (let i = 0; i < 300; i++) rag.upsert(doc('private' + i, '周报', { pendingReview: true }))
    rag.upsert(doc('wrong-scope', '周报', { scopeId: 'other' }))
  })
  assert.deepEqual(rag.search(query), before)
  assert.deepEqual(seen, ['周报', '周报的限制', '周报'])
  assert.deepEqual(rag.search(q('周报', { audience: ['external'] })).hits, [])
  assert.deepEqual(rag.search(q('周报', { purpose: 'publish' })).hits, [])
  assert.deepEqual(new RagIndex(store, { ...options, owner: 'knowledge' }).search(query).hits, [])
  assert.deepEqual(new RagIndex(store, { ...options, authorize() { throw Error('missing policy') } })
    .search(query).hits, [])
})

test('P36/HX19: stop after page one, revoke, restart, reject late pages in three providers', t => {
  const { store, options } = setup(t)
  for (const owner of ['memory', 'knowledge', 'tools']) {
    const current = new RagIndex(store, { ...options, owner })
    const all = [doc('one', '周报一'), doc('two', '周报二'), doc('three', '周报三')]
    const page = (batch: number, n: number): RagPage => ({
      scopeId: 'project', batch, pages: 3, page: n, full: true, records: [all[n - 1]],
    })
    all.forEach(record => current.upsert(record))
    assert.equal(current.applyPage(page(1, 1)), 'applied')
    assert.equal(current.applyPage(page(1, 1)), 'duplicate')
    assert.equal(current.applyPage(page(1, 3)), 'missing-page')
    assert.equal(current.search(q()).hits.length, 3)
    assert.ok(current.search(q()).gaps.includes('listing-partial'))
    current.revoke('two', 1)
    const next = new RagIndex(store, { ...options, owner })
    assert.deepEqual(next.search(q('')).hits.map(x => x.id), ['one', 'three'])
    assert.equal(next.applyPage(page(2, 1)), 'applied')
    assert.equal(next.applyPage(page(1, 2)), 'stale')
    assert.equal(next.applyPage({ ...page(2, 2), records: [doc('two', '周报二', { revision: 2 })] }), 'applied')
    assert.equal(next.applyPage(page(2, 3)), 'complete')
    assert.equal(next.applyPage(page(2, 3)), 'duplicate')
    const result = next.search(q(''))
    assert.deepEqual(result.gaps, [])
    assert.deepEqual(result.hits.map(x => x.id), ['one', 'three'])
    assert.equal(next.reinstate(doc('two', '周报', { revision: 2 })), true)
    assert.equal(next.remove('two', 2), true)
    assert.equal(next.reinstate(doc('two', '旧备份', { revision: 3 })), false)
    assert.equal(next.search(q('')).hits.length, 2)
  }
})

test('complete authoritative lists retire omissions without deleting later edits or unrelated scopes', t => {
  const { rag, store } = setup(t)
  store.transaction(() => {
    for (let i = 0; i < 570; i++) rag.upsert(doc(String(i), '初稿'), { defer: true })
    rag.upsert(doc('out', '另一项目', {scopeId: 'other'}))
  })
  const first: RagPage = { scopeId: 'project', batch: 1, page: 1, pages: 1, full: false, records: [] }
  rag.applyPage(first)
  assert.equal(rag.search(q('', {limit: 600})).hits.length, 570)
  const batch = { ...first, batch: 2, pages: 2, full: true, records: [doc('0', '初稿')] }
  rag.applyPage(batch)
  rag.upsert(doc('9', '同一批次开始后的编辑', {revision: 2}))
  assert.throws(() => rag.applyPage({ ...batch, records: [] }), /Listing page changed/)
  assert.throws(() => rag.applyPage({ ...batch, page: 2, records: [
    doc('new', '未提交'), doc('wrong', '错误范围', { scopeId: 'other' }),
  ] }), /scope mismatch/)
  assert.equal(rag.search(q('', {limit: 600})).hits.length, 570)
  assert.equal(rag.applyPage({ ...batch, page: 2, records: [] }), 'complete')
  assert.deepEqual(rag.search(q('')).hits.map(x => x.id), ['0', '9'])
  assert.equal(rag.search(q('', {scopeIds: ['other']})).hits[0].id, 'out')
  assert.equal(rag.upsert(doc('2', '迟到')), false)
  assert.throws(() => rag.applyPage({ ...first, batch: 3, records: [doc('2', '冒充初稿')] }),
    /Conflicting content/)
  assert.equal(rag.applyPage({ ...first, batch: 3, records: [doc('2', '初稿')] }), 'complete')
  assert.deepEqual(rag.search(q('')).hits.map(x => x.id), ['0', '2', '9'])
})

test('Q13/M15: pending indexes never hide effective exceptions, revocations or live coverage gaps', t => {
  let now = 100
  const { rag } = setup(t, { clock: () => now })
  const query = q('周报', {limit: 1})
  rag.upsert(doc('rule', '周报一页', { constraintKey: 'length' }))
  const original = rag.search(query)
  rag.upsert(doc('new', '财务附表不限', {
    constraintKey: 'length', validFrom: 110, validUntil: 120,
  }), { defer: true })
  assert.deepEqual(rag.search(query), original)
  now = 110
  assert.equal(rag.isCurrent(query, original.snapshot), false)
  assert.deepEqual(rag.search(query).hits.map(item => item.id), ['rule', 'new'])
  assert.deepEqual(rag.search(q('unmatched', { constraintKeys: ['length'] })).hits.map(x => x.id), ['new', 'rule'])
  now = 120
  assert.deepEqual(rag.search(query), original)
  rag.upsert(doc('unclassified', '待核定', {pendingReview: true}), {defer: true})
  assert.ok(rag.search(query).gaps.includes('review-pending'))
  rag.revoke('unclassified', 1)
  assert.deepEqual(rag.search(query), original)
  rag.upsert(doc('rule', '财务列三项', { revision: 2 }), {defer: true})
  assert.deepEqual(rag.search(query).hits, [])
  assert.equal(rag.search(q('财务')).hits[0].revision, 2)
})

test('related evidence closes in both directions without exposing inaccessible targets', t => {
  const { rag } = setup(t, { authorize: (_, ref) => ref.id !== 'secret' })
  rag.upsert(doc('base', '周报限制', { links: [{ id: 'secret', kind: 'exception', required: true }] }))
  rag.upsert(doc('exception', '工作日适用', { links: [
    { id: 'base', revision: 1, kind: 'exception' }, { id: 'other', kind: 'conflict' },
  ] }))
  rag.upsert(doc('other', '周末也可以', { links: [{ id: 'exception', kind: 'restriction' }] }))
  const before = rag.search(q('周报', {limit: 1}))
  assert.deepEqual(before.hits.map(x => x.id), ['base', 'exception', 'other'])
  assert.ok(before.gaps.includes('conditions-unresolved'))
  rag.upsert(doc('secret', '不公开的条件', {pendingReview: true}))
  assert.deepEqual(rag.search(q('周报', {limit: 1})), before)
  assert.doesNotMatch(JSON.stringify(before), /secret|不公开/)
})

test('derived excerpts require exact transitive sources, no circular proof or stale recovery', t => {
  const { rag } = setup(t)
  const requires = (id: string) => [{ id, revision: 1 }]
  rag.upsert(doc('primary', '周报原文'))
  rag.upsert(doc('second', '周报摘要', { requires: requires('primary') }))
  rag.upsert(doc('third', '周报结论', { requires: requires('second') }))
  rag.upsert(doc('circle', '周报循环', { requires: requires('circle') }))
  assert.equal(rag.search(q()).hits.length, 3)
  rag.upsert(doc('primary', '周报新版', {revision: 2}))
  assert.deepEqual(rag.search(q()).hits.map(x => x.id), ['primary'])
  assert.equal(rag.upsert(doc('primary', '迟到旧版')), false)
  assert.throws(() => rag.upsert(doc('primary', '不同内容', {revision: 2})), /Conflicting content/)
  rag.remove('primary', 2)
  assert.deepEqual(rag.search(q()).hits, [])
})

test('embedding failure falls back to BM25, cache binds model version and read rights', t => {
  const inputs: string[] = []
  let outage = true
  const model = encoder(text => {
    if (outage) throw Error('diagnostic-secret')
    inputs.push(text)
    return text.includes('汇率') ? [0, 1] : [1, 0]
  })
  const { rag, options, store } = setup(t, { encoder: model })
  rag.upsert(doc('a', '验证码'))
  rag.upsert(doc('b', '汇率'))
  const fallback = rag.search(q('验证码'))
  assert.equal(fallback.vector, 'unavailable')
  assert.equal(fallback.keyword, 'ready')
  assert.deepEqual(fallback.hits.map(h => h.id), ['a'])
  assert.doesNotMatch(JSON.stringify(fallback), /secret/)
  outage = false
  const query = q('动态口令')
  assert.equal(rag.search(query).hits[0].id, 'a')
  assert.equal(rag.search(query).hits[0].bm25, 0)
  assert.deepEqual(inputs, ['动态口令', '验证码', '汇率', '动态口令'])
  model.allow = (_, ref) => ref?.id !== 'a'
  assert.deepEqual(rag.search(query).hits, [])
  assert.equal(rag.search(query).vector, 'partial')
  const replacement = new RagIndex(store, {
    ...options, encoder: { ...encoder(() => [1, 0, 1]), dimensions: 3 },
    keywordEnabled: () => false,
  })
  assert.equal(replacement.search(query).hits.length, 2)
  const unavailable = new RagIndex(store, { ...options, encoder: undefined, keywordEnabled: () => false })
  assert.deepEqual(unavailable.search(query).hits, [])
  assert.deepEqual(unavailable.search(q('a')).hits.map(h => h.reason), ['direct'])
  assert.equal(unavailable.search(q('')).hits.length, 2)
})

test('a mid-query grant change cannot release the earlier ranking or encode a newly denied row', t => {
  const sent: string[] = []
  let revoked = false
  const { rag } = setup(t, {
    authorize: (_, ref) => !(revoked && ref.id === 'a'),
    encoder: encoder(text => {
      revoked = true
      sent.push(text)
      return [1, 0]
    }),
  })
  rag.upsert(doc('a', '不可再读'))
  rag.upsert(doc('b', '可用'))
  assert.deepEqual(rag.search(q()).hits.map(x => x.id), ['b'])
  assert.ok(!sent.includes('不可再读'))
})

test('separate excerpts from one location count once, identical text from distinct sources remains', t => {
  const { rag } = setup(t)
  rag.upsert(doc('a', '周报', {source: 'file', position: 'p1'}))
  rag.upsert(doc('b', '周报', {source: 'file', position: 'p1'}))
  rag.upsert(doc('c', '周报', {source: 'second', position: 'p1'}))
  assert.deepEqual(rag.search(q()).hits.map(h => h.id), ['a', 'c'])
})

test('local word2vec table supports known synonyms without lexical overlap, OOV falls back', t => {
  const fixture = '4 2\r\n验证码 1 0\r\n动态口令 0.99 0.01\r\n递送 0 1\r\nOTP 1 0\r\n'
  const local = loadWordVectors(fixture, () => true)
  const { rag } = setup(t, {encoder: local})
  rag.upsert(doc('a', '验证码有效期'))
  rag.upsert(doc('b', '递送'))
  const result = rag.search(q('动态口令时限', { limit: 1 }))
  assert.equal(result.hits[0].id, 'a')
  assert.equal(result.hits[0].bm25, 0)
  assert.ok(result.hits[0].cosine > 0.99)
  assert.deepEqual(local.embed('ＯＴＰ'), [1, 0])
  assert.equal(rankHybrid([doc('a', '验证码')], '动态口令', {embed: local.embed})[0].id, 'a')
  assert.deepEqual(local.embed('天气'), [])
  rag.upsert(doc('c', '天气预报'))
  assert.equal(rag.search(q('天气')).hits[0].id, 'c')
  assert.equal(rag.search(q('天气')).vector, 'unavailable')
  for (const invalid of ['text', '0 2', '1 2\nx 1', '1 2\nx 0 0', '2 1\nX 1\nx 2']) {
    assert.throws(() => loadWordVectors(invalid, () => true), TypeError)
  }
})

test('catalogue cursors are bound to subject, audience, provider and live grants', t => {
  let authorized = true
  const { rag, options, store } = setup(t, { authorize: (_, ref) => authorized || ref.id !== 'a' })
  const other = new RagIndex(store, { ...options, owner: 'tools' })
  for (const index of [rag, other]) {
    for (const name of ['c', 'a', 'b']) index.upsert(doc(name, 'text'))
  }
  const browse = q('', { limit: 1 })
  const first = rag.search(browse)
  assert.equal(first.hits[0].id, 'a')
  assert.ok(first.next)
  const second = rag.search(browse, first.next)
  assert.equal(second.hits[0].id, 'b')
  const third = rag.search(browse, second.next)
  assert.equal(third.hits[0].id, 'c')
  assert.equal(third.next, undefined)
  assert.deepEqual(other.search(browse, first.next).gaps, ['changed'])
  assert.deepEqual(rag.search({ ...browse, audience: ['guest'] }, first.next).gaps, ['changed'])
  authorized = false
  assert.deepEqual(rag.search(browse, first.next).hits, [])
  assert.equal(rag.search(browse).hits[0].id, 'b')
})

test('source revoked inside a query cannot be encoded via a permitted derived record', t => {
  let deny = false
  const inputs: string[] = []
  const { rag } = setup(t, {
    authorize: (_, ref) => !(deny && ref.id === 'raw'),
    encoder: encoder(text => {
      deny = true
      inputs.push(text)
      return [1, 0]
    }),
  })
  rag.upsert(doc('raw', '秘密原文'))
  rag.upsert(doc('summary', '机密摘要', {requires: [{ id: 'raw', revision: 1 }]}))
  assert.deepEqual(rag.search(q()).hits, [])
  assert.deepEqual(inputs, ['周报'])
})

test('disk reopen preserves page progress and revocation, cold reads work in immutable snapshots', t => {
  const directory = mkdtempSync(join(tmpdir(), 'maxfo-rag-'))
  const file = join(directory, 'catalog.sqlite')
  let store = new SqliteStore(file)
  t.after(() => {
    store.close()
    for (const path of [file, file + '-wal', file + '-shm']) if (existsSync(path)) unlinkSync(path)
    rmdirSync(directory)
  })
  const options = { owner: 'experience', authorize: () => true, encoder: encoder(() => [1, 0]) }
  const before = new RagIndex(store, options)
  before.upsert(doc('a', '旧记录'))
  const page = { scopeId: 'project', batch: 1, page: 1, pages: 2, full: true, records: [doc('b', '周报')] }
  before.applyPage(page)
  before.revoke('a', 1)
  store.close()
  store = new SqliteStore(file)
  const after = new RagIndex(store, options)
  assert.equal(after.applyPage(page), 'duplicate')
  assert.equal(after.applyPage({ ...page, page: 2, records: [doc('a', '旧记录')] }), 'complete')
  const result = store.readTransaction(() => after.search(q()))
  assert.deepEqual(result.hits.map(hit => hit.id), ['b'])
  assert.deepEqual(result.gaps, [])
  assert.deepEqual(after.search(q()), result)
})

// Import a fresh host instance to test startup settings without touching a user's
// configured vector file or substituting an artificial encoder for the host.
async function hostEmbeddings(file?: string) {
  const prior = process.env.MAXFO_VECTORS_FILE
  try {
    if (file === undefined) delete process.env.MAXFO_VECTORS_FILE
    else process.env.MAXFO_VECTORS_FILE = file
    const path = new URL('../src/host/embeddings.ts?' + randomUUID(), import.meta.url)
    const host: typeof import('../src/host/embeddings.ts') = await import(path.href)
    host.embeddingInfo()
    return host
  } finally {
    if (prior === undefined) delete process.env.MAXFO_VECTORS_FILE
    else process.env.MAXFO_VECTORS_FILE = prior
  }
}

test('host defaults to an explicit bilingual lexicon, keeps numeric places and handles OOV records', async () => {
  const {embed, embeddingInfo} = await hostEmbeddings()
  const info = embeddingInfo()
  assert.equal(info.kind, 'builtin')
  assert.match(info.label, /词表/)
  assert.ok(info.words > 300 && Object.isFrozen(info))
  for (const [chinese, english] of [
    ['计划', 'planning'], ['起草', 'write'], ['业绩', 'sales'], ['收入', 'revenue'],
    ['核对', 'review'], ['交付', 'delivery'], ['五', '5'], ['七', 'seven'],
    ['１２３４', '1234'], ['十', '10'], ['百', '100'],
  ]) {
    assert.equal(embed(chinese).length, info.dimensions)
    assert.deepEqual(embed(chinese), embed(english))
  }
  assert.notDeepEqual(embed('12'), embed('21'))
  assert.deepEqual(embed('unlisted_token_xyz'), [])
  const items = [doc('a', '周报'), doc('b', 'xyzzy'), doc('c', '验收'), doc('d', '写作')]
  for (const [query, id] of [['weekly report', 'a'], ['acceptance', 'c'], ['draft', 'd']]) {
    const [best] = rankHybrid(items, query, { embed, strictVector: true })
    assert.equal(best.id, id)
    assert.equal(best.bm25, 0)
    assert.ok(best.cosine > 0.6)
  }
  assert.equal(rankHybrid([doc('a', 'readFile')], '读取文件', { embed })[0].id, 'a')
})

test('local word vector file replaces the bundled lexicon and stays pinned until process restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-table-'))
  const path = join(dir, 'vectors.vec')
  t.after(() => {
    if (existsSync(path)) unlinkSync(path)
    rmdirSync(dir)
  })
  writeFileSync(path, '\ufeff3 2\r\n译稿 1 0\r\ntranslate 1e-2 0\r\n预算 0 1\r\n')
  const first = await hostEmbeddings(path)
  const info = first.embeddingInfo()
  assert.equal(info.kind, 'file')
  assert.equal(info.dimensions, 2)
  assert.equal(info.words, 3)
  assert.deepEqual(first.embed('translate'), [1, 0])
  assert.deepEqual(first.embed('销售'), [])
  assert.equal(rankHybrid([doc('a', '译稿')], 'translate', { embed: first.embed })[0].cosine, 1)
  writeFileSync(path, '1 2\ntranslate 0 1\n')
  assert.deepEqual(first.embed('translate'), [1, 0])
  const second = await hostEmbeddings(path)
  assert.notEqual(second.embeddingInfo().id, info.id)
  assert.deepEqual(second.embed('translate'), [0, 1])
  assert.ok(!JSON.stringify(second.embeddingInfo()).includes(dir))
  // A host-supplied table need not match the bundled vocabulary size or dimensions.
  writeFileSync(path, '10000 3\n' +
    Array.from({length: 10000}, (_, n) => 'term' + n + ' 0 0 1').join('\n'))
  const large = await hostEmbeddings(path)
  assert.equal(large.embeddingInfo().words, 10000)
  assert.deepEqual(large.embed('term9999'), [0, 0, 1])
})

test('invalid or oversized local configuration leaves BM25 online with no silent vocabulary swap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maxfo-rejected-'))
  const path = join(dir, 'private-name.vec')
  t.after(() => {
    if (existsSync(path)) unlinkSync(path)
    rmdirSync(dir)
  })
  const check = async (input: string) => {
    const { embed, embeddingInfo } = await hostEmbeddings(input)
    const info = embeddingInfo()
    assert.equal(info.kind, 'unavailable')
    assert.ok(info.warning)
    assert.doesNotMatch(JSON.stringify(info), /private-name|hidden-word|maxfo-rejected/)
    assert.deepEqual(embed('销售'), [])
    assert.equal(rankHybrid([doc('a', '销售')], '销售', { embed })[0].id, 'a')
  }
  await check(path)
  await check(dir)
  await check('file:///private-name.vec')
  for (const input of [
    '500001 1\nhidden-word 1', '1 4097\nhidden-word 0', '2 1\nX 1\nx 2',
    '1 2\nhidden-word 0x1 2', '1 2\nhidden-word NaN 2', '1 2\nhidden-word 0 0',
    '1 1\nhidden-word 1 2', '1 1\n' + 'x'.repeat(400) + ' 1',
    Buffer.from([0x31, 0x20, 0x31, 0x0A, 0xFF, 0x20, 0x31]),
  ]) {
    writeFileSync(path, input)
    await check(path)
  }
  truncateSync(path, 64 * 1024 * 1024 + 1)
  const oversized = await hostEmbeddings(path)
  assert.match(oversized.embeddingInfo().warning ?? '', /64 MiB/)
})
