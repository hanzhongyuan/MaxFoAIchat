import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import type { CopyPageItem, CopyResult } from '../src/harness/copies/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, TakeoverPreview } from '../src/shared/api.ts'
import type { RecoveryInventory } from '../src/shared/recovery-inventory.ts'
import { description, respond, startServer } from './fixtures/mcp/network.ts'

function invoke(host: Session, action: string, input: Input) {
  return host.call(action, { requestId: randomUUID(), ...input })
}

async function submitted(host: Session, conversationId: string, version: string, except?: string) {
  const deadline = performance.now() + 12_000
  do {
    const { data } = await host.call('state', {})
    const tasks = data.projects.find(p => p.conversationId === conversationId)?.tasks ?? []
    for (const task of tasks) {
      if (task.id === except) continue
      if (task.status === 'failed') assert.fail(task.reason ?? data.notice)
      if (task.status === 'submitted' && task.version === version) return task
    }
    await delay(25)
  } while (performance.now() < deadline)
  assert.fail('未收到候选稿 ' + version)
}

// The model transport is scripted. Discovery, schema loading and both text_stats calls go
// through the production model adapter, AgentLoop and ToolManager. Never seed the archive.
const samples = ['首稿甲', '复核\n中文']
const externalInput = '仅供本次通用工具处理 60371'

function model(external: boolean) {
  const observed: string[] = []
  const call = (id: string, name: string, args: Input) => Response.json({ choices: [{
    message: { role: 'assistant', tool_calls: [{ id, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls',
  }] })
  const answer = (content: string) => Response.json({ choices: [{
    message: { role: 'assistant', content }, finish_reason: 'stop',
  }] })
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const request = JSON.parse(String(init?.body))
    const last = request.messages.at(-1)
    if (request.messages[0].content.includes('本轮只核验工具适用性')) {
      const { tools } = JSON.parse(last.content)
      assert.ok(!last.content.includes(externalInput))
      const item = tools.find((t: {name:string,service:string}) =>
        t.name === 'text_stats' && (external ? t.service === 'reports' : t.service !== 'reports'))
      return answer(JSON.stringify({allowed:[item.id],reason:external?'已对照指定来源和文本查询参数。':'支持本机文本统计。'}))
    }
    if (last.role === 'tool') {
      const result = JSON.parse(last.content)
      if (last.tool_call_id === 'search') return call('load', 'find_tool', { ref: result.output[0].ref })
      if (last.tool_call_id === 'count') {
        observed.push(last.content)
        return answer(observed.length === 1 ? '初稿待复核' : '已按裁定修订')
      }
    }
    if (observed.length >= 2) return answer('独立任务完成')
    if (!request.tools.some((tool: { function: { name: string } }) => tool.function.name === 'text_stats')) {
      return call('search', 'find_tool', { query: 'text_stats', ...(external && { service: 'reports' }) })
    }
    // Reuse the provider call ID on purpose. Only the host operation identifies a use.
    return call('count', 'text_stats', { text: external ? externalInput : samples[observed.length] })
  }
  return { fetch, observed }
}

async function fixture(t: TestContext, external = false) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-tool-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const sessions = new Set<Session>()
  const { fetch, observed } = model(external)
  const start = (name: string) => {
    const config = installation(join(home, name), 'embedded')
    config.modelPort = { fetch }
    const host = new Session(config, cloud)
    sessions.add(host)
    return host
  }
  t.after(async () => {
    for (const host of sessions) await host.close()
    db.close()
    dir.remove()
  })

  const credentials = { username: 'tool-copies', password: randomUUID() }
  const desktop = start('desktop')
  const registration = await desktop.call('register', credentials)
  const { recoveryKey } = registration.result as { recoveryKey: string }
  const { accountId } = registration.data.session!
  const settings = registration.data.settings!
  assert.equal(settings.retentionDays, 7)
  await desktop.call('settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'fixture', roles: ['chat'] } } })
  const { data } = await invoke(desktop, 'agent.create', { name: '小程', role: '统计' })
  const actorId = data.agents[0].id
  return { accountId, actorId, observed, desktop, credentials, start, home, recoveryKey, privateId: data.activeId! }
}

test('U193 / P10 · 争议返工两次真实统计，同任务补查、跨任务隔离、换端同步和到期清理', async t => {
  const started = Date.now()
  let now = started
  t.mock.method(Date, 'now', () => now)
  const { accountId, actorId, observed, desktop, credentials, start, home, recoveryKey } = await fixture(t)
  const conversationId = (await invoke(desktop, 'create', {
    kind: 'project', title: '核对文本', agentIds: [actorId],
  })).data.activeId!
  const assign = (text: string) => invoke(desktop, 'send', { conversationId, agentId: actorId, text })
  await assign('请统计样本')
  const first = await submitted(desktop, conversationId, 'v1')
  const scope = { conversationId, actorId, taskId: first.id }
  const page = async (host: Session, id = first.id, query = '"characters"') => {
    const { result } = await invoke(host, 'temporary.page', { ...scope, taskId: id, query })
    return (result as { items: CopyPageItem[] }).items
  }
  const initial = await page(desktop)
  const disputed = await invoke(desktop, 'project.openDispute', {
    conversationId, taskId: first.id, version: first.version, issue: '统计范围需复核',
  })
  const { taskId, disputeId } = disputed.result as { taskId: string, disputeId: string }
  assert.equal(taskId, first.id)
  await invoke(desktop, 'project.resolveDispute', {
    conversationId, taskId, disputeId, decision: '重算修订样本', needsRevision: true,
  })
  const next = await submitted(desktop, conversationId, 'v2')
  assert.equal(next.id, taskId)
  assert.equal(next.text, '已按裁定修订')
  assert.deepEqual(observed.map(text => JSON.parse(text)), [
    { status: 'succeeded', output: { characters: 3, lines: 1, bytes: 9 } },
    { status: 'succeeded', output: { characters: 5, lines: 2, bytes: 13 } },
  ])
  await assign('另一个独立任务')
  const other = await submitted(desktop, conversationId, 'v1', taskId)
  assert.equal(other.assigneeId, actorId)

  const read = async (host: Session, ref: CopyPageItem, extra: Input = {}) =>
    (await invoke(host, 'temporary.read', { ...scope, id: ref.id, version: ref.version, ...extra })).result as CopyResult
  const results = await page(desktop)
  assert.equal(results.length, 2, '模型收到了两次成功统计，但任务临时副本中没有保留两次工具正文')
  assert.deepEqual(initial, [results[0]])
  assert.notEqual(results[0].runId, results[1].runId)
  assert.notEqual(results[0].workId, results[1].workId)
  assert.equal(results[0].taskId, results[1].taskId)
  const queries = ['首稿甲', '中文']
  const inputs: CopyPageItem[] = []
  for (const [i, query] of queries.entries()) {
    const found = (await page(desktop, taskId, query)).filter(ref => ref.source === 'tool')
    assert.equal(found.length, 1, '缺少本机统计调用的获准文本')
    assert.equal(found[0].runId, results[i].runId)
    inputs.push(found[0])
    assert.deepEqual(await page(desktop, other.id, query), [])
  }
  const rows = [...results, ...inputs]
  assert.equal(new Set(rows.map(row => row.id)).size, 4)
  for (const field of ['inputSchema', 'bindingRef', 'local.text.stats']) {
    assert.deepEqual(await page(desktop, taskId, field), [], '工具目录与定义不能作为任务正文')
  }
  assert.deepEqual(await page(desktop, other.id), [])
  const bodies: string[] = []
  for (const [i, ref] of rows.entries()) {
    assert.equal(ref.source, 'tool')
    assert.equal(ref.actorId, actorId)
    assert.equal(ref.accountId, accountId)
    assert.equal(ref.sync, 'text')
    assert.equal(ref.status, 'local')
    assert.equal(ref.expiresAt, undefined)
    assert.ok(ref.sourceId && ref.version && ref.taskId)
    assert.ok(ref.range && ref.range.to >= ref.range.from)
    const local = await read(desktop, ref)
    assert.equal(local.coverage, 'complete')
    assert.ok(local.text)
    if (i < results.length) {
      const parsed = JSON.parse(local.text)
      assert.deepEqual(parsed.output ?? parsed, JSON.parse(observed[i]).output)
    } else {
      const expected: string = samples[i - results.length]
      assert.equal(local.text === expected ? local.text : JSON.parse(local.text).text, expected)
    }
    bodies.push(local.text)
    assert.equal((await read(desktop, ref, { version: 'wrong' })).status, 'wrong-version')
    assert.deepEqual(await read(desktop, ref, { taskId: other.id }), { status: 'unavailable' })
  }

  const handoff = async (from: Session, to: Session) => {
    await from.call('open', { conversationId })
    const preview = (await invoke(to, 'control.preview', { conversationId })).result as TakeoverPreview
    await invoke(to, 'control.takeover', { conversationId, expectedFence: preview.expectedFence,
      headHash: preview.headHash, confirmed: true })
    await from.call('open', { conversationId })
    return (await to.call('open', { conversationId })).data
  }
  const original = (await desktop.call('open', { conversationId })).data.settings!.workspace
  const laptop = start('laptop')
  await laptop.call('login', credentials)
  await laptop.call('unlock', { recoveryKey })
  await assert.rejects(read(laptop, rows[0]))
  await handoff(desktop, laptop)
  await assert.rejects(read(desktop, rows[0]))
  assert.deepEqual(await page(laptop, other.id), [])
  const inventory = (await invoke(laptop, 'restore.inventory', {})).result as RecoveryInventory
  assert.equal(inventory.items.some(item => item.kind === 'source'), false, '统计结果不对应工作区原件')
  for (const [i, ref] of rows.entries()) {
    const restored = await read(laptop, ref)
    assert.equal(restored.status, 'synced')
    assert.equal(restored.ref?.sourceId, ref.sourceId)
    assert.equal(restored.ref?.version, ref.version)
    assert.equal(restored.ref?.runId, ref.runId)
    assert.deepEqual(restored.ref?.range, ref.range)
    assert.equal(restored.text, bodies[i])
    assert.deepEqual(await read(laptop, ref, { taskId: other.id }), { status: 'unavailable' })
  }

  const candidate = { conversationId, taskId, version: next.version }
  const accepted = (await invoke(laptop, 'project.accept', candidate)).data
  const remote = accepted.projects.find(p => p.conversationId === conversationId)!
  assert.equal(remote.control?.canRun, true)
  assert.equal(remote.control?.canCaptureWorkspace, false)
  assert.equal(remote.tasks.find(task => task.id === taskId)?.status, 'accepted')
  now = started + 1_000
  const delivery = { ...candidate, filename: '统计.md', backup: false }
  const target = join(original, delivery.filename)
  const foreign = join(accepted.settings!.workspace, delivery.filename)
  assert.notEqual(target, foreign)
  await assert.rejects(invoke(laptop, 'project.deliver', delivery), /执行授权|原工作区/)
  assert.ok(!existsSync(target) && !existsSync(foreign))
  for (const ref of rows) assert.equal((await read(laptop, ref)).ref?.expiresAt, undefined)

  // Scheduling authority can move. Only the original workspace device can deliver.
  const returned = await handoff(laptop, desktop)
  const local = returned.projects.find(p => p.conversationId === conversationId)!
  assert.equal(local.control?.canRun, true)
  assert.equal(local.control?.canCaptureWorkspace, true)
  assert.equal(local.tasks.find(task => task.id === taskId)?.status, 'accepted')
  await assert.rejects(read(laptop, rows[0]))
  for (const [i, ref] of rows.entries()) assert.equal((await read(desktop, ref)).text, bodies[i])
  now += 1_000
  await invoke(desktop, 'project.deliver', delivery)
  assert.equal(readFileSync(target, 'utf8'), next.text)
  assert.equal(existsSync(foreign), false)
  const expiresAt = now + 7 * 86_400_000
  for (const ref of rows) assert.equal((await read(desktop, ref)).ref?.expiresAt, expiresAt)
  const archive = SqliteStore.forAccount(join(home, 'desktop', 'accounts'), accountId)
  try {
    const table = 'harness.copies.' + digest(JSON.stringify(accountId)) + '.bodies'
    for (const ref of rows) assert.ok(archive.get(table, ref.id))
    await laptop.close()
    await desktop.close()
    now = expiresAt
    const restarted = start('desktop')
    await restarted.call('login', credentials)
    assert.deepEqual(await page(restarted), [])
    for (const query of queries) assert.deepEqual(await page(restarted, taskId, query), [])
    for (const ref of rows) {
      assert.deepEqual(await read(restarted, ref), { status: 'expired' })
      assert.equal(archive.get(table, ref.id), undefined)
    }
    assert.equal(readFileSync(target, 'utf8'), next.text)
  } finally { archive.close() }
})

test('同名 MCP 工具成功调用，目录、定义和未经单独许可的通用参数不写入临时副本', async t => {
  const api = await startServer((rpc, res) => {
    if (rpc.method !== 'tools/list') return false
    respond(res, rpc, { tools: [description('text_stats', '仅用于查找的目录描述 68540')] })
    return true
  })
  t.after(() => api.close())
  const { accountId, actorId, privateId, desktop, home, observed } = await fixture(t, true)
  await invoke(desktop, 'mcp.configure', {
    services: [{ id: 'reports', url: api.url, serverName: 'fixture', tools: ['text_stats'], actors: [actorId] }],
  })
  assert.deepEqual((await invoke(desktop, 'mcp.refresh', { actorId })).result, [{ service: 'reports', count: 1 }])
  const prompt = '请调用本机清单服务'
  await invoke(desktop, 'send', { conversationId: privateId, text: prompt })
  const deadline = performance.now() + 12_000
  while (true) {
    const { data } = await desktop.call('state', {})
    if (data.messages.some(m => m.agentId === actorId && m.text === '初稿待复核')) break
    if (data.notice || performance.now() >= deadline) assert.fail(data.notice ?? '本机 MCP 调用没有完成')
    await delay(25)
  }
  const calls = api.calls.filter(row => row.method === 'tools/call')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].rpc.params.arguments, { text: externalInput })
  assert.equal(observed.length, 1)
  assert.equal(JSON.parse(observed[0]).status, 'succeeded')
  assert.match(observed[0], /已检索/)
  const archive = SqliteStore.forAccount(join(home, 'desktop', 'accounts'), accountId)
  try {
    const namespace = 'harness.copies.' + digest(JSON.stringify(accountId))
    const records = JSON.stringify([archive.list(namespace + '.bodies'), archive.list(namespace + '.refs')])
    assert.ok(records.includes(prompt) && records.includes('初稿待复核'))
    assert.ok(!records.includes(externalInput))
    assert.doesNotMatch(records, /inputSchema|bindingRef|仅用于查找的目录描述|find_tool/)
  } finally { archive.close() }
})
