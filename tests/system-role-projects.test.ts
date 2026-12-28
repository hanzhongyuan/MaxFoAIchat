import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { TaskReviewer, TaskScheduler } from '../src/harness/tasks/index.ts'
import type { Installation } from '../src/host/config.ts'
import { HostDuplicates } from '../src/host/duplicates.ts'
import { dutyReview } from '../src/host/duty-review.ts'
import { managerAnswers } from '../src/host/manager-answer.ts'
import { suggestPlan } from '../src/host/plan-draft.ts'
import type { Rooms } from '../src/host/rooms.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import type { SystemRoleHistory, SystemRoleId, SystemRoleProfile } from '../src/shared/system-roles.ts'

type Packet = { model: string, messages: {role:string, content:string}[], tools?: unknown }
const scope = { conversationId: 'group', managerId: 'manager', current: () => true }
const question = { ...scope, messageId: 'one', text: '未公开到历史的本轮问题', history: [] }

function fixture(t: TestContext) {
  const store = new SqliteStore()
  const systemRoles = new SystemRoles(store, 'owner')
  t.after(() => { systemRoles.close(); store.close() })
  const settings: Settings = {
    workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: {
      provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'daily', effort: 'low',
      roles: ['chat', 'review', 'planning'],
      overrides: { review: { model: 'audit', effort: 'medium' }, planning: { model: 'planner', effort: 'high' } },
    },
  }
  const calls: Packet[] = []
  const service = { respond: () => '本轮答复' }
  const port: NonNullable<Installation['modelPort']> = {
    fetch: async (_, init) => {
      const packet: Packet = JSON.parse(String(init?.body))
      calls.push(packet)
      const message = { role: 'assistant', content: service.respond() }
      return Response.json({ model: packet.model, choices: [{ message, finish_reason: 'stop' }] })
    },
  }
  const signal = new AbortController().signal
  const options = { systemRoles, settings: () => settings, signal, port, modelPort: port,
    canRun: () => true, authorize: async () => true }
  const save = (role: SystemRoleId, instructions: string) => {
    const expectedVersion = systemRoles.profile(role).version
    systemRoles.command('system.save', {role, expectedVersion, instructions, requestId: role + expectedVersion})
  }
  const history = (role: SystemRoleId) => (systemRoles.command('system.history', {role}) as SystemRoleHistory).entries
  return { store, settings, calls, service, options, signal, save, history }
}

test('管理员可沿用日常连接或单独选模型，正在授权的问答固定原职责，后续问答使用新版', async t => {
  const { store, settings, calls, options, signal, save, history } = fixture(t)
  save('manager', '先给结论再举例')
  const ready = Promise.withResolvers<boolean>()
  const manager = managerAnswers(store, {...options, authorize: () => ready.promise})
  const first = manager.answer({...question, signal})
  save('manager', '先给简表，再给建议')
  ready.resolve(true)
  assert.equal(await first, '本轮答复')
  settings.model.roles.push('manager')
  settings.model.overrides!.manager = {model:'group-model', effort:'high'}
  assert.equal(await manager.answer({...question, messageId: 'two', signal}), '本轮答复')
  assert.deepEqual(calls.map(c => c.model), ['daily', 'group-model'])
  assert.match(calls[0].messages[0].content, /^先给结论再举例\n/)
  assert.match(calls[1].messages[0].content, /^先给简表，再给建议\n/)
  for (const call of calls) {
    assert.match(call.messages[0].content, /没有联网、文件或执行工具/)
    assert.equal(call.tools, undefined)
  }
  const rows = history('manager')
  assert.deepEqual(rows.map(r => [r.operation, r.version, r.model, r.effort, r.status]), [
    ['群内问答', 3, 'group-model', 'high', 'succeeded'], ['群内问答', 2, 'daily', 'low', 'succeeded'],
  ])
  const old = options.systemRoles.command('system.version', {role:'manager', version:rows[1].version}) as SystemRoleProfile
  assert.equal(old.instructions, '先给结论再举例')
  assert.doesNotMatch(JSON.stringify(rows), /未公开到历史|本轮答复|先给|127\.0\.0\.1/)
  assert.deepEqual(history('chat'), [])
})

test('未启用模型和授权失效均不发起问答，管理员模型被切换时不再发布旧答案', async t => {
  const { store, settings, calls, options, signal, service, history } = fixture(t)
  const manager = managerAnswers(store, options)
  settings.model.roles = []
  assert.equal(await manager.answer({...question, signal}), null)
  settings.model.roles = ['chat']
  settings.model.provider = 'demo'
  assert.equal(await manager.answer({...question, signal}), null)
  settings.model.provider = 'local'
  const denied = managerAnswers(store, {...options, authorize: async () => false})
  assert.equal(await denied.answer({...question, signal}), undefined)
  assert.deepEqual(calls, [])
  assert.deepEqual(history('manager'), [])
  service.respond = () => {
    settings.model.roles.push('manager')
    settings.model.overrides!.manager = {model:'replacement', effort:'high'}
    return '路由已变，不能发布'
  }
  assert.equal(await manager.answer({...question, signal}), undefined)
  assert.equal(calls.length, 1)
  assert.equal(history('manager')[0].model, 'daily')
})

test('澄清回看和重复任务审查使用审查职责及各自的只读协议，调用记录按审查岗位归档', async t => {
  const { store, calls, options, signal, service, save, history } = fixture(t)
  save('review', '优先核实日期范围')
  service.respond = () => JSON.stringify({focus:['scope']})
  const review = dutyReview(store, options)
  assert.deepEqual(await review({...scope, signal, batchId:'batch',
    items:[{question:'核对销售额', supplements:[]}]}), ['scope'])
  save('review', '优先查明分工依据')
  service.respond = () => JSON.stringify({suspects:[], reason:'不同小组独立复核'})
  const host = new HostDuplicates(store, {...options, accountId:'owner'})
  const scheduler = new TaskScheduler(store, {scopeId:'group', concurrency:1, authorize:() => true})
  scheduler.dispatch({sourceId:'owner', requestId:'batch', roundId:'round',
    tasks:Array.from({length:11}, (_, i) => ({id:'item'+i, requirement:'核对销售额', assignee:'writer'}))})
  try { await host.review(scheduler, 'round') } finally { await host.close() }
  assert.equal(new TaskReviewer(store, scheduler).reports('owner', 'round').length, 1)
  assert.deepEqual(calls.map(c => c.model), ['audit','audit'])
  assert.match(calls[0].messages[0].content, /^优先核实日期范围\n[\s\S]*不派工，不改目标/)
  assert.match(calls[1].messages[0].content, /^优先查明分工依据\n[\s\S]*不要发布消息、调用工具/)
  const rows = history('review')
  assert.deepEqual(rows.map(r => [r.operation, r.version, r.status]), [
    ['重复任务审查', 3, 'succeeded'], ['澄清回看', 2, 'succeeded'],
  ])
  assert.doesNotMatch(JSON.stringify(rows), /核对销售额|不同小组|优先/)
  assert.deepEqual(history('manager'), [])
})

test('分工草稿采用规划岗位职责，保留显式确认、只读和名单内分工限制', async t => {
  const { calls, options, service, save, history } = fixture(t)
  save('planning', '列清验收方式')
  const room = {kind:'project', ownerId:'owner', managerId:'manager', memberIds:['owner'],
    agentIds:['manager','writer'], revision:1}
  const rooms = {activeId:'group', room:() => room, state:{agents:[
    {id:'manager', ownerId:'owner', manager:true}, {id:'writer', ownerId:'owner', role:'编辑'},
  ]}} as unknown as Rooms
  const input = {conversationId:'group', requestId:'draft', revision:1, goal:'编写月报', goalVersion:1,
    catalogRevision:'catalog', confirmed:true}
  const planner = {...options, rooms, self:'owner', live:() => true, catalogRevision:() => 'catalog',
    view:() => ({...input, status:'active', tasks:[], events:[]})}
  await assert.rejects(suggestPlan({...input, confirmed:false}, planner), /请先确认/)
  assert.deepEqual(history('planning'), [])
  service.respond = () => JSON.stringify({steps:[
    {title:'写摘要', acceptance:'涵盖本月目标', assignee:1, requiredRole:'编辑', dependsOn:[]},
  ], notes:[]})
  const proposal = await suggestPlan(input, planner)
  assert.equal(proposal.steps[0].assigneeId, 'writer')
  assert.equal(calls[0].model, 'planner')
  assert.equal(calls[0].tools, undefined)
  assert.match(calls[0].messages[0].content, /^列清验收方式\n[\s\S]*不得派工或声称已执行/)
  assert.deepEqual(history('planning').map(r => [r.operation, r.version, r.status]), [['分工草稿', 2, 'succeeded']])
  assert.deepEqual(history('manager'), [])
})
