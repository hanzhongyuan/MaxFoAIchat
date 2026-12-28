import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { RagIndex } from '../src/harness/rag/index.ts'
import { TaskScheduler } from '../src/harness/tasks/index.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

test('HX03 · 同名复核分支交换优先级，重复交回乙的批准只放行乙一次', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const scheduler = new TaskScheduler(db, { scopeId: 'report', authorize: () => true })
  const base = { sourceId: 'owner', roundId: 'annual' }
  scheduler.dispatch({ ...base, requestId: 'initial', tasks: ['a', 'b'].map((id, i) =>
    ({ id, priority: 2 - i, assignee: 'reviewer', requirement: '复核' })) })
  assert.deepEqual(scheduler.ready('reviewer').map(task => task.id), ['a', 'b'])
  const wait = { id: 'approval', step: '复核', operationId: 'version-1', revision: 1 }
  for (const id of ['a', 'b']) scheduler.pause(id, 'owner', wait)
  scheduler.dispatch({ ...base, requestId: 'reorder', expectedPlanVersion: 1, tasks: [],
    amendments: ['b', 'a'].map((taskId, i) =>
      ({ taskId, revision: 1, replace: { priority: 2 - i }, basis: '乙先复核' })) })
  const a = scheduler.get('a', 'owner')
  const b = scheduler.get('b', 'owner')
  assert.ok(b.priority! > a.priority!)
  assert.deepEqual(b.waits, [wait])
  const evidence = { wait, id: 'receipt-b', proof: 'proof-b', revision: b.revision,
    inputRevision: b.inputRevision, assignmentRev: b.assignmentRev }
  scheduler.recordCondition('b', 'owner', evidence)
  scheduler.recordCondition('b', 'owner', evidence)
  assert.deepEqual(scheduler.ready('reviewer').map(task => task.id), ['b'])
  assert.equal(scheduler.get('b', 'owner').conditions.length, 1)
  assert.equal(scheduler.claim('b', 'reviewer', 'first').attempt, 1)
  assert.throws(() => scheduler.claim('b', 'reviewer', 'second'), /not ready/)
  assert.deepEqual(scheduler.get('a', 'owner').waits, [wait])
  assert.equal(scheduler.get('a', 'owner').status, 'PAUSED')
})

test('HX20 · 同一问题区分关键词未命中、向量中断与恢复、范围不可查', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  let offline = true
  let visible = true
  const rag = new RagIndex(db, {
    owner: 'knowledge', authorize: (_, row) => row.id === 'allowed', allowScope: () => visible,
    encoder: { id: 'local', dimensions: 2, allow: () => true, embed: text => {
      if (offline) throw new Error('private encoder diagnostic')
      if (text === 'weekly report' || text === '周报') return [1, 0]
      return [0, 1]
    } },
  })
  rag.upsert({ id: 'allowed', scopeId: 'project', revision: 1, text: '周报' })
  const query = { scopeIds: ['project'], subjectId: 'reviewer', purpose: 'draft', query: 'weekly report' }
  const stopped = rag.search(query)
  assert.equal(stopped.keyword, 'ready')
  assert.equal(stopped.vector, 'unavailable')
  assert.deepEqual(stopped.hits, [])
  assert.deepEqual(stopped.gaps, ['vector-unavailable'])
  offline = false
  const online = rag.search(query)
  assert.equal(online.vector, 'ready')
  assert.deepEqual(online.gaps, [])
  assert.deepEqual(online.hits.map(row => [row.id, row.bm25]), [['allowed', 0]])
  rag.upsert({ id: 'private', scopeId: 'project', revision: 1, text: 'weekly report' })
  assert.deepEqual(rag.search(query), online)
  visible = false
  const denied = rag.search(query)
  assert.deepEqual(denied.hits, [])
  assert.ok(denied.gaps.includes('scope-unavailable'))
  assert.doesNotMatch(JSON.stringify(denied), /周报|private/)
})

test('HX20 · 语义检索离线时，演示问答命中与未命中均须标明只查了关键词', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'harness-retrieval-'))
  const previous = process.env.MAXFO_VECTORS_FILE
  process.env.MAXFO_VECTORS_FILE = join(dir.path, 'absent-vectors.vec')
  t.after(() => {
    if (previous === undefined) delete process.env.MAXFO_VECTORS_FILE
    else process.env.MAXFO_VECTORS_FILE = previous
    dir.remove()
  })
  const db = new SqliteStore()
  const brain = new Intelligence(db, {
    accountId: 'alice', deviceId: 'desktop', memory: async () => [],
    canRun: (actor, scope) => actor === 'writer' && scope === 'alice',
    agents: () => [{ id: 'writer', ownerId: 'alice', ownerName: '本人', name: '小程', role: '撰稿', shared: false }],
    settings: () => ({
      workspace: dir.path, notifications: false, retryCount: 0, retentionDays: 1, skillDepth: 1,
      model: { provider: 'demo', model: '演示助手', endpoint: 'http://127.0.0.1:1/v1', effort: 'default', roles: ['chat'] },
    }),
  })
  t.after(async () => { try { await brain.close() } finally { db.close() } })
  await brain.start()
  await brain.manage('knowledge.add', { title: '小册', text: '周报内容用中文。' })
  const replies: string[] = []
  for (const [i, term] of ['weekly report', '周报'].entries()) {
    const prompt = '查询知识：' + term
    const result = await brain.knowledge.lookup({ scopeId: 'alice', query: prompt })
    assert.ok(result.gaps.some(gap => gap.includes('关键词')))
    assert.equal(result.items.length, i)
    replies.push(await brain.answer({ requestId: 'query-' + i, actorId: 'writer', scopeId: 'alice', prompt }))
  }
  assert.doesNotMatch(replies[0], /周报内容用中文/)
  assert.match(replies[1], /周报内容用中文/)
  for (const reply of replies) {
    assert.doesNotMatch(reply, /absent-vectors|harness-retrieval/)
    assert.match(reply, /关键词/)
  }
})
