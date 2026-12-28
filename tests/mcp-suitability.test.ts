import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { ToolDefinition } from '../src/harness/tools/index.ts'
import type { Installation } from '../src/host/config.ts'
import { compareOffers } from '../src/host/mcp-market/compare.ts'
import { providers, providerTools } from '../src/host/mcp-market/providers.ts'
import { verifyTools } from '../src/host/mcp-market/suitability.ts'
import { capabilityNeed } from '../src/host/mcp-market/search.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import type { SystemRoleHistory } from '../src/shared/system-roles.ts'
import { materialTools } from '../src/host/featured/material-tools.ts'
import { textTools } from '../src/host/featured/text.ts'

function definition(id: string, name: string): ToolDefinition {
  const spec = providerTools(id).find(row => row.name === name)!
  return {name, description:spec.description, service:'maxfo-addon-'+id, inputSchema:spec.inputSchema,
    availability:'ready', effect:'read', ref:'private-ref-'+name, bindingRef:'internal-binding', version:'internal-version'}
}
const weather = () => definition('open-meteo', 'weather_forecast')
const clock = () => definition('world-clock', 'world_time')
const need = '按给定城市查明天的降水概率'

function fixture(t: TestContext) {
  const store = new SqliteStore()
  const systemRoles = new SystemRoles(store, 'owner')
  t.after(() => { systemRoles.close(); store.close() })
  const settings: Settings = {
    workspace:process.cwd(), notifications:false, retryCount:0, retentionDays:7, skillDepth:8,
    model:{provider:'local', endpoint:'http://127.0.0.1:11434/v1', model:'chat-model', roles:['chat'], effort:'low'},
  }
  const control = {active:true, reply:() => JSON.stringify({allowed:[2], reason:'第二项接受城市名，覆盖明天的预报。'})}
  const calls: {model:string, messages:{role:string, content:string}[], tools?:unknown}[] = []
  const port: NonNullable<Installation['modelPort']> = {fetch: async (_, init) => {
    const packet = JSON.parse(String(init?.body))
    calls.push(packet)
    return Response.json({model:packet.model, choices:[{message:{role:'assistant', content:control.reply()}, finish_reason:'stop'}]})
  }}
  const stop = new AbortController()
  const options = {store, systemRoles, port, settings:() => settings, signal:stop.signal, authorize:() => control.active}
  const history = () => (systemRoles.command('system.history', {role:'tools'}) as SystemRoleHistory).entries
  return {options, settings, control, calls, history, stop}
}

test('宽泛的单位查询保留海里和目标单位，模型能核对真实支持范围并拒绝不适用的换算器', async t => {
  const {options, calls, control} = fixture(t)
  const goal = capabilityNeed('单位换算', '远洋项目甲的航程是 7820 海里，换算成公里。')
  control.reply = () => JSON.stringify({allowed:[], reason:'该表支持英里，未列出海里。'})
  const result = await verifyTools(goal, [definition('unit-converter','convert_unit')], options)
  assert.equal(calls.length, 1)
  const body = JSON.parse(calls[0].messages[1].content)
  assert.match(body.need, /海里.*公里/)
  assert.doesNotMatch(body.need, /远洋|项目甲|7820/)
  assert.match(body.tools[0].limitations, /km.*mi/)
  assert.ok(!body.tools[0].inputSchema.properties.from.enum.includes('nmi'))
  assert.deepEqual(result.allowed, [])
  assert.equal(result.verified, true)
})

test('适用性核验按编号判断真实时区与天气能力。仅向工具管理员模型提供目标和受限的公开定义', async t => {
  const {options, calls, history} = fixture(t)
  options.systemRoles.command('system.save', {role:'tools', requestId:'one', expectedVersion:1, instructions:'先核对所需时效'})
  const time = clock(), forecast = weather()
  Object.assign(time, {args:{timezone:'private-zone'}, transcript:'private-chat', token:'private-credential'})
  Object.assign(time.inputSchema, {$id:'private-schema', examples:['private-examples']})
  Object.assign((time.inputSchema.properties as Record<string, object>).timezone, {default:'private-zone'})
  const result = await verifyTools(need, [time, forecast], options)
  assert.deepEqual(result, {verified:true, allowed:[forecast.ref], reason:'第二项接受城市名，覆盖明天的预报。'})
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.model, 'chat-model')
  assert.equal(call.tools, undefined)
  assert.match(call.messages[0].content, /^先核对所需时效\n本轮只核验工具适用性/)
  const data = JSON.parse(call.messages[1].content)
  assert.deepEqual(Object.keys(data), ['need','tools'])
  assert.equal(data.need, need)
  const [a,b] = data.tools
  assert.deepEqual([a.id,b.id], [1,2])
  assert.equal(a.service, time.service)
  assert.equal(a.name, time.name)
  assert.deepEqual(a.inputSchema.required, ['timezone'])
  assert.match(a.permission, /本机/)
  assert.match(a.output, /偏移量/)
  assert.deepEqual(b.inputSchema.oneOf.map((row:{required:string[]}) => row.required), [['city'],['latitude','longitude']])
  assert.deepEqual(b.inputSchema.properties.day.enum, ['today','tomorrow','both'])
  assert.match(b.permission, /发送地名/)
  assert.match(b.output, /降水概率/)
  assert.doesNotMatch(JSON.stringify(call), /private-|internal-|佛山|Berlin|Asia\/Shanghai|2026-01-01/)
  const entries = history()
  assert.deepEqual(entries.map(r => [r.operation,r.model,r.version,r.status]), [['工具适用性核验','chat-model',2,'succeeded']])
  assert.doesNotMatch(JSON.stringify([entries, options.store.list('harness.model.requests')]), /降水概率|第二项接受|private-|internal-/)
})

test('独立岗位核验单项和多项。空集合是有效拒绝，返回集合只按核验开始时的编号映射', async t => {
  const {settings, options, calls, control} = fixture(t)
  settings.model.roles.push('tools')
  settings.model.overrides = {tools:{model:'judge', effort:'high'}}
  const candidates = [clock(), weather()]
  const refs = candidates.map(row => row.ref)
  control.reply = () => JSON.stringify({allowed:[], reason:'时钟不提供天气。'})
  assert.deepEqual(await verifyTools(need, [candidates[0]], options), {allowed:[], verified:true, reason:'时钟不提供天气。'})
  control.reply = () => {
    candidates[0].ref = 'injected-ref'
    return JSON.stringify({allowed:[2,1], reason:'分别查询天气与当地时间。'})
  }
  const both = await verifyTools('查询天气和当地时间', candidates, options)
  assert.deepEqual(both.allowed, [refs[1], refs[0]])
  assert.equal(both.verified, true)
  assert.deepEqual(calls.map(call => call.model), ['judge','judge'])
})

test('区分直接读取已授权材料和处理传入正文，核验本身不读取材料或执行候选', async t => {
  const {options, calls, control} = fixture(t)
  const read = t.mock.fn(async () => ({text:'私人附件内容', version:'private-file-version'}))
  const tools = [materialTools(read)[0], textTools()[0]].map((tool, index) =>
    ({...tool, ref:'private-' + index, availability:'ready' as const}))
  control.reply = () => JSON.stringify({allowed:[1], reason:'可直接读取当前已获授权的文本附件。'})
  const result = await verifyTools('按行核对已选文本附件', tools, options)
  assert.deepEqual(result.allowed, ['private-0'])
  const [material, plain] = JSON.parse(calls[0].messages[1].content).tools
  assert.match(material.permission, /已授权/)
  assert.match(material.output, /原材料版本/)
  assert.match(plain.permission, /不读取附件/)
  assert.equal(read.mock.callCount(), 0)
  assert.doesNotMatch(JSON.stringify(calls), /private-|私人附件内容/)
})

test('越界编号、无效结构、重复键、替代权限、泄露敏感数据均不放行任何候选', async t => {
  const {control, options, calls} = fixture(t)
  const invalid = [
    'not-json', '{"allowed":[1],"allowed":[2],"reason":"矛盾"}',
    ...[...[null, ['1'], [1.5], [1,1], [0], [3], [1,3], [true], ['private-ref-world_time']].map(allowed => ({allowed, reason:'编号'})),
      {allowed:[1], reason:'api_key=private-data'}, {allowed:[1], reason:' '}, {allowed:[1], reason:'好', grant:true},
      {recommended:[1], reason:'错误协议'}].map(value => JSON.stringify(value)),
  ]
  for (const raw of invalid) {
    control.reply = () => raw
    const result = await verifyTools(need, [weather(), clock()], options)
    assert.equal(result.verified, false)
    assert.deepEqual(result.allowed, [])
    assert.doesNotMatch(result.reason, /private-|矛盾/)
  }
  assert.equal(calls.length, invalid.length)
})

test('缺少模型、失去授权、敏感目标和不安全定义均不能降级成程序匹配', async t => {
  const {settings, options, calls, control, history} = fixture(t)
  const reject = async (goal = need, candidates = [weather()]) => {
    const result = await verifyTools(goal, candidates, options)
    assert.deepEqual(result.allowed, [])
    assert.equal(result.verified, false)
    assert.ok(result.reason)
  }
  await reject(need, [])
  await reject(need, [weather(),weather()])
  await reject('api_key=private-query')
  await reject('user: 私人消息\nassistant: 原对话正文')
  await reject(need, [{...weather(), description:'Bearer secret-string'}])
  settings.model.roles = []
  await reject()
  settings.model.roles = ['chat']
  settings.model.provider = 'demo'
  await reject()
  settings.model.provider = 'local'
  control.active = false
  await reject()
  assert.deepEqual(calls, [])
  assert.deepEqual(history(), [])
})

test('模型调用失败、切换岗位、失去权限和中止后不能放行旧结果', async t => {
  const {options, control, settings, stop, calls} = fixture(t)
  for (const change of ['failed','route','authority','stop']) {
    control.active = true
    control.reply = () => {
      if (change === 'failed') throw new Error('private-failure')
      if (change === 'route') settings.model.model = 'new-model'
      if (change === 'authority') control.active = false
      if (change === 'stop') stop.abort()
      return JSON.stringify({allowed:[1], reason:'不能复用'})
    }
    const result = await verifyTools(need, [weather()], options)
    assert.deepEqual(result.allowed, [])
    assert.equal(result.verified, false)
    assert.doesNotMatch(result.reason, /private-failure|不能复用/)
  }
  assert.equal(calls.length, 4)
})

test('安装前比较同时使用能力目标和搜索关键词，目标不回写展示或历史', async t => {
  const {options, calls, control, history} = fixture(t)
  const search = {query:'天气预报', keyword:'weather', offers:providers.filter(o => o.id === 'open-meteo'), reason:'按关键词初筛'}
  control.reply = () => JSON.stringify({recommended:'open-meteo', reason:need + '，需发送地名。'})
  const result = await compareOffers(search, {...options, need})
  const sent = JSON.parse(calls[0].messages[1].content)
  assert.equal(sent.query, search.query)
  assert.equal(sent.need, need)
  assert.equal(result.recommended, 'open-meteo')
  assert.equal(result.keyword, 'weather')
  assert.ok(!JSON.stringify([result, history()]).includes(need))
  assert.ok(!Object.hasOwn(result, 'need'))
})
