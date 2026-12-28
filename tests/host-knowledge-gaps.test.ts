import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function openDesk(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'kb-gaps-'))
  const prior = process.env.MAXFO_VECTORS_FILE
  process.env.MAXFO_VECTORS_FILE = join(dir.path, 'absent-vectors.vec')
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const session = new Session(installation(join(dir.path, 'desk'), 'embedded'), cloud)
  t.after(async () => {
    try { await session.close() } finally {
      if (prior === undefined) delete process.env.MAXFO_VECTORS_FILE
      else process.env.MAXFO_VECTORS_FILE = prior
      db.close()
      dir.remove()
    }
  })
  await session.call('register', { username: 'reader', password: randomUUID() })
  return session
}

const unavailable = '语义检索不可用，仅检索关键词'
const disabled = '语义检索未启用，仅检索关键词'

test('HX20 · 知识查询保留默认数组，按需返回命中和空结果的关键词检索范围', async t => {
  const session = await openDesk(t)
  const search = async (query: string, extra = {}) =>
    (await session.call('knowledge.search', { requestId: randomUUID(), query, ...extra })).result
  await session.call('knowledge.add', { requestId: randomUUID(), title: '语言规范', text: '周报内容用中文。' })
  for (const [query, expected] of [['周报', 1], ['weekly report', 0]] as const) {
    const legacy = await search(query)
    assert.ok(Array.isArray(legacy))
    assert.equal(legacy.length, expected)
    if (expected) assert.equal(legacy[0].text, '周报内容用中文。')
    assert.deepEqual(await search(query, { includeCoverage: false }), legacy)
    const coverage = await search(query, { includeCoverage: true })
    assert.deepEqual(coverage, { items: legacy, gaps: [unavailable] })
    assert.doesNotMatch(JSON.stringify(coverage), /absent-vectors|kb-gaps-/)
  }
  await session.call('logout', {})
  await assert.rejects(search('周报', { includeCoverage: true }), /登录/)
})

test('HX20 · 只公开约定的两种语义检索提示，不传出内部缺章、文件名和路径', async t => {
  const session = await openDesk(t)
  // Only the repository response is synthetic. Exercise the same command and account checks as the panel.
  const hidden = ['客户底表 第三章缺失', unavailable + ' /private/source.vec']
  let gaps: string[] = []
  const lookup = t.mock.method(KnowledgeManager.prototype, 'lookup', async () => ({ items: [], gaps }))
  for (const approved of [[disabled], [unavailable], []]) {
    gaps = [...hidden, ...approved]
    const { result } = await session.call('knowledge.search', { query: '月报', includeCoverage: true })
    assert.deepEqual(result, { items: [], gaps: approved })
  }
  assert.equal(lookup.mock.callCount(), 3)
})
