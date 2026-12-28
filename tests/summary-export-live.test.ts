import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

type Row = AppState['records'][number]
const header = '\ufeff"时间","项目","任务","操作","状态"\r\n'
const main = '财务甲, "交接" 🍊'
const other = '财务乙'
const operator = '核算员青山'
const taskId = 'note-6'

function fixture(t: TestContext) {
  const root = join(import.meta.dirname, '..', '.cache')
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(realpathSync.native(root), 'summary-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  cleanup.defer(() => temp.remove())
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db)
  return async (username: string) => {
    const home = join(temp.path, username)
    const session = new Session(installation(home, 'embedded'), cloud)
    cleanup.defer(() => session.close())
    const call = (action: string, input: Input = {}) => session.call(action, { requestId: randomUUID(), ...input })
    const { data } = await call('register', { username, password: randomUUID() })
    const accountId = data.session!.accountId
    const list = async (filter: Input) => (await call('records.list', filter)).result as { rows: Row[], total: number }
    const csv = async (filter: Input) => (await call('records.export', filter)).result as string
    const agent = async (name: string, shared = false) => {
      const created = await call('agent.create', { name, role: '核对', shared })
      return created.data.agents.find(a => a.name === name && a.ownerId === accountId)!.id
    }
    const until = async (ready: (s: AppState) => boolean) => {
      const deadline = performance.now() + 15_000
      do {
        const { data } = await call('state')
        if (ready(data)) return data
        await delay(40)
      } while (performance.now() < deadline)
      assert.fail('未收到候选稿或工作记录')
    }
    const plan = async (title: string, assigneeId: string) => {
      const room = await call('create', { title, kind: 'project', agentIds: [assigneeId] })
      const conversationId = room.data.activeId!
      await call('send', { conversationId, text: '聊天正文只在项目内保留 6087' })
      await call('project.plan', {
        conversationId, steps: [{ id: taskId, title: '计划原文不可进摘要 3742', assigneeId }],
      })
      const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.id === taskId)
      const done = await until(s => task(s)?.status === 'submitted')
      await call('project.accept', { conversationId, taskId, version: task(done)!.version })
    }
    return { home, accountId, call, agent, list, csv, plan, until, model: data.settings!.model.model }
  }
}

test('系统好友只读 · 两项目用同一任务编号，按执行者、项目和状态选出对应的候选稿', async t => {
  const { call, agent, list, csv, plan } = await fixture(t)('项目甲方')
  await plan(main, await agent(operator))
  await plan(other, await agent('审校员红梅'))
  const before = (await call('state')).data
  assert.ok(!before.conversations.some(c => c.id === 'records'))
  await assert.rejects(call('send', { conversationId: 'records', text: '不能向系统好友发话' }))
  const all = await csv({})
  assert.ok(all.startsWith(header))
  assert.doesNotMatch(all, /聊天正文|计划原文|不能向系统好友发话/u)
  const filter = { project: main, task: taskId, action: '生成候选稿', actor: operator, status: '本机演示' }
  const byName = await list({ query: operator })
  const item = byName.rows.filter(r => r.action === filter.action)
  assert.deepEqual(item.map(r => [r.project, r.task, r.status]), [[main, taskId, filter.status]])
  const result = await list(filter)
  assert.equal(result.total, 1)
  assert.deepEqual(result.rows, item)
  const iso = new Date(item[0].at).toISOString()
  assert.equal(await csv(filter), header + '"' + iso + '","财务甲, ""交接"" 🍊","note-6","生成候选稿","本机演示"\r\n')
  for (const mismatch of [{ actor: '审校员红梅' }, { project: other }, { status: '已处理' }, { task: 'note' }]) {
    assert.equal((await list({ ...filter, ...mismatch })).total, 0)
    assert.equal(await csv({ ...filter, ...mismatch }), header)
  }
  assert.deepEqual((await call('state')).data.records, before.records)
})

test('工作摘要 · 跨 UTC 午夜含首尾毫秒，11 页历史逐项核对，导出不受 500 条首页限制', async t => {
  const { home, accountId, agent, list, csv, plan, call } = await fixture(t)('台账员')
  await plan(main, await agent(operator))
  const from = Date.UTC(2024, 1, 29, 23, 59, 59, 749)
  const to = from + 502
  // Only the dated history is synthetic. Use an actual, currently authorized project receipt as its basis.
  const local = SqliteStore.forAccount(join(home, 'accounts'), accountId)
  try {
    const basis = local.list<Row>('app.audit').find(r => r.action === '验收候选')
    assert.ok(basis)
    local.transaction(() => {
      for (let i = -1; i <= 503; i++) {
        local.set('app.audit', randomUUID(), { ...basis, at: from + i, task: '复核-' + i })
      }
      local.set('app.audit', randomUUID(), { ...basis, at: to, task: '复核-另项', status: '失败' })
    })
  } finally { local.close() }
  const filters = { project: main, query: '  复核-  ', status: '已处理', from, to }
  const expected = Array.from({ length: 503 }, (_, i) => 502 - i)
  const tasks: string[] = []
  for (let offset = 0; offset < expected.length; offset += 50) {
    const { rows, total } = await list({ ...filters, offset, limit: 50 })
    assert.equal(total, expected.length)
    tasks.push(...rows.map(r => r.task!))
  }
  assert.deepEqual(tasks, expected.map(i => '复核-' + i))
  assert.deepEqual((await list({ ...filters, offset: 503 })).rows, [])
  const line = (i: number) => '"' + new Date(from + i).toISOString() +
    '","财务甲, ""交接"" 🍊","复核-' + i + '","验收候选","已处理"\r\n'
  assert.equal(await csv(filters), header + expected.map(line).join(''))
  assert.equal(await csv({ ...filters, from: to }), header + line(502))
  assert.equal(await csv({ ...filters, to: from }), header + line(0))
  assert.equal((await list({ ...filters, query: '2024-03-01' })).total, 252)
  await call('logout')
  await assert.rejects(csv(filters), /请先登录/)
  await call('register', { username: '其他台账员', password: randomUUID() })
  assert.equal(await csv({}), header)
})

test('系统好友 · 受托端查看摘要后群主撤销合作，立即导出和随后翻页均排除旧协作记录', async t => {
  const start = fixture(t)
  const owner = await start('群主')
  const guest = await start('译者')
  await owner.call('friend.request', { username: '译者' })
  const request = (await guest.call('state')).data.requests[0]
  await guest.call('friend.respond', { requestId: request.id, accept: true })
  const agentId = await guest.agent('月镜', true)
  const agentIds = [await owner.agent('小顾')]
  const parentId = (await owner.call('create', { kind: 'project', title: '财务', agentIds })).data.activeId!
  const room = await owner.call('create', { kind: 'task', parentId, title: '财务译稿', agentIds })
  const conversationId = room.data.activeId!
  const offer = await owner.call('collaboration.request', {
    conversationId, agentId, taskId: 'translate', modelId: guest.model, materialVersion: 'excerpt-v1',
    payerId: guest.accountId, duration: 'once', expiresAt: Date.now() + 600_000,
  })
  const id = offer.data.collaborations.find(c => c.conversationId === conversationId)!.id
  await guest.call('collaboration.authorize', { id, approvals: { cooperate: true, payment: true } })
  await owner.call('collaboration.authorize', { id, approvals: {
    invite: true, memoryHistory: true, materials: true,
  } })
  await owner.call('collaboration.activate', { id })
  await owner.call('send', { conversationId, agentId, text: '仅供翻译的一句原文' })
  const filter = { query: '受托智能体' }
  await guest.until(s => s.records.some(row => row.action === filter.query && row.status.includes('已提交')))
  assert.equal((await guest.list(filter)).total, 1)
  assert.match(await guest.csv(filter), /受托智能体/)
  assert.doesNotMatch(await guest.csv({}), /仅供翻译的一句原文/)
  await owner.call('collaboration.revoke', { id })
  // No state refresh between revocation and this command. Export must apply current visibility itself.
  const after = await guest.call('records.export', filter)
  assert.ok(!after.data.conversations.some(c => c.id === conversationId))
  assert.equal(after.result, header)
  assert.equal((await guest.list(filter)).total, 0)
  assert.doesNotMatch(JSON.stringify(after.data.records), /受托智能体|生成候选稿/)
  const remaining = await guest.csv({})
  assert.doesNotMatch(remaining, /受托智能体|生成候选稿/)
  assert.match(remaining, /创建智能体/)
})
