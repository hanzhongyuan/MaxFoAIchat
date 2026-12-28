import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { learningManifest } from '../src/harness/skills/index.ts'
import { installation } from '../src/host/config.ts'
import { Learning } from '../src/host/learning.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, Settings, SkillDetail, TaskView } from '../src/shared/api.ts'

const endpoint = 'http://127.0.0.1:11434/v1'
const model = 'inbox'
const draft = {
  name: '批号去重', description: '核对重复批号', instructions: '仅输出重复批号',
  sample: 'K31,B04,M19,K31,B04', expected: 'K31,B04',
}
const reply = (content: string, finish: string | null = 'stop') => Response.json({
  choices: [{ message: { role: 'assistant', content }, finish_reason: finish }],
})
const ref = ({ id, revision }: SkillDetail) => ({ id, revision })

test('桌面试跑遵守本机端口期限，超时保留选用版，原请求重放不补发，重新确认才复测原稿', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'skill-deadline-'))
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const config = installation(join(dir.path, 'desktop'), 'embedded')
  const requests: string[] = []
  const aborted: string[] = []
  const started = Promise.withResolvers<void>()
  config.modelPort = { timeoutMs: 400, fetch: async (url, init) => {
    assert.equal(String(url), endpoint + '/chat/completions')
    assert.equal(init?.redirect, 'error')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, model)
    assert.equal(body.tools, undefined)
    assert.deepEqual(body.messages.map((m: {role:string}) => m.role), ['system','user'])
    assert.equal(body.messages[1].content, draft.sample)
    requests.push(new Headers(init?.headers).get('X-Client-Request-Id')!)
    if ([2, 4].includes(requests.length)) {
      if (requests.length === 4) started.resolve()
      const signal = init!.signal!
      try { await delay(4_000, undefined, { signal }) }
      finally { if (signal.aborted) aborted.push(signal.reason.name) }
    }
    return reply(draft.expected)
  } }
  const session = new Session(config, cloud)
  t.after(async () => { await session.close(); config.master.fill(0); db.close(); dir.remove() })
  const account = { username: 'deadline', password: randomUUID() }
  const call = (action: string, input: Input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  const skill = async (action: string, input: Input) => (await call('skill.' + action, input)).result as SkillDetail
  await call('register', account)
  const {data} = await call('agent.create', {name:'小禾', role:'仓库对账员'})
  const settings = data.settings!
  await call('settings.save', {settings:{...settings, model:{...settings.model, provider:'local', roles:['planning'], model, endpoint}}})
  const v1 = await skill('save', {agentId:data.agents[0].id, scopeId:data.session!.accountId, ...draft})
  assert.equal((await skill('trial', ref(v1))).activeRevision, 1)
  const v2 = await skill('save', {...ref(v1), ...draft, instructions:'重复项按首次出现顺序排列'})
  const input = {...ref(v2), requestId:randomUUID()}
  const pending = await skill('trial', input)
  assert.deepEqual(aborted, ['TimeoutError'])
  assert.deepEqual([pending.status, pending.activeRevision, pending.canTrial], ['试跑未完成', 1, true])
  assert.match(pending.trialHint!, /超时/)
  assert.deepEqual(pending.checks.map(check => check.passed), [null])
  assert.ok(!pending.history[0].retainedBy.includes('试跑引用'))
  assert.deepEqual(await skill('trial', input), pending)
  assert.equal(requests.length, 2)
  await call('logout')
  await call('login', account)
  assert.deepEqual(await skill('get', ref(v2)), pending)
  const accepted = await skill('trial', ref(v2))
  assert.deepEqual([accepted.status, accepted.revision, accepted.activeRevision], ['已启用', 2, 2])
  assert.equal(requests.length, 3)
  const v3 = await skill('save', {...ref(v2), ...draft})
  const trial = skill('trial', ref(v3))
  await started.promise
  const [closed, logout] = await Promise.allSettled([trial, call('logout')])
  assert.equal(logout.status, 'fulfilled')
  assert.equal(closed.status, 'rejected')
  assert.deepEqual(aborted, ['TimeoutError','AbortError'])
  await call('login', account)
  const interrupted = await skill('get', ref(v3))
  assert.equal(interrupted.status, '试跑未完成')
  assert.match(interrupted.trialHint!, /中断/)
  assert.deepEqual([interrupted.activeRevision, interrupted.canTrial, interrupted.checks[0].passed], [2, true, null])
  assert.ok(!interrupted.history[0].retainedBy.includes('试跑引用'))
  assert.equal(requests.length, 4)
  assert.equal((await skill('trial', ref(v3))).activeRevision, 3)
  assert.equal(new Set(requests).size, 5)
})

const agent: Agent = {id:'writer', name:'小禾', role:'对账', ownerId:'me', ownerName:'本人', shared:false}
function fixture(fetch: typeof globalThis.fetch, localAccess?: () => boolean) {
  const db = new SqliteStore()
  const settings: Settings = {
    workspace:'', notifications:false, retryCount:3, retentionDays:7, skillDepth:8,
    model: {provider:'local', model, endpoint, roles:['planning'], effort:'default'},
  }
  const learning = new Learning(db, {accountId:'me', agents:() => [agent], settings:() => settings, fetch, localAccess})
  const skill = async (action: string, input: Input) => {
    const result = await learning.command('skill.' + action, {requestId:randomUUID(), ...input})
    assert.ok(!Array.isArray(result))
    return result
  }
  return {db, settings, learning, skill, close:async () => { await learning.close(); db.close() }}
}

test('经验技能退出时只记录中断，不能继续查看、启用或在重登后自动补跑', async t => {
  let allowed = true
  let calls = 0
  const {db, learning, settings, close} = fixture(async () => {
    calls++
    allowed = false
    learning.interrupt()
    return reply('## 进展\n样例17\n## 风险\n样例18')
  }, () => allowed)
  t.after(close)
  const observe = (host: Learning, month: number) => {
    const task: TaskView = { id:'monthly-' + month, assigneeId:agent.id, title:month + ' 月月报',
      text:'## 进展\n已完成 ' + month + ' 项\n## 风险\n无', version:'v1', status:'accepted', dependsOn:[] }
    return host.observe({conversationId:'team', goal:'月报', status:'active', tasks:[task], events:[]}, task, 'accepted')
  }
  await observe(learning, 1)
  await observe(learning, 2)
  assert.equal(calls, 1)
  assert.equal(learningManifest(db).trialsInProgress, 0)
  assert.deepEqual(learning.list(), [])
  await assert.rejects(learning.command('skill.search', {}), /离线授权不可用/)
  await learning.close()
  const restored = new Learning(db, {accountId:'me', agents:() => [agent], settings:() => settings,
    fetch:async () => { calls++; return reply('不应补跑') }})
  try {
    await observe(restored, 2)
    assert.equal(calls, 1)
    const row = await restored.command('skill.get', {id:restored.list()[0].id})
    assert.ok(!Array.isArray(row))
    assert.deepEqual([row.status, row.activeRevision, row.canTrial], ['试跑未完成', undefined, true])
    assert.match(row.trialHint!, /中断/)
    assert.deepEqual(row.checks.map(check => check.passed), [null, null])
  } finally { await restored.close() }
})

test('中断、截断和模型不可用均无样例判分，完整的错误回答才要求修订', async t => {
  const responses = [
    () => { throw new Error('不可外露的传输信息') },
    () => reply(draft.expected, 'length'),
    () => reply(draft.expected, null),
    () => Response.json({error:'不可外露的配置详情'}, {status:404}),
    () => reply('真正的错误回答'),
  ]
  let calls = 0
  const {db, learning, skill, close} = fixture(async () => responses[calls++]())
  t.after(close)
  const row = await skill('save', {agentId:agent.id, scopeId:'me', ...draft})
  for (const [index, reason] of [/中断/, /完整/, /中断/, /不可用/].entries()) {
    const detail = await skill('trial', ref(row))
    assert.equal(detail.status, '试跑未完成')
    assert.match(detail.trialHint!, reason)
    assert.ok(!JSON.stringify(detail).includes('不可外露'))
    assert.deepEqual([detail.revision, detail.activeRevision, detail.canTrial, detail.checks[0].passed], [1, undefined, true, null])
    assert.equal(calls, index + 1)
    assert.equal(learningManifest(db).trialsInProgress, 0)
    assert.deepEqual(learning.suggest(agent.id, 'me', draft.name), [])
  }
  const failed = await skill('trial', ref(row))
  assert.deepEqual([failed.status, failed.canTrial, failed.checks[0].passed], ['试跑未通过', false, false])
  await assert.rejects(skill('trial', ref(row)), /修改/)
  assert.equal(calls, 5)
  assert.equal(learningManifest(db).observations, 0)
})

for (const wrong of [false, true]) {
  test('经验试跑第二项中断时保留完整判分及案例数，首项' + (wrong ? '错误须修订' : '正确可再次试跑'), async t => {
    const calls: string[] = []
    const {db, learning, skill, close} = fixture(async (_, init) => {
      const prompt = JSON.parse(String(init?.body))
      calls.push(prompt.messages[1].content)
      if (calls.length === 2) throw new Error('断流')
      if (wrong) return reply('首项核对错误')
      const fields: {name:string;value:string}[] = JSON.parse(calls.at(-1)!)
      return reply(fields.reverse().map(f => '## ' + f.name + '\n' + (f.value || '未提供')).join('\n'))
    })
    t.after(close)
    const observe = (month: number) => {
      const task: TaskView = { id: 'month' + month, assigneeId:agent.id, title:month + ' 月月报',
        text:'## 进展\n私人资料 ' + month + '\n## 风险\n无', version:'v1', status:'accepted', dependsOn:[] }
      return learning.observe({conversationId:'team', goal:'月报', status:'active', tasks:[task], events:[]}, task, 'accepted')
    }
    await observe(1)
    await observe(2)
    await observe(2)
    const row = await skill('get', {id:learning.list()[0].id})
    assert.equal(calls.length, 2)
    assert.deepEqual(row.checks.map(check => check.passed), [!wrong, null])
    assert.equal(row.status, wrong ? '试跑未通过' : '试跑未完成')
    assert.equal(row.canTrial, !wrong)
    assert.match(learning.suggest(agent.id, 'team', '月报')[0], /2 成，0 败/)
    assert.equal(learningManifest(db).observations, 2)
    assert.equal(learningManifest(db).trialsInProgress, 0)
    if (wrong) await assert.rejects(skill('trial', ref(row)), /未通过/)
    else {
      const retried = await skill('trial', ref(row))
      assert.deepEqual([retried.revision, retried.activeRevision, retried.status], [1, 1, '已启用'])
      assert.deepEqual(retried.checks.map(check => check.passed), [true, true])
      assert.equal(calls.length, 4)
      assert.match(learning.suggest(agent.id, 'team', '月报')[0], /可选技能/)
    }
    assert.equal(learningManifest(db).observations, 2)
    assert.ok(!JSON.stringify(calls).includes('私人资料'))
  })
}
