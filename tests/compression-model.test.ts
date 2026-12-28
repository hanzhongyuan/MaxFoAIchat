import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { ContextBuilder, type ContextOptions } from '../src/harness/context/index.ts'
import { TemporaryCopies } from '../src/harness/copies/index.ts'
import { LoopGuard } from '../src/harness/runtime/index.ts'
import { installation } from '../src/host/config.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { generationId } from '../src/host/jobs.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import { coreAgents } from '../src/shared/system-agents.ts'

const passage = '上期记录，尚未确认。'.repeat(1700)
const summary = '上期数据待确认。'
const question = '这个月的独立问题'
const endpoint = 'https://summary.invalid/team/v1'
const local = 'http://127.0.0.1:11434/v1'
type Request = { model:string, reasoning_effort:string, tools?:unknown, messages:{role:string, content:string}[] }
const reply = (model:string, content:string) => Response.json({
  model, choices:[{message:{role:'assistant', content}, finish_reason:'stop'}],
})

test('真实会话仅在跨过压缩门槛后发送历史段，使用压缩岗位的服务、密钥和强度', async t => {
  const root = join(process.cwd(), '.cache')
  mkdirSync(root, {recursive:true})
  const dir = mkdtempDisposableSync(join(realpathSync.native(root), 'compress-'))
  const database = new SqliteStore()
  const key = randomUUID()
  const seen: {url:string, authorized:boolean, request:Request}[] = []
  const config = installation(join(dir.path, 'owner'), 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  config.modelPort = { fetch:async (url, init) => {
    const request:Request = JSON.parse(String(init?.body))
    seen.push({url:String(url), authorized:new Headers(init?.headers).get('authorization') === 'Bearer ' + key, request})
    return reply(request.model, request.model === 'digest' ? summary : '已收到' + seen.length)
  }}
  const session = new Session(config, createCloud(database))
  t.after(async () => { await session.close(); database.close(); dir.remove() })
  await session.call('register', {username:'test-' + randomUUID(), password:randomUUID()})
  const first = await session.call('model.configure', {
    model:{provider:'local', model:'writer', endpoint:local, effort:'low', roles:['chat']},
  })
  const original = first.data.modelCatalog!
  const second = await session.call('model.save', {revision:original.revision, apiKey:key,
    profile:{name:'历史摘要', provider:'api', model:'digest', endpoint, effort:'medium'}})
  const catalog = second.data.modelCatalog!
  const profileId = catalog.profiles.find(item => item.model === 'digest')!.id
  await session.call('model.assign', {revision:catalog.revision, assignments:{
    chat:original.assignments.chat, compression:{profileId, effort:'high'},
  }})
  const created = await session.call('agent.create',{name:'小程', role:'写作', requestId:randomUUID()})
  const conversationId = created.data.activeId
  async function ask(text:string, expected:string) {
    let {data} = await session.call('send', {conversationId, text, requestId:randomUUID()})
    const until = Date.now() + 12_000
    while (!data.messages.some(m => m.agentId && m.text === expected)) {
      if (data.notice) throw new Error(data.notice)
      if (Date.now() > until) assert.fail('未收到答复')
      await delay(20)
      data = (await session.call('state', {})).data
    }
  }
  await ask(passage, '已收到1')
  assert.equal(seen.length, 1)
  await ask(question, '已收到3')
  assert.deepEqual(seen.map(({url,authorized,request}) => [url, authorized, request.model, request.reasoning_effort]), [
    [local + '/chat/completions', false, 'writer', 'low'],
    [endpoint + '/chat/completions', true, 'digest', 'high'],
    [local + '/chat/completions', false, 'writer', 'low'],
  ])
  const helper = seen[1].request
  assert.equal(helper.tools, undefined)
  assert.deepEqual(helper.messages.map(m => m.role), ['system', 'user'])
  const instruction = coreAgents.compression.instructions
  assert.equal(helper.messages[0].content, '仅摘要指定段落，保留必要原句、条件、不确定性和失败信息。\n' + instruction)
  assert.equal(helper.messages[0].content.split(instruction).length, 2)
  assert.equal(JSON.parse(helper.messages[1].content).text, passage)
  assert.ok(!seen[2].request.messages.some(m => m.content.includes(instruction)))
  assert.doesNotMatch(JSON.stringify(helper), /独立问题|已收到|小程|find_tool|writer|profileId|写作/)
  const prompt = JSON.stringify(seen[2].request.messages)
  assert.match(prompt, /上期数据待确认。.*摘要 · 原文引用/)
  assert.ok(prompt.includes(question) && !prompt.includes(passage))
})

type Input = Parameters<Intelligence['answer']>[0]
async function fixture(t:TestContext) {
  const store = new SqliteStore()
  const settings:Settings = {
    workspace:process.cwd(), notifications:false, retryCount:0, skillDepth:8, retentionDays:7,
    model:{provider:'local', endpoint:local, model:'writer', effort:'default', roles:['chat', 'compression'],
      overrides:{compression:{model:'digest', effort:'high'}}},
  }
  const seen:Request[] = []
  const owner = { id:'writer', ownerId:'owner', name:'小程', role:'写作', ownerName:'本人', shared:false }
  const rights = {current:() => true, authorize:async () => true}
  let helper = () => reply('digest', summary)
  let writer = () => reply('writer', '已答复')
  const brain = new Intelligence(store, {
    accountId:owner.ownerId, deviceId:'computer', settings:() => settings, agents:() => [owner], canRun:() => true,
    memory:async () => ['私有记忆'], suggestions:() => ['经验材料'],
    attachment:async () => ({kind:'evidence', scope:owner.ownerId, id:'source', version:'1', text:'文件内容'}),
    modelPort:{fetch:async (_,init) => {
      const request:Request = JSON.parse(String(init?.body))
      seen.push(request)
      return request.model === 'digest' ? helper() : writer()
    }},
  })
  await brain.start()
  t.after(async () => { await brain.close(); store.close() })
  const input = (patch:Partial<Input> = {}):Input => ({
    actorId:owner.id, scopeId:owner.ownerId, requestId:randomUUID(), prompt:question,
    history:[{text:passage,status:'sent'}], ...patch,
  })
  const ask = (patch:Partial<Input> = {}) => brain.answer(input(patch), undefined, rights)
  return {store, brain, settings, owner, rights, input, ask, seen,
    setHelper:(fn:typeof helper) => { helper = fn }, setWriter:(fn:typeof writer) => { writer = fn }}
}

test('短对话、未授权岗位、委托、隔离、附件与未能核对会话的请求不调用压缩模型', async t => {
  const {brain, settings, input, ask, seen} = await fixture(t)
  await ask({history:[{text:'之前的消息'.repeat(200),status:'sent'}]})
  await ask({isolated:true})
  await ask({privateOnly:true})
  await ask({scopeId:'project', taskId:'report'})
  await ask({scopeId:'project'})
  await ask({sourceMessageId:'attachment'})
  await ask({history:[{text:passage,agentId:'other',status:'sent'}]})
  await brain.answer(input())
  settings.model.roles = ['chat']
  await ask()
  assert.equal(seen.length, 9)
  assert.ok(seen.every(call => call.model === 'writer'))
  assert.match(JSON.stringify(seen.at(-1)), /原文引用/)
})

test('撤权、变更模型、失去回执或模型不符时终止压缩，不把失效摘要交给对话模型', async t => {
  const {settings, rights, ask, seen, setHelper} = await fixture(t)
  rights.authorize = async () => false
  await assert.rejects(ask(), /历史摘要未完成/)
  assert.equal(seen.length, 0)
  rights.authorize = async () => true
  setHelper(() => reply('other', '错误服务'))
  await assert.rejects(ask(), /历史摘要未完成/)
  setHelper(() => { throw new Error('模拟断线') })
  await assert.rejects(ask({history:[{text:passage,status:'sent'},{text:passage,status:'sent'}]}), /历史摘要未完成/)
  setHelper(() => { settings.model.roles = ['chat']; return reply('digest', '无效摘要') })
  await assert.rejects(ask(), /历史摘要未完成/)
  assert.deepEqual(seen.map(r => r.model), ['digest', 'digest', 'digest'])
  settings.model.roles.push('compression')
  setHelper(() => reply('digest', summary))
  assert.equal(await ask(), '已答复')
})

test('压缩和回答均计入原循环保护，独立压缩请求不包含记忆、经验或当前问题', async t => {
  const {brain, input, rights, store, seen} = await fixture(t)
  const request = input()
  assert.equal(await brain.answer(request, undefined, rights), '已答复')
  assert.deepEqual(seen.map(r => r.model), ['digest','writer'])
  assert.doesNotMatch(JSON.stringify(seen[0]), /私有记忆|经验材料|独立问题|find_tool/)
  assert.match(JSON.stringify(seen[1]), /私有记忆/)
  assert.equal(new LoopGuard(store).inspect(generationId(request)).work.used.models, 2)
})

test('压缩岗位只接收该段原文，日期、修订前后值、单位和有效数字能逐字进入当前上下文', async t => {
  const { ask, seen, setHelper } = await fixture(t)
  const correction = '2026-12-28，原计划 2.00 m³/h 已撤销，改为小于 1.80 m³/h，待核实。'
  const original = passage + correction
  setHelper(() => reply('digest', correction))
  await ask({history:[{text:original,status:'sent'},{text:'其他历史段落',status:'sent'},
    {text:'未发草稿 1.99 m³/h',status:'pending'},{text:'失败消息',status:'failed'}]})
  assert.deepEqual(seen.map(r => r.model), ['digest', 'writer'])
  const source = JSON.parse(seen[0].messages[1].content)
  assert.equal(source.text, original)
  assert.doesNotMatch(seen[0].messages[1].content, /其他历史段落|私有记忆|经验材料|独立问题/)
  assert.doesNotMatch(JSON.stringify(seen), /未发草稿|失败消息|1\.99 m³/)
  assert.ok(seen[1].messages.some(m => m.content.includes(correction) && m.content.includes('原文引用')))
})

test('岗位指令计入摘要容量和复用条件，禁止遗漏调用方指定保留的有效数字', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const copies = new TemporaryCopies(store, {accountId:'owner', deviceId:'pc', authorize:()=>true})
  const scope = {workId:'work', runId:'run', actorId:'a', model:'writer', protocol:'chat',
    audience:['owner'], window:1200, reserve:200}
  const value = '1.80 m³/h'
  const block = {id:'s',version:'1',kind:'completed' as const,text:'原'.repeat(850) + value, preserve:[value]}
  const seen:string[] = []
  function run(instruction:string, answer=value) {
    const options:ContextOptions = {
      copies, authorize:()=>true,
      compressionModel:{model:'reader',protocol:'chat',window:1600,reserve:100,instruction},
      estimate:req=>req.messages.reduce((n, m)=>n + m.content.length, 0),
      summarize:(_, helper, _id, request)=>{
        assert.ok(!('instruction' in helper))
        seen.push(request.messages[0].content)
        return answer
      },
    }
    return new ContextBuilder(store, options).build(scope, [block])
  }
  assert.ok((await run('长'.repeat(700))).gaps.some(g=>g.blocking && g.reason==='capacity'))
  assert.equal(seen.length, 0)
  assert.deepEqual((await run('保留精度')).compressed, ['s'])
  assert.deepEqual((await run('保留精度')).reused, ['s'])
  assert.ok((await run('保留精度及单位', '1.8 m³/h')).gaps.some(g=>g.blocking && g.reason==='compression'))
  assert.deepEqual((await run('保留精度及单位')).compressed, ['s'])
  assert.deepEqual(seen.map(s=>s.split('\n').at(-1)), ['保留精度','保留精度及单位','保留精度及单位'])
})

const lookup = () => Response.json({model:'writer', choices:[{finish_reason:'tool_calls', message:{role:'assistant',
  tool_calls:[{id:'lookup', type:'function', function:{name:'find_tool',
    arguments:JSON.stringify({service:'maxfo.featured', name:'calculate'})}}],
}}]})

test('同一轮工具查找后重新构建上下文，复用已核验的历史摘要', async t => {
  const {ask, seen, setWriter} = await fixture(t)
  setWriter(() => {
    setWriter(() => reply('writer', '已答复'))
    return lookup()
  })
  assert.equal(await ask(), '已答复')
  assert.deepEqual(seen.map(r => r.model), ['digest', 'writer', 'writer'])
  for (const r of seen.slice(1)) assert.ok(JSON.stringify(r.messages).includes(summary))
  assert.equal(seen[2].messages.at(-1)?.role, 'tool')
})

test('工具查找期间改变压缩岗位的推理强度，禁止复用旧摘要或中途改用新配置', async t => {
  const {ask, seen, setWriter, settings} = await fixture(t)
  setWriter(() => {
    settings.model.overrides!.compression.effort = 'low'
    return lookup()
  })
  await assert.rejects(ask(), /历史摘要未完成/)
  assert.deepEqual(seen.map(r => r.model), ['digest', 'writer'])
})

test('摘要失败后已留存的历史原文仍按本次会话的临时副本期限清理', async t => {
  const {brain, input, rights, owner, store, settings, setHelper} = await fixture(t)
  setHelper(() => { throw new Error('模拟断线') })
  const request = input()
  await assert.rejects(brain.answer(request, undefined, rights), /历史摘要未完成/)
  const workId = generationId(request)
  const copies = new TemporaryCopies(store, {accountId:owner.ownerId, deviceId:'computer', authorize:() => true})
  const {items} = copies.page({workId, actorId:owner.id, runId:workId})
  assert.ok(items.length)
  assert.ok(items.every(item => item.expiresAt && item.expiresAt <= Date.now() + settings.retentionDays * 86_400_000))
})
