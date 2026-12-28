import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import type { CopyPageItem, CopyRef, CopyResult } from '../src/harness/copies/index.ts'
import { ToolManager, type Tool } from '../src/harness/tools/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, TakeoverPreview } from '../src/shared/api.ts'

const samples = ['首稿甲', '复核\n中文']
const marker = 'fictional-p39-sample'
const checksum = digest('P39 ordinary sample')
const expected = [
  { characters: 3, lines: 1, bytes: 9 },
  { status: 'partial', value: { characters: 5, lines: 2, bytes: 13, checksum, password: '[已隐去]' },
    gaps: [{ reason: 'credential' }] },
]
const title = '双端统计'
const candidate = '两份样本统计完成'
const header = '\ufeff"时间","项目","任务","操作","状态"\r\n'

function invoke(host: Session, action: string, input: Input) {
  return host.call(action, { requestId: randomUUID(), ...input })
}

// The project host only registers a numeric local tool. Extend its second response
// at the adapter boundary. Filtering, model context, copies and handoff run unchanged.
function scriptedModel(t: TestContext) {
  const register = ToolManager.prototype.register
  const calls: unknown[] = []
  t.mock.method(ToolManager.prototype, 'register', function (this: ToolManager, tool: Tool) {
    if (tool.bindingRef !== 'local.text.stats') return register.call(this, tool)
    return register.call(this, { ...tool, async execute(args, context) {
      calls.push(args.text)
      const response = await tool.execute(args, context)
      if (args.text !== samples[1]) return response
      return { ...response, output: { ...response.output as object, checksum, password: marker } }
    } })
  })
  const observed: unknown[] = []
  const messages: string[] = []
  const call = (id: string, name: string, args: Input) => Response.json({ choices: [{
    message: { role: 'assistant', tool_calls: [{ id, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls',
  }] })
  const fetch: typeof globalThis.fetch = async (_, init) => {
    const request = JSON.parse(String(init?.body))
    messages.push(JSON.stringify(request.messages))
    const last = request.messages.at(-1)
    if (request.messages[0].content.includes('本轮只核验工具适用性')) {
      const review = JSON.parse(last.content)
      assert.ok(!samples.some(text => last.content.includes(text)))
      const item = review.tools.find((t: {name:string}) => t.name === 'text_stats')
      return Response.json({ choices: [{message:{role:'assistant',
        content:JSON.stringify({allowed:[item.id],reason:'工具可按原文计算字符数、字节数和行数。'})},finish_reason:'stop'}] })
    }
    if (last.role === 'tool' && last.tool_call_id === 'search') {
      return call('load', 'find_tool', { ref: JSON.parse(last.content).output[0].ref })
    }
    if (last.role === 'tool' && last.tool_call_id.startsWith('count')) {
      observed.push(JSON.parse(last.content))
      if (observed.length === samples.length) return Response.json({ choices: [{
        message: { role: 'assistant', content: candidate }, finish_reason: 'stop',
      }] })
    }
    if (!request.tools.some((item: { function: { name: string } }) => item.function.name === 'text_stats')) {
      return call('search', 'find_tool', { query: 'text_stats' })
    }
    return call('count' + observed.length, 'text_stats', { text: samples[observed.length] })
  }
  return { fetch, calls, observed, messages }
}

async function submitted(host: Session, conversationId: string) {
  const deadline = performance.now() + 12_000
  do {
    const { data } = await host.call('state', {})
    const task = data.projects.find(p => p.conversationId === conversationId)?.tasks[0]
    if (task?.status === 'failed') assert.fail(task.reason ?? data.notice)
    if (task?.status === 'submitted') return task
    await delay(25)
  } while (performance.now() < deadline)
  assert.fail('未收到统计候选稿')
}

async function summary(host: Session, task: string, action: string, status: string) {
  const filter = { project: title, task, action, status }
  const result = (await invoke(host, 'records.list', filter)).result as { rows: AppState['records'], total: number }
  assert.equal(result.total, 1)
  const iso = new Date(result.rows[0].at).toISOString()
  const csv = (await invoke(host, 'records.export', filter)).result
  assert.equal(csv, header + '"' + iso + '","' + title + '","' + task + '","' + action + '","' + status + '"\r\n')
  const all = (await invoke(host, 'records.export', {})).result as string
  assert.ok(all.includes(csv.slice(header.length)))
  for (const text of [marker, checksum, ...samples, candidate, '已隐去', 'characters']) {
    assert.ok(!all.includes(text) && !JSON.stringify(result.rows).includes(text))
  }
}

test('P39 · 两次工具返回经模型和项目接管，双端仅导出工作摘要，交付七天后清理副本', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  const home = mkdtempDisposableSync(join(realpathSync.native(root), 'p39-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => home.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db)
  const model = scriptedModel(t)
  const start = (name: 'desktop' | 'peer') => {
    const config = installation(join(home.path, name), 'embedded')
    config.modelPort = { fetch: model.fetch }
    const host = new Session(config, cloud)
    cleanup.defer(() => host.close())
    return host
  }
  const desktop = start('desktop')
  const login = { username: 'p39-fixture', password: randomUUID() }
  const registration = await desktop.call('register', login)
  const { recoveryKey } = registration.result as { recoveryKey: string }
  const { accountId } = registration.data.session!
  const settings = registration.data.settings!
  assert.equal(settings.retentionDays, 7)
  await desktop.call('settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'fixture', roles: ['chat'] } } })
  const actorId = (await invoke(desktop, 'agent.create', { name: '小程', role: '统计' })).data.agents[0].id
  const conversationId = (await invoke(desktop, 'create', {
    kind: 'project', title, agentIds: [actorId],
  })).data.activeId!
  await invoke(desktop, 'send', { conversationId, agentId: actorId, text: '统计两份样本' })
  const task = await submitted(desktop, conversationId)
  assert.equal(task.text, candidate)
  assert.deepEqual(model.calls, samples)
  assert.deepEqual(model.observed, expected.map(output => ({ status: 'succeeded', output })))
  assert.ok(model.messages.every(message => !message.includes(marker)))
  const scope = { conversationId, taskId: task.id, actorId }
  const page = async (host: Session, query: string) =>
    ((await invoke(host, 'temporary.page', { ...scope, query })).result as { items: CopyPageItem[] }).items
  const read = async (host: Session, { id, version }: CopyRef) =>
    (await invoke(host, 'temporary.read', { ...scope, id, version })).result as CopyResult
  const outputs = await page(desktop, '"characters"')
  assert.equal(outputs.length, 2)
  const inputs = await Promise.all(samples.map(async text => {
    const rows = await page(desktop, text)
    assert.equal(rows.length, 1)
    return rows[0]
  }))
  const refs = [...outputs, ...inputs]
  assert.equal(new Set(refs.map(ref => ref.id)).size, 4)
  const verifyCopies = async (host: Session, status: 'local' | 'synced') => {
    assert.deepEqual(await page(host, marker), [])
    assert.deepEqual((await page(host, checksum)).map(ref => ref.id), [outputs[1].id])
    for (const [i, ref] of refs.entries()) {
      const body = await read(host, ref)
      assert.equal(body.status, status)
      assert.equal(body.ref?.source, 'tool')
      assert.equal(body.ref?.version, ref.version)
      assert.equal(body.ref?.runId, outputs[0].runId)
      assert.equal(body.ref?.expiresAt, undefined)
      assert.ok(body.text)
      if (i < outputs.length) assert.deepEqual(JSON.parse(body.text), expected[i])
      else assert.equal(body.text, samples[i - outputs.length])
      assert.equal(body.coverage, i === 1 ? 'partial' : 'complete')
      if (i === 1) assert.deepEqual(body.gaps, [{ reason: 'credential' }])
    }
  }
  await verifyCopies(desktop, 'local')
  await summary(desktop, task.id, '生成候选稿', '完成')

  const open = async (name: 'desktop' | 'peer') => {
    const host = start(name)
    if ((await host.call('login', login)).data.session!.locked) await host.call('unlock', { recoveryKey })
    await host.call('open', { conversationId })
    return host
  }
  const handoff = async (from: Session, to: Session) => {
    await from.call('open', { conversationId })
    const preview = (await invoke(to, 'control.preview', { conversationId })).result as TakeoverPreview
    await invoke(to, 'control.takeover', { conversationId, expectedFence: preview.expectedFence,
      headHash: preview.headHash, confirmed: true })
    await from.call('open', { conversationId })
    await to.call('open', { conversationId })
  }
  const peer = await open('peer')
  await handoff(desktop, peer)
  await verifyCopies(peer, 'synced')
  const version = { conversationId, taskId: task.id, version: task.version }
  await invoke(peer, 'project.accept', version)
  await summary(peer, task.id, '验收候选', '已处理')
  await handoff(peer, desktop)
  await peer.close()
  now += 1_000
  const filename = '统计结果.md'
  await invoke(desktop, 'project.deliver', { ...version, filename, backup: false })
  const expiresAt = now + 7 * 86_400_000
  for (const ref of refs) assert.equal((await read(desktop, ref)).ref?.expiresAt, expiresAt)
  await desktop.call('open', { conversationId })
  await desktop.close()

  // The former holder is offline for the entire retention period. Read only
  // the four fixture rows to distinguish expiration from a change of authority.
  const checkStored = (name: 'desktop' | 'peer', expired: boolean) => {
    const store = SqliteStore.forAccount(join(home.path, name, 'accounts'), accountId)
    const prefix = 'harness.copies.' + digest(JSON.stringify(accountId))
    try {
      for (const ref of refs) {
        const row = store.get<{ state: string }>(prefix + '.refs', ref.id)
        assert.ok(row)
        assert.equal(row.state === 'expired', expired)
        assert.equal(store.get(prefix + '.bodies', ref.id) === undefined, expired)
      }
    } finally { store.close() }
  }
  now = expiresAt - 1
  checkStored('peer', false)
  checkStored('desktop', false)
  now = expiresAt
  const former = await open('peer')
  checkStored('peer', true)
  await summary(former, task.id, '验收候选', '已处理')
  await former.close()
  const restarted = await open('desktop')
  checkStored('desktop', true)
  for (const ref of refs) assert.deepEqual(await read(restarted, ref), { status: 'expired' })
  for (const query of ['"characters"', checksum, ...samples]) assert.deepEqual(await page(restarted, query), [])
  await summary(restarted, task.id, '确认交付', '已处理')
  assert.equal(readFileSync(join(settings.workspace, filename), 'utf8'), candidate)
})
