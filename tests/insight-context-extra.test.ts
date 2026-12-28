import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { MemoryManager } from '../src/harness/memory/index.ts'
import { RagIndex, type RagOptions, type RagPage, type RagRecord } from '../src/harness/rag/index.ts'
import { ExperienceManager } from '../src/harness/skills/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { installation } from '../src/host/config.ts'
import { UserError } from '../src/host/http.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { Learning } from '../src/host/learning.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import type { AppState, Input, MemoryView, Settings, TaskView } from '../src/shared/api.ts'

type Message = { role: string; content: string }
const prompt = '请整理月报，核对每批导出行数'
const report = '## 进展\n上月原稿里的内部编号 63719\n## 风险\n待复核'
const response = (content: string) =>
  Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })

// Exercise the host material providers together. Desk normally observes completed
// project tasks only, so the account-scoped acceptance below is a test input.
async function prepare(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const deviceId = 'desk'
  const client = new SyncClient({ deviceId, masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore() })
  t.after(() => { client.expire(); db.close() })
  const { accountId } = await client.register('月报核对', randomUUID())
  const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
  const library = new MemoryLibrary(client, rooms)
  await library.refresh()
  const actorId = 'writer'
  const settings: Settings = {
    workspace: '', notifications: false, retryCount: 0, retentionDays: 1, skillDepth: 5,
    model: { provider: 'local', model: 'fixture', endpoint: 'http://127.0.0.1:1/v1', effort: 'default', roles: ['chat'] },
  }
  const allowed = new Set([actorId, 'reviewer'])
  const common = {
    accountId, settings: () => settings,
    agents: () => [actorId, 'reviewer'].map(id => ({ id, ownerId: accountId, name: id, ownerName: '本人', role: '核对', shared: false })),
    canRun: (id: string, scope: string) => allowed.has(id) && scope === accountId,
  }
  const learning = new Learning(client.store, { ...common, canUse: common.canRun })
  const calls: Message[][] = []
  let duringRead = async () => {}
  let beforeContinuation: (() => Promise<void>) | undefined
  const brain = new Intelligence(client.store, {
    ...common, deviceId,
    memoryBasis: scope => library.basis(scope),
    memory: (scope, text) => library.search(scope, text),
    suggestions: (actor, scope, text) => learning.suggest(actor, scope, text),
    attachment: async () => { await duringRead(); return undefined },
    modelPort: { fetch: async (_, init) => {
      calls.push(JSON.parse(String(init?.body)).messages)
      if (beforeContinuation) {
        const run = beforeContinuation
        beforeContinuation = undefined
        await run()
        return Response.json({ choices: [{ message: { role: 'assistant', content: '首段' }, finish_reason: 'length' }] })
      }
      return response('已核对')
    } },
  })
  await brain.start()
  t.after(async () => { await brain.close(); await learning.close(); library.close() })
  const task: TaskView = {
    id: 'first', title: '上月月报', version: 'v1', assigneeId: actorId, status: 'accepted', text: report, dependsOn: [],
  }
  const observe = (outcome: 'accepted' | 'corrected') => learning.observe(
    { conversationId: accountId, goal: '月报', status: 'active', tasks: [task], events: [] }, task, outcome)
  const source = (sourceId: string, title: string, text: string) => brain.knowledge.submitSource({
    scopeId: accountId, sourceId, sourceRev: '1', title, text, operationId: 'add-' + sourceId,
  })
  const ask = async (fields: Partial<Parameters<Intelligence['answer']>[0]> = {}) => {
    const before = calls.length
    const result = await brain.answer({ actorId, scopeId: accountId, prompt, requestId: randomUUID(), ...fields })
    assert.equal(result, '已核对')
    assert.equal(calls.length, before + 1)
    return calls[before].map(m => m.content).join('\n')
  }
  return { accountId, library, brain, observe, source, ask, calls, allowed,
    onRead: (fn: typeof duringRead) => { duringRead = fn },
    truncate: (fn: () => Promise<void>) => { beforeContinuation = fn } }
}

test('HX19 · 同一模型请求保留三类材料，冲突降置信度，删源、更正和撤权逐项生效', async t => {
  const { accountId: scopeId, library, brain, observe, source, ask, allowed, calls } = await prepare(t)
  const text = '月报金额按万元列示'
  const row = await library.command('memory.save', { scopeId, text }) as MemoryView
  assert.equal(row.confirmed, true)
  await library.command('memory.propose', { scopeId, text: '月报候选暗号 9245' })
  await source('main', '月报导出手册', '每批最多 500 行。')
  await observe('accepted')
  await observe('accepted')
  const first = await ask()
  assert.match(first, /【记忆 [^】]+】\n月报金额按万元列示/)
  assert.match(first, /【知识 [^】]+ · 1 级 · 原文 · 高置信度】\n依据 本版原句/)
  assert.match(first, /出处 《月报导出手册》1 版 ch1 0–11\n每批最多 500 行。/)
  assert.match(first, /【经验 [^】]+】\n【经验线索，不作硬性要求】.*进展、风险.*1 成，0 败/)
  assert.doesNotMatch(first, /上月原稿|内部编号 63719|候选暗号 9245|可选技能/)
  await source('appendix', '月报补编', '每批最多 300 行。')
  const conflict = await ask()
  assert.equal(conflict.match(/低置信度】\n依据 相关条款相互矛盾/g)?.length, 2)
  assert.match(conflict, /出处 《月报导出手册》1 版 ch1 0–11\n每批最多 500 行。/)
  assert.match(conflict, /出处 《月报补编》1 版 ch1 0–11\n每批最多 300 行。/)
  const { items } = await brain.knowledge.lookup({ scopeId, query: prompt, limit: 1 })
  assert.equal(items.length, 2)
  for (const item of items) {
    assert.ok(conflict.includes(item.entryId + '@' + item.sourceRev + '-' + item.revision))
    assert.equal(brain.knowledge.readEvidence(item.evidence[0]).text, item.text)
  }
  await brain.manage('knowledge.remove', { id: 'appendix' })
  const revised = await library.command('memory.save', { ...row, text: '月报金额按元列示' }) as MemoryView
  const current = await ask({ actorId: 'reviewer' })
  assert.match(current, /月报金额按元列示/)
  assert.match(current, /高置信度/)
  assert.match(current, /每批最多 500 行。/)
  assert.match(current, /经验线索/)
  assert.doesNotMatch(current, /万元|候选暗号 9245|低置信度|相互矛盾|月报补编|300 行/)
  allowed.delete('writer')
  const restricted = await ask({ actorId: 'reviewer' })
  assert.doesNotMatch(restricted, /【经验|进展、风险/)
  assert.match(restricted, /月报金额按元列示/)
  const count = calls.length
  await assert.rejects(ask(), /执行权限/)
  assert.equal(calls.length, count)
  allowed.add('writer')
  assert.match(await ask(), /经验线索/)
  for (const fields of [{ privateOnly: true }, { isolated: true }]) {
    assert.doesNotMatch(await ask(fields), /月报金额|月报导出手册|经验线索|内部编号 63719/)
  }
  await observe('corrected')
  await library.command('memory.delete', { ...revised })
  const final = await ask()
  assert.doesNotMatch(final, /【记忆|【经验|月报金额|进展、风险|候选暗号 9245/)
  assert.match(final, /每批最多 500 行。/)
})

for (const action of ['删除知识', '纠正经验'] as const) {
  test('HX19 · 取附件期间' + action + '，撤回的材料不得进入模型出口', async t => {
    const { accountId, brain, source, ask, calls, onRead, observe } = await prepare(t)
    const protectedText = action === '删除知识' ? '月报导出编号 87215' : '进展、风险'
    if (action === '删除知识') await source('manual', '月报导出手册', protectedText)
    else await observe('accepted')
    assert.ok((await ask()).includes(protectedText))
    let removed = false
    onRead(async () => {
      if (removed) return
      if (action === '删除知识') {
        await brain.manage('knowledge.remove', { id: 'manual' })
        assert.deepEqual(brain.knowledge.sources(accountId), [])
      } else await observe('corrected')
      removed = true
    })
    // A fresh assembly may proceed, or the host may ask for a retry.
    await ask({ sourceMessageId: 'dispatch' }).catch((error: unknown) => {
      assert.match((error as Error).message, /资料.*变化|重新构建/)
    })
    assert.equal(removed, true)
    assert.ok(!JSON.stringify(calls.slice(1)).includes(protectedText))
    assert.ok(!(await ask()).includes(protectedText))
  })
}

for (const action of ['删除知识', '纠正经验', '删除记忆'] as const) {
  test('HX19 · 模型首段截断前' + action + '，续写前须重新核对授权材料', async t => {
    const { accountId: scopeId, brain, source, observe, library, calls, truncate, ask } = await prepare(t)
    const row = await library.command('memory.save', { scopeId, text: '月报取整到百元' }) as MemoryView
    await source('manual', '月报导出手册', '月报导出编号 87215')
    await observe('accepted')
    const request = () => brain.answer({ actorId: 'writer', scopeId, prompt, requestId: randomUUID() })
    truncate(async () => {})
    assert.equal(await request(), '首段已核对')
    assert.equal(calls.length, 2)
    const revoked = { 删除知识: '月报导出编号 87215', 纠正经验: '进展、风险', 删除记忆: row.text }[action]
    assert.ok(calls.every(messages => messages.some(m => m.content.includes(revoked))))
    let changed = false
    truncate(async () => {
      if (action === '删除知识') await brain.manage('knowledge.remove', { id: 'manual' })
      if (action === '纠正经验') await observe('corrected')
      if (action === '删除记忆') await library.command('memory.delete', { ...row })
      changed = true
    })
    const [result] = await Promise.allSettled([request()])
    assert.equal(changed, true)
    assert.equal(calls.length, 3, '续写不得重发已经撤回的材料')
    assert.ok(calls[2].some(m => m.content.includes(revoked)))
    assert.equal(result.status, 'rejected')
    assert.ok(result.reason instanceof UserError)
    assert.ok(!(await ask()).includes(revoked))
  })
}

test('HX19 · 只到第一页时保留其余材料，撤销原文后双路排除相关经验和摘要，旧页不能恢复', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const scopeId = 'project'
  const actor = { scopeId, agentId: 'writer' }
  const context = { scopeId, actorId: actor.agentId, purpose: 'draft' }
  const memory = new MemoryManager(db, { authorize: (_, __, id) => id === scopeId })
  memory.ensureScope(context)
  const candidate = memory.propose(context, { text: '分批验收按本次书面决定执行。' })
  const note = memory.confirm(context, candidate.id, candidate.version)
  const kb = new KnowledgeManager(db, { authorize: (_, ref) => ref.scopeId === scopeId })
  const source = { scopeId, sourceId: 'manual', sourceRev: '1' }
  await kb.submitSource({ ...source, operationId: 'import', title: '导出手册', text: '分批验收最多 500 行。' })
  const [original] = (await kb.lookup({ scopeId, query: '分批验收' })).items
  const citation = original.evidence[0]
  const keyword = '分批验收'
  const semantic = 'acceptance'
  const encoded: string[] = []
  const embed = (text: string) => {
    encoded.push(text)
    if (text === keyword) return [0, 1]
    return text === semantic || text.includes(keyword) ? [1, 0] : [0, 1]
  }
  // This adapter resolves each lesson's original citation at read time.
  const lessons = new ExperienceManager(db, { embed, authorize: ({ actor, owner, sourceRef }) => {
    if (actor.scopeId !== owner.scopeId || actor.agentId !== owner.agentId) return false
    if (!sourceRef || sourceRef === 'field-check') return true
    if (sourceRef !== original.entryId) return false
    try { return kb.readEvidence(citation).text === original.text } catch { return false }
  } })
  const linked = lessons.recordObservation(actor, {
    taskSummary: keyword, methodSummary: '分批验收按手册每 500 行抽查。', sourceRefs: [original.entryId],
  })
  const independent = lessons.recordObservation(actor, {
    taskSummary: keyword, methodSummary: '分批验收另测空表。', sourceRefs: ['field-check'],
  })
  const projected = (ref: typeof linked): RagRecord => {
    const hit = lessons.get(actor, ref)
    return { id: hit.experienceId, revision: hit.revision, scopeId, text: hit.methodSummary }
  }
  const manual = { id: original.entryId, revision: original.revision }
  const lesson = { id: linked.experienceId, revision: linked.revision }
  const pages: RagRecord[][] = [
    [{ scopeId, id: note.id, revision: note.version, text: note.text }],
    [{ scopeId, ...manual, text: original.text }],
    [{ ...projected(linked), requires: [manual] }, projected(independent),
      { scopeId, id: 'summary', revision: 1, text: '分批验收摘要含 500 行限制。', requires: [lesson] }],
  ]
  const page = (batch: number, n: number): RagPage =>
    ({ scopeId, batch, pages: 3, full: true, page: n, records: pages[n - 1] })
  const config: RagOptions = {
    owner: 'experience', authorize: (q, ref) => q.subjectId === actor.agentId && ref.scopeId === scopeId,
    encoder: { id: 'fixture', dimensions: 2, allow: () => true, embed },
  }
  let index = new RagIndex(db, config)
  for (const row of pages.flat()) index.upsert(row)
  const query = (text: string) => ({ scopeIds: [scopeId], subjectId: actor.agentId, purpose: 'draft', query: text })
  const verify = (ids: string[], partial: boolean) => [keyword, semantic].map(term => {
    const result = index.search(query(term))
    assert.equal(result.keyword, 'ready')
    assert.equal(result.vector, 'ready')
    assert.deepEqual(result.gaps, partial ? ['listing-partial'] : [])
    assert.deepEqual(result.hits.map(hit => hit.id).sort(), [...ids].sort())
    for (const hit of result.hits) {
      if (term === keyword) assert.ok(hit.bm25 > 0 && hit.cosine === 0)
      else assert.ok(hit.bm25 === 0 && hit.cosine === 1)
    }
    return result.snapshot
  })
  const all = pages.flat().map(row => row.id)
  verify(all, false)
  assert.equal(index.applyPage(page(1, 1)), 'applied')
  const [sparse, dense] = verify(all, true)
  for (const term of [keyword, semantic]) assert.equal(lessons.findLessons(actor, term).length, 2)
  assert.ok(encoded.includes(projected(linked).text))
  encoded.length = 0
  // Fan out the same explicit revocation to the source and its projection.
  kb.invalidate({ ...source, reason: 'revoked', operationId: 'revoke' })
  assert.equal(index.revoke(manual.id, manual.revision), true)
  assert.throws(() => kb.readEvidence(citation))
  assert.throws(() => lessons.get(actor, linked), /unavailable/)
  assert.equal(index.isCurrent(query(keyword), sparse), false)
  assert.equal(index.isCurrent(query(semantic), dense), false)
  const remaining = [note.id, independent.experienceId]
  verify(remaining, true)
  index = new RagIndex(db, config)
  assert.equal(index.applyPage(page(2, 1)), 'applied')
  assert.equal(index.applyPage(page(1, 2)), 'stale')
  assert.equal(index.applyPage(page(2, 2)), 'applied')
  assert.equal(index.applyPage(page(2, 3)), 'complete')
  verify(remaining, false)
  for (const term of [keyword, semantic]) {
    assert.deepEqual(lessons.findLessons(actor, term).map(hit => hit.experienceId), [independent.experienceId])
  }
  assert.doesNotMatch(encoded.join('\n'), /500 行/)
})

test('HX19 · 桌面会话以同一智能体处理两个项目的同名任务，验收经验只进入原项目', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-insight-'))
  const db = new SqliteStore()
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const requests: string[] = []
  config.modelPort = { fetch: async (_, init) => {
    const { messages }: { messages: Message[] } = JSON.parse(String(init?.body))
    requests.push(messages.map(m => m.content).join('\n'))
    return response(requests.length === 1 ? report : '核对完毕')
  } }
  const cloud = createCloud(db)
  let session = new Session(config, cloud)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const call = (action: string, input: Input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  const credentials = { username: 'owner', password: randomUUID() }
  const { data } = await call('register', credentials)
  await call('memory.save', { scopeId: data.session!.accountId, text: '月报只看个人便笺 2961' })
  await call('knowledge.add', { title: '私人手册', text: '月报内部限额 7891 行。' })
  const defaults = data.settings!
  await call('settings.save', { settings: { ...defaults,
    model: { ...defaults.model, provider: 'local', roles: ['chat'] },
  } })
  const { data: created } = await call('agent.create', { name: '小陈', role: '月报撰写' })
  const agentId = created.agents[0].id
  async function createProject(title: string, text: string) {
    const scopeId = (await call('create', { title, kind: 'project', agentIds: [agentId] })).data.activeId!
    await call('memory.save', { scopeId, text })
    return scopeId
  }
  const a = await createProject('甲组', '月报使用红色表头 4711')
  const b = await createProject('乙组', '月报使用蓝色表头 5822')
  const until = async (ready: (state: AppState) => boolean) => {
    const end = Date.now() + 15_000
    do {
      const { data } = await call('state')
      if (ready(data)) return data
      await delay(30)
    } while (Date.now() < end)
    assert.fail('未收到候选稿或私聊答复')
  }
  async function dispatch(conversationId: string, text: string) {
    const before = requests.length
    const find = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)
      ?.tasks.find(task => task.title === text)
    await call('send', { conversationId, text, agentId })
    const state = await until(s => {
      const task = find(s)
      if (task?.status === 'failed') assert.fail(task.reason)
      return task?.status === 'submitted'
    })
    assert.equal(requests.length, before + 1)
    return find(state)!
  }
  const first = await dispatch(a, '一月月报')
  assert.equal(first.text, report)
  assert.match(requests[0], /红色表头 4711/)
  assert.doesNotMatch(requests[0], /经验线索|蓝色表头|私人手册|内部限额 7891|个人便笺 2961/)
  await call('project.accept', { conversationId: a, taskId: first.id, version: first.version })
  await session.close()
  session = new Session(config, cloud)
  await call('login', credentials)
  await dispatch(b, '二月月报')
  await dispatch(a, '二月月报')
  assert.match(requests[1], /蓝色表头 5822/)
  assert.doesNotMatch(requests[1], /经验线索|红色表头|进展、风险/)
  assert.match(requests[2], /红色表头 4711/)
  assert.match(requests[2], /经验线索.*进展、风险.*1 成，0 败/)
  assert.doesNotMatch(requests[2], /蓝色表头/)
  assert.doesNotMatch(requests.slice(0, 3).join('\n'), /内部编号 63719|私人手册|内部限额 7891|个人便笺 2961/)
  await call('open', { conversationId: created.activeId })
  await call('send', { conversationId: created.activeId, text: '二月月报' })
  await until(s => s.messages.some(m => m.agentId === agentId && m.text === '核对完毕'))
  assert.equal(requests.length, 4)
  assert.match(requests[3], /个人便笺 2961/)
  assert.match(requests[3], /出处 《私人手册》.*\n月报内部限额 7891 行。/)
  assert.doesNotMatch(requests[3], /蓝色表头|红色表头|经验线索|内部编号 63719/)
})
