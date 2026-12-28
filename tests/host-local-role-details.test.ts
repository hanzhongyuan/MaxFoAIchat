import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { Learning } from '../src/host/learning.ts'
import { McpMarket } from '../src/host/mcp-market/index.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, ProjectView, Settings, TaskView } from '../src/shared/api.ts'
import { featuredSkills } from '../src/shared/featured-skills.ts'
import type { McpInstalled, McpSearch } from '../src/shared/mcp-market.ts'
import type { SystemRoleDetail, SystemRoleHistory } from '../src/shared/system-roles.ts'

const agent: Agent = { id: 'writer-internal', name: '小林', role: '资料整理', ownerId: 'owner-internal', ownerName: '本人', shared: false }
const scope = 'project-internal'
const actorId = agent.id
const answer = (content: string) => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] })

function fixture(t: TestContext) {
  const db = new SqliteStore()
  const master = randomBytes(32)
  const systemRoles = new SystemRoles(db, agent.ownerId, 'test-device', master)
  const settings: Settings = {
    workspace: '.', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'selector', effort: 'default',
      roles: ['chat', 'experience'], overrides: { experience: { model: 'trial', effort: 'medium' } } },
  }
  const control = { pass: true }
  const modelPort = { fetch: (async (_url, init) => {
    const input = JSON.parse(String(init?.body))
    const last = input.messages.at(-1).content
    if (input.model === 'trial') {
      const item = featuredSkills.find(skill => skill.sample === last)
      return answer(control.pass && item ? item.expected : '错误的样例输出')
    }
    const { offers } = JSON.parse(last)
    return answer(JSON.stringify({ recommended: offers[0]?.id ?? null, reason: '候选的能力与需求相符。' }))
  }) satisfies typeof fetch }
  const options = { accountId: agent.ownerId, agents: () => [agent], settings: () => settings, systemRoles }
  const learning = new Learning(db, { ...options, fetch: modelPort.fetch, canUse: (_, id) => id === scope || id === agent.ownerId })
  const market = new McpMarket(db, { ...options, deviceId: 'test-device', online: () => true, learning, modelPort,
    scope: conversation => conversation === scope ? 'test-project' : undefined })
  t.after(async () => {
    market.close()
    await learning.close()
    systemRoles.close()
    db.close()
  })
  const entries = (role: 'experience' | 'tools') => {
    const { entries } = systemRoles.command('system.history', { role }) as SystemRoleHistory
    assert.ok(entries.every(row => !('demand' in row) && !('response' in row)))
    return entries.filter(row => row.kind === 'local')
  }
  const detail = (role: 'experience' | 'tools', index = 0) => {
    const entry = entries(role)[index]
    const result = systemRoles.command('system.detail', { role, id: entry.id }) as SystemRoleDetail
    assert.deepEqual(result.entry, entry)
    assert.doesNotMatch(JSON.stringify(result), /-internal|127\.0\.0\.1|https?:|bindingRef|密文样例|私人内容|受限文件/)
    return result
  }
  return { learning, market, entries, detail, control, db, master }
}

test('本机经验反馈按标题、版本和反馈类型记录，区分交给技能库复核与普通反馈', async t => {
  const { learning, entries, detail } = fixture(t)
  const task: TaskView = { id: 'task-internal', assigneeId: actorId, status: 'accepted', title: '整理二月月报',
    text: '## 进度\n私人内容\n## 风险\n无', dependsOn: [], version: 'v1' }
  const project: ProjectView = { conversationId: scope, status: 'active', goal: '私人内容', tasks: [task], events: [] }
  await learning.observe(project, task, 'accepted')
  await learning.observe(project, task, 'accepted')
  assert.equal(entries('experience').length, 1)
  const accepted = detail('experience')
  assert.match(accepted.demand!, /整理二月月报.*v1.*验收通过/)
  assert.match(accepted.response!, /已记录验收通过.*月报分栏整理.*交给技能库/)
  assert.equal(learning.list().length, 0)
  await learning.observe(project, task, 'changed')
  assert.match(detail('experience').demand!, /需求变更/)
  assert.match(detail('experience').response!, /已记录需求变更.*未提交技能复核/)
  Object.assign(task, { id: 'unverified', title: '核对附件 受限文件.txt 密码=密文样例', text: '私人内容' })
  await learning.observe(project, task, 'corrected')
  assert.match(detail('experience').response!, /已记录结果纠正.*尚未核实/)
  Object.assign(task, { id: 'count', title: '统计字数：私人内容', status: 'submitted', text: '共 4 个字符，1 行，UTF-8 占 12 字节。' })
  learning.assess(project, task.id, 'v1')
  assert.match(detail('experience').demand!, /统计字数.*本机自检通过/)
  assert.match(detail('experience').response!, /文本计数核对.*未提交技能复核/)
  task.assigneeId = 'foreign'
  await learning.observe(project, task, 'error')
  assert.equal(entries('experience').length, 4)
})

test('工具管理员本机详情记录检索候选、安装验证及变更结果，不保存内部地址或技术错误', async t => {
  const { market, entries, detail, db, master } = fixture(t)
  await market.command('mcp.market.settings', { onlineSearch: false, automatic: false, weatherAccess: false })
  const results = await market.command('mcp.market.search', { query: '查时区', actorId }) as McpSearch
  const found = detail('tools')
  assert.match(found.demand!, /查时区/)
  assert.ok(results.offers.length && results.offers.every(item => found.response!.includes(item.name)))
  assert.match(found.response!, /本机目录/)
  await market.command('mcp.market.search', { query: '时区 192.168.12.31', actorId })
  assert.doesNotMatch(detail('tools').demand!, /192\.168/)
  const request = { id: 'world-clock', actorId }
  const operation = market.command('mcp.market.install', request)
  const running = detail('tools')
  assert.equal(running.entry.status, 'running')
  assert.match(running.demand!, /世界时钟/)
  assert.equal(running.response, undefined)
  const installed = await operation as McpInstalled
  const created = detail('tools')
  assert.equal(created.entry.id, running.entry.id)
  assert.ok(created.demand!.includes(installed.offer.name) && created.demand!.includes(agent.name))
  assert.ok(installed.offer.tools.every(name => created.response!.includes(name)))
  assert.match(created.response!, /已验证.*已启用/)
  for (const [action, label] of [['disable', '停用'], ['refresh', '验证'], ['enable', '启用'], ['remove', '移除']]) {
    await market.command('mcp.market.change', { ...request, action })
    assert.ok(detail('tools').demand!.includes(label) && detail('tools').response!.includes('已' + label + '「世界时钟」'))
  }
  await assert.rejects(market.command('mcp.market.change', { ...request, action: 'enable' }), /状态已变化/)
  assert.equal(detail('tools').entry.status, 'failed')
  assert.match(detail('tools').response!, /状态已变化/)
  const other = new SystemRoles(db, 'another-owner', 'test-device', master)
  try { assert.throws(() => other.command('system.detail', { role: 'tools', id: created.entry.id })) }
  finally { other.close() }
  const before = entries('tools').length
  await assert.rejects(market.command('mcp.market.install', { ...request, actorId: 'someone-else' }))
  assert.equal(entries('tools').length, before)
})

test('技能安装只记所选技能及实际试跑结果，模型输入与样例不进入本机调用详情', { timeout: 10_000 }, async t => {
  const { market, detail, control } = fixture(t)
  await market.command('mcp.market.scope', { conversationId: scope, allow: true })
  const request = (term: string) => market.missing({ conversationId: scope, actorId, taskId: 'task-internal', requestId: term },
    '安装技能 ' + term, () => true, new AbortController().signal)
  await request('会议纪要')
  const success = detail('tools')
  const item = featuredSkills.find(s => s.id === 'meeting-actions')!
  assert.ok(success.demand!.includes(item.name))
  assert.match(success.response!, /已通过试跑并启用/)
  assert.ok(!success.response!.includes(item.instructions) && !success.response!.includes(item.sample))
  control.pass = false
  await request('周报')
  const failure = detail('tools')
  assert.equal(failure.entry.status, 'failed')
  assert.match(failure.demand!, /周报/)
  assert.match(failure.response!, /未通过.*保留草稿/)
  assert.doesNotMatch(failure.response!, /错误的样例输出/)
})
