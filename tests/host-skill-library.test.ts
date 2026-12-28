import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { SkillManager, learningManifest } from '../src/harness/skills/index.ts'
import { installation } from '../src/host/config.ts'
import { UserError } from '../src/host/http.ts'
import { Learning } from '../src/host/learning.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, Settings, SkillDetail, TaskView } from '../src/shared/api.ts'

const actor = { agentId: 'writer', scopeId: 'team' }
const draft = {
  name: '编号去重', description: '核对表格中的重复编号', instructions: '只列出重复项。固定规则 QX9。',
  sample: 'R31,M20,R31', expected: '重复项 R31',
}
const ref = ({ id, revision }: SkillDetail) => ({ id, revision })
const response = (content: string) => Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })

function setup(t: TestContext) {
  const db = new SqliteStore()
  const user: Agent = { id: actor.agentId, name: '小陈', role: '撰稿', ownerId: 'me', ownerName: '本人', shared: false }
  const agents = [user, { ...user, id: 'other' }, { ...user, id: 'manager', manager: true },
    { ...user, id: 'foreign', ownerId: 'friend', shared: true }]
  const settings: Settings = {
    workspace: process.cwd(), notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
    model: { provider: 'local', model: 'fixture', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['planning'] },
  }
  const access = new Set(agents.map(a => a.id))
  const calls: { messages: { role: string; content: string }[]; tools?: unknown }[] = []
  const fixture = { canRun: true, reply: async () => response(draft.expected) }
  const options = {
    accountId: 'me', agents: () => agents, settings: () => settings,
    canUse: (id: string, scope: string) => access.has(id) && [actor.scopeId, 'me'].includes(scope),
    canRun: () => fixture.canRun,
    fetch: (async (url, init) => {
      assert.equal(String(url), settings.model.endpoint + '/chat/completions')
      assert.equal(init?.redirect, 'error')
      calls.push(JSON.parse(String(init?.body)))
      return fixture.reply()
    }) satisfies typeof globalThis.fetch,
  }
  const learning = new Learning(db, options)
  t.after(async () => { await learning.close(); db.close() })
  const command = async (action: string, input: Input) => {
    const result = await learning.command('skill.' + action, input)
    assert.ok(!Array.isArray(result))
    return result
  }
  const suggest = () => learning.suggest(actor.agentId, actor.scopeId, '请用编号去重检查数据')
  const save = async (row?: SkillDetail, text = draft.instructions) => command('save',
    { ...(row ? ref(row) : actor), ...draft, instructions: text })
  return { learning, db, options, calls, fixture, suggest, settings, access, save, command }
}

test('技能库按权限检索简介，草稿、测试样例和模型结论分开保存', async t => {
  const { learning, calls, db, fixture, save, suggest, command, settings, access } = setup(t)
  for (const invalid of [{ agentId: 'foreign' }, { agentId: 'manager' }, { scopeId: 'wrong' },
    { agentId: 'missing' }, { instructions: 'password=protected' }, { scripts: { start: 'run' } },
    { sample: 'sk-xxxxxyyyyyyyy' }, { expected: '' }, { name: 'x'.repeat(65) }, { tools: ['send'] }]) {
    await assert.rejects(command('save', { ...actor, ...draft, ...invalid }), UserError)
  }
  fixture.canRun = false
  await assert.rejects(save(), UserError)
  fixture.canRun = true
  settings.model.provider = 'demo'
  const input = { requestId: randomUUID(), ...actor, ...draft }
  const row = await command('save', input)
  assert.deepEqual(await command('save', input), row)
  await assert.rejects(command('save', { ...input, name: '变更' }), /请求编号/)
  assert.equal(row.status, '待试跑')
  assert.equal(row.canTrial, false)
  assert.match(row.trialHint!, /本机规划模型/)
  assert.equal(row.instructions, draft.instructions)
  assert.equal(row.history[0].canRollback, false)
  assert.deepEqual(suggest(), [])
  const summary = learning.list()
  assert.equal(summary.length, 1)
  assert.ok(!JSON.stringify(summary).includes('QX9'))
  assert.ok(!JSON.stringify(summary).includes('R31'))
  for (const query of [row.name, row.id, '重复编号']) assert.deepEqual(await learning.command('skill.search', { query }), summary)
  assert.deepEqual(await learning.command('skill.search', { query: 'QX9' }), [])
  await assert.rejects(command('trial', ref(row)), /本机规划模型/)
  await assert.rejects(command('copy', ref(row)), UserError)
  await assert.rejects(command('rollback', ref(row)), UserError)
  await assert.rejects(command('trial', { ...ref(row), passed: true }), UserError)
  assert.equal(calls.length, 0)
  settings.model.provider = 'local'
  const trialInput = { ...ref(row), requestId: randomUUID() }
  const checked = await command('trial', trialInput)
  assert.deepEqual(await command('trial', trialInput), checked)
  assert.equal(checked.status, '已启用')
  assert.equal(checked.activeRevision, 1)
  assert.deepEqual(checked.checks.map(test => test.passed), [true])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tools, undefined)
  assert.equal(calls[0].messages.length, 2)
  assert.ok(!JSON.stringify(calls).includes(draft.expected))
  assert.equal(calls[0].messages[1].content, draft.sample)
  assert.match(suggest()[0], /编号去重 v1.*QX9/)
  assert.ok(!JSON.stringify(suggest()).includes('R31'))
  assert.deepEqual(learning.suggest('other', actor.scopeId, draft.name), [])
  assert.deepEqual(learning.suggest(actor.agentId, 'me', draft.name), [])
  assert.deepEqual(learning.suggest(actor.agentId, actor.scopeId, '写月报\n编号去重'), [])
  assert.ok(!JSON.stringify(db.list('app.audit')).includes('QX9'))
  fixture.canRun = false
  assert.equal((await command('get', ref(row))).canArchive, false)
  assert.deepEqual(suggest(), [])
  await assert.rejects(command('archive', { ...ref(row), archived: true }), UserError)
  access.delete(actor.agentId)
  assert.deepEqual(learning.list(), [])
  await assert.rejects(command('get', ref(row)), UserError)
  await assert.rejects(command('save', input), UserError)
})

test('失败修订不替换原版，回退、归档及恢复经重启后仍选用正确版本', async t => {
  const { learning, db, options, fixture, save, command, suggest, settings } = setup(t)
  const first = await command('trial', ref(await save()))
  const next = await save(first, '第二版规则')
  await assert.rejects(save(first, '过时写入'), /刷新/)
  assert.equal(next.activeRevision, 1)
  assert.match(suggest()[0], /QX9/)
  fixture.reply = async () => response('错误结果')
  const failed = await command('trial', ref(next))
  assert.equal(failed.status, '试跑未通过')
  assert.equal(failed.activeRevision, 1)
  assert.equal(failed.checks[0].passed, false)
  await assert.rejects(command('trial', ref(next)), /修改/)
  await assert.rejects(command('rollback', ref(next)), /验证/)
  await assert.rejects(command('prune', ref(first)), /保留/)
  fixture.reply = async () => response(draft.expected)
  const third = await command('trial', ref(await save(next, '第三版规则')))
  assert.equal(third.activeRevision, 3)
  assert.match(suggest()[0], /v3.*第三版规则/)
  assert.ok(third.history.find(h => h.revision === 1)?.retainedBy.includes('回退保留'))
  assert.ok(third.history.find(h => h.revision === 2)?.canPrune)
  await assert.rejects(command('prune', ref(first)), /保留/)
  const pruned = await command('prune', ref(next))
  assert.equal(pruned.history.find(h => h.revision === 2)?.status, '已清理')
  await assert.rejects(command('get', ref(next)), UserError)
  assert.equal((await command('get', ref(first))).instructions, draft.instructions)
  const backed = await command('rollback', ref(first))
  assert.equal(backed.revision, 3)
  assert.equal(backed.activeRevision, 1)
  assert.match(suggest()[0], /v1.*QX9/)
  const archived = await command('archive', { ...ref(third), archived: true })
  assert.equal(archived.status, '已归档')
  assert.deepEqual(suggest(), [])
  await assert.rejects(command('rollback', ref(third)), UserError)
  await learning.close()
  const restored = new Learning(db, options)
  try {
    assert.equal(restored.list()[0].archived, true)
    assert.deepEqual(restored.suggest(actor.agentId, actor.scopeId, draft.name), [])
    await restored.command('skill.archive', { ...ref(third), archived: false })
    assert.match(restored.suggest(actor.agentId, actor.scopeId, draft.name)[0], /v1.*QX9/)
    settings.model.model = 'other'
    assert.equal(restored.list()[0].status, '待复核')
    assert.deepEqual(restored.suggest(actor.agentId, actor.scopeId, draft.name), [])
    await assert.rejects(restored.command('skill.rollback', ref(third)), UserError)
    const renewed = await restored.command('skill.trial', ref(third))
    assert.ok(!Array.isArray(renewed))
    assert.equal(renewed.activeRevision, 4)
    assert.equal(learningManifest(db).trialsInProgress, 0)
  } finally { await restored.close() }
})

test('并发试跑只执行一批，运行中的授权变更阻止启用', async t => {
  const { save, command, fixture, calls, suggest, db } = setup(t)
  const pending = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  fixture.reply = () => { started.resolve(); return pending.promise }
  const first = await save()
  const trials = [command('trial', ref(first)), command('trial', ref(first))]
  await started.promise
  try {
    const running = await command('get', ref(first))
    assert.equal(running.status, '试跑中')
    assert.ok(running.history[0].retainedBy.includes('试跑引用'))
    assert.equal(running.canEdit, false)
    await assert.rejects(save(first), /试跑/)
    await assert.rejects(command('archive', { ...ref(first), archived: true }), /试跑/)
    fixture.canRun = false
  } finally { pending.resolve(response(draft.expected)) }
  const results = await Promise.allSettled(trials)
  assert.ok(results.every(r => r.status === 'rejected'))
  assert.equal(calls.length, 1)
  fixture.canRun = true
  assert.deepEqual(suggest(), [])
  assert.equal((await command('get', ref(first))).status, '试跑未通过')
  assert.equal(new SkillManager(db).current(actor, first.id), undefined)
})

test('运行引用独立于回退保留，清理前再次检查', async t => {
  const { save, command, db } = setup(t)
  const manager = new SkillManager(db)
  const first = await command('trial', ref(await save()))
  const run = { id: randomUUID(), input: { test: true } }
  const waiting = await manager.execute(actor, { skillId: first.id, revision: 1 }, run,
    { instruction: () => ({ status: 'waiting', reason: '暂缓' }) })
  assert.equal(waiting.status, 'waiting')
  const next = await command('trial', ref(await save(first, '二版')))
  const last = await command('trial', ref(await save(next, '三版')))
  assert.deepEqual(last.history.find(h => h.revision === 1)?.retainedBy, ['任务引用'])
  await assert.rejects(command('prune', ref(first)), /保留/)
  manager.cancel(actor, run.id)
  const cleaned = await command('prune', ref(first))
  assert.equal(cleaned.history.at(-1)?.status, '已清理')
})

test('经验技能副本保留原始授权，新身份独立重测，不增加成功案例', async t => {
  const { db, learning, settings, command, access } = setup(t)
  settings.model.provider = 'demo'
  const observe = async (id: string, assigneeId: string, title: string, text: string) => {
    const task: TaskView = { id, assigneeId, title, text, version: 'v1', status: 'accepted', dependsOn: [] }
    await learning.observe({ conversationId: actor.scopeId, goal: '字数', status: 'active', events: [], tasks: [task] }, task, 'accepted')
  }
  await observe('1', 'other', '统计字符：a', '共 1 个字符，1 行，UTF-8 占 1 字节。')
  await observe('2', actor.agentId, '统计字符：中文', '共 2 个字符，1 行，UTF-8 占 6 字节。')
  const before = learningManifest(db)
  const original = await command('get', { id: learning.list()[0].id })
  assert.equal(original.source, 'learned')
  assert.equal(original.canEdit, false)
  assert.deepEqual(original.tools, ['text_stats'])
  assert.equal(original.checks.length, 3)
  const input = { ...ref(original), requestId: randomUUID() }
  const copy = await command('copy', input)
  assert.deepEqual(await command('copy', input), copy)
  assert.notEqual(copy.id, original.id)
  assert.deepEqual(copy.copiedFrom, { skillId: original.id, revision: 1 })
  assert.equal(copy.status, '待试跑')
  assert.equal(copy.canEdit, true)
  const checked = await command('trial', ref(copy))
  assert.equal(checked.status, '已启用')
  assert.deepEqual(checked.checks.map(test => test.passed), [true, true, true])
  assert.equal(learningManifest(db).observations, before.observations)
  await command('archive', { ...ref(original), archived: true })
  assert.match(learning.suggest(actor.agentId, actor.scopeId, '统计字数：文档')[0], /可选技能/)
  const changed = await command('save', { ...ref(copy), ...draft })
  assert.deepEqual(changed.tools, [])
  assert.equal(changed.canTrial, false)
  assert.deepEqual(changed.copiedFrom, copy.copiedFrom)
  access.delete('other')
  assert.deepEqual(learning.list(), [])
  await assert.rejects(command('get', ref(changed)), UserError)
  assert.deepEqual(learning.suggest(actor.agentId, actor.scopeId, '统计字数：文档'), [])
})

test('手动试跑经验草稿仍重验独立成功案例，配置变更后只用新样例重新核对', async t => {
  const { learning, settings, calls, command, fixture } = setup(t)
  const report = (month: number, feedback: 'accepted' | 'corrected' = 'accepted') => {
    const task: TaskView = { id: 'month' + month, assigneeId: actor.agentId, version: 'v1', status: 'accepted', dependsOn: [],
      title: month + ' 月月报', text: '## 进展\n私人资料 ' + month + '\n## 风险\n无' }
    return learning.observe({ conversationId: actor.scopeId, goal: '月报', status: 'active', events: [], tasks: [task] }, task, feedback)
  }
  settings.model.provider = 'demo'
  await report(1)
  await report(2)
  const initial = await command('get', { id: learning.list()[0].id })
  assert.equal(initial.status, '待试跑')
  await report(1, 'corrected')
  settings.model.provider = 'local'
  await assert.rejects(command('trial', ref(initial)), /独立成功案例/)
  assert.equal(calls.length, 0)
  fixture.reply = async () => {
    const fields: { name: string; value: string }[] = JSON.parse(calls.at(-1)!.messages[1].content)
    return response(fields.reverse().map(f => '## ' + f.name + '\n' + (f.value || '未提供')).join('\n'))
  }
  await report(3)
  assert.equal(learning.list()[0].status, '已启用')
  settings.model.model = 'other'
  const renewed = await command('trial', ref(initial))
  assert.equal(renewed.activeRevision, 2)
  assert.equal(renewed.history[1].status, '待复核')
  assert.equal(renewed.history[1].canRollback, false)
  assert.equal(calls.length, 4)
  assert.ok(!JSON.stringify(calls).includes('私人资料'))
  assert.ok(!JSON.stringify(renewed).includes('私人资料'))
  const copy = await command('copy', ref(renewed))
  await command('trial', ref(copy))
  await command('archive', { ...ref(renewed), archived: true })
  assert.match(learning.suggest(actor.agentId, actor.scopeId, '整理月报')[0], /月报分栏整理/)
  assert.deepEqual(learning.suggest(actor.agentId, actor.scopeId, '整理年报'), [])
})

test('桌面 Session 从个人技能创建到启用，切换账号不泄露详情', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-skills-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const desk = installation(join(home, 'desktop'), 'embedded')
  const prompts: string[] = []
  desk.modelPort = { fetch: async (_, init) => {
    prompts.push(JSON.stringify(JSON.parse(String(init?.body)).messages))
    return response(prompts.length === 1 ? draft.expected : '核对完成')
  } }
  const session = new Session(desk, cloud)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const call = (action: string, input: Input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  await call('register', { username: 'writer', password: randomUUID() })
  const { data } = await call('agent.create', { name: '小陈', role: '数据核对' })
  const agentId = data.agents[0].id
  const scopeId = data.session!.accountId
  const created = await call('skill.save', { agentId, scopeId, ...draft })
  assert.equal(created.data.skills.length, 1)
  const row = created.result as SkillDetail
  assert.equal(row.canTrial, false)
  assert.ok(!JSON.stringify(created.data.skills).includes('QX9'))
  const settings = data.settings!
  await call('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'local' } } })
  const activated = await call('skill.trial', ref(row))
  assert.equal(activated.data.skills[0].activeRevision, 1)
  assert.deepEqual((await call('skill.search', { query: draft.name })).result, activated.data.skills)
  await call('send', { conversationId: data.activeId, text: '请用编号去重检查数据' })
  const until = Date.now() + 8_000
  while (prompts.length < 2 && Date.now() < until) await delay(20)
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /可选技能 编号去重 v1.*QX9/)
  assert.ok(!prompts[1].includes('R31'))
  await call('logout')
  const other = await call('register', { username: 'peer', password: randomUUID() })
  assert.deepEqual(other.data.skills, [])
  await assert.rejects(call('skill.get', ref(row)), UserError)
  await assert.rejects(call('skill.save', { agentId, scopeId, ...draft }), UserError)
})
