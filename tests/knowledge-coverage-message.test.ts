import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { extractiveReader } from '../src/harness/knowledge/reading.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ref = { scopeId: 'reader', sourceId: 'export', sourceRev: '1' }
const limit = '每批最多 80 行。'
const gap = '需补查回执保留期的适用范围。'
const lookup = { scopeId: ref.scopeId, query: '' }
const missing = '缺少经核对的每批行数上限'
const request = (entryId: string) => ({ ...ref, entryId, operationId: 'calculate', count: 251 })

async function manual(t: TestContext, options: { gaps?: string[]; skipLimit?: boolean; expiresAt?: number } = {}) {
  const db = new SqliteStore()
  t.after(() => db.close())
  const kb = new KnowledgeManager(db, {
    authorize: (_, source) => source.scopeId === ref.scopeId,
    now: () => 100,
    reader: {
      ...extractiveReader,
      async reread(input) {
        const rows = await extractiveReader.reread(input)
        return options.skipLimit ? rows.filter(row => row.quote !== limit) : rows
      },
      crossCheck: () => ({ gaps: options.gaps ?? [] }),
    },
  })
  const coverage = await kb.submitSource({
    ...ref, operationId: 'add', title: '导出手册', expiresAt: options.expiresAt,
    text: limit + '\n回执保留期为 14 天。',
  })
  const { items } = await kb.lookup({ ...lookup, history: true })
  const row = items.find(item => item.text === limit)!
  assert.equal(kb.readEvidence(row.evidence[0]).text, limit)
  return { kb, coverage, row, items }
}

test('已核对每批上限但全文仍需补查，拒绝登记批数并说明资料的核对进度', async t => {
  const { kb, coverage, row } = await manual(t, { gaps: [gap] })
  assert.equal(row.level, 1)
  assert.equal(coverage.checked, coverage.total)
  assert.equal(coverage.complete, false)
  assert.deepEqual(coverage.gaps, [gap])
  let message = ''
  assert.throws(() => kb.deriveBatches(request(row.entryId)), (error: Error) => {
    message = error.message
    return true
  })
  assert.ok((await kb.lookup(lookup)).items.every(item => item.level !== 2))
  assert.doesNotMatch(message, /缺少经核对的每批行数上限/u)
  assert.match(message, /资料|全文|全书/u)
  assert.match(message, /核对|补齐|补查/u)
})

test('资料待补查时，条目缺失、非上限或仅单次摘录仍提示缺少经核对的上限', async t => {
  const { kb, row, items } = await manual(t, { gaps: [gap], skipLimit: true })
  assert.equal(row.level, 3)
  for (const entryId of ['missing', ...items.map(item => item.entryId)]) {
    assert.throws(() => kb.deriveBatches(request(entryId)), { message: missing })
  }
  assert.ok((await kb.lookup(lookup)).items.every(item => item.level !== 2))
})

test('完整资料仍能按原句复算 251 行至少 4 批，保留二级推论和原始引文', async t => {
  const { kb, row, coverage } = await manual(t)
  assert.equal(coverage.complete, true)
  const result = kb.deriveBatches(request(row.entryId))
  assert.equal(result.text, '导出 251 行至少需要 4 批。')
  assert.equal(result.level, 2)
  assert.equal(result.verification?.outcome, 'verified')
  assert.deepEqual(result.evidence, row.evidence)
})

test('完整但已到期的上限只供回查，不能登记新批数', async t => {
  const { kb, row, coverage } = await manual(t, { expiresAt: 100 })
  assert.equal(coverage.complete, true)
  assert.equal(row.historical, true)
  assert.throws(() => kb.deriveBatches(request(row.entryId)), { message: '知识来源已不适用' })
  assert.deepEqual((await kb.lookup(lookup)).items, [])
})
