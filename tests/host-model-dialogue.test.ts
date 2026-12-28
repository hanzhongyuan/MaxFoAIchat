import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, ModelReconnect } from '../src/shared/api.ts'
import type { SystemRoleHistory, SystemRoleProfile } from '../src/shared/system-roles.ts'
import { systemRoleIds } from '../src/shared/system-roles.ts'

type Turn = {
  messages: { role: string, content: string }[]
  tools?: unknown[]
  progress?: (p?: ModelReconnect) => void
  complete: (content: string) => void
}

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'turn-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const saved = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  saved.requireModelSetup = true
  const turns: Turn[] = []
  saved.modelPort = { fetch: async (url, init, progress) => {
    assert.equal(String(url), 'https://chat.invalid/v1/chat/completions')
    const { messages, tools, model } = JSON.parse(String(init?.body))
    const gate = Promise.withResolvers<string>()
    turns.push({messages, tools, progress, complete: gate.resolve})
    const content = await gate.promise
    return Response.json({ model, choices: [{message:{ role:'assistant', content },finish_reason:'stop'}] })
  }}
  const session = new Session(saved, cloud)
  t.after(async () => {
    for (const turn of turns) turn.complete('已结束')
    await session.close()
    db.close()
    dir.remove()
  })
  const call = async (action: string, input: Input = {}) => (await session.call(action,
    action.startsWith('model.') ? input : {requestId:randomUUID(), ...input})).data
  await call('register', {username:'群聊联调',password:randomUUID()})
  await call('model.configure', {model:{provider:'api',endpoint:'https://chat.invalid/v1',model:'daily',effort:'low',roles:['chat']},
    apiKey:randomUUID()})
  const owned = await call('agent.create', {name:'小满',role:'通用助手',profile:{instructions:'私人提示不带入管理员答复'}})
  const agentId = owned.conversations.find(r=>r.id===owned.activeId)!.agentIds[0]
  const group = await call('create',{kind:'project',title:'项目群',goal:'本地目标不出现在群问答',agentIds:[agentId]})
  const conversationId = group.activeId!
  const send = (text:string, other:Input={}) => call('send',{conversationId,text,...other})
  async function until(ready:(data:AppState)=>unknown) {
    const end = Date.now()+10_000
    let state:AppState
    do {
      state = await call('state')
      if(ready(state))return state
      await delay(30)
    } while (Date.now()<end)
    assert.fail(JSON.stringify({calls:turns.length,messages:state.messages.map(m=>m.text),tasks:state.projects[0]?.tasks}))
  }
  const command = async <T>(action:string,input:Input={}) =>
    (await session.call(action,{requestId:randomUUID(),...input})).result as T
  return {call,command,agentId,conversationId,send,until,turns}
}

test('系统好友工作指令按岗位读取，调用历史可查看当时的版本并区分本地进度查询',async t=>{
  const {command,send,until,turns,agentId}=await fixture(t)
  const profiles=await command<SystemRoleProfile[]>('system.list')
  assert.deepEqual(profiles.map(p=>p.id),systemRoleIds)
  const selected=(role:string)=>profiles.find(p=>p.id===role)!
  const history=(role:string)=>command<SystemRoleHistory>('system.history',{role})
  const custom='群内咨询先列三项需要核对的事实'
  const profile=await command<SystemRoleProfile>('system.save',{
    role:'manager',expectedVersion:selected('manager').version,instructions:custom,
  })
  const chat=await command<SystemRoleProfile>('system.save',{
    role:'chat',expectedVersion:selected('chat').version,instructions:'用短句列出产品建议',
  })
  await send('请帮我分析选型可行性')
  await until(()=>turns.length===1)
  assert.match(turns[0].messages[0].content,/三项需要核对的事实/)
  assert.doesNotMatch(turns[0].messages[0].content,/用短句列出产品建议/)
  const live=(await history('manager')).entries[0]
  assert.equal(live.status,'running')
  assert.equal(live.kind,'model')
  assert.equal(live.version,profile.version)
  assert.equal(live.model,'daily')
  assert.equal((await history('chat')).entries.length,0)
  turns[0].complete('首先核对资料、支持范围和预算。')
  await until(s=>s.messages.some(m=>m.manager&&m.text.includes('支持范围')))
  await command('system.reset',{role:'manager',expectedVersion:profile.version})
  await send('@管理员 报告一下当前项目进度')
  const manager=await history('manager')
  assert.equal(manager.entries[0].kind,'local')
  assert.equal(manager.entries[0].status,'succeeded')
  assert.equal(manager.entries[1].id,live.id)
  assert.equal(manager.entries[1].status,'succeeded')
  assert.equal(manager.profile.customized,false)
  assert.equal((await command<SystemRoleProfile>('system.version',{role:'manager',version:live.version})).instructions,custom)
  assert.doesNotMatch(JSON.stringify(manager.entries),/选型可行性|支持范围|三项需要核对|https:/)
  await send('整理成一份备忘',{agentId})
  await until(()=>turns.length===2)
  assert.match(turns[1].messages[0].content,/用短句列出产品建议/)
  assert.doesNotMatch(turns[1].messages[0].content,/三项需要核对的事实/)
  turns[1].complete('[[BLOCKED]]\n来源暂缺，请补充报价单。')
  const failed=await until(s=>s.projects[0].tasks[0]?.canSupplement)
  const task=failed.projects[0].tasks[0]
  assert.equal(task.status,'failed')
  assert.equal(task.version,undefined)
  assert.match(task.reason!,/来源暂缺/)
  const work=await history('chat')
  assert.equal(work.entries.length,1)
  assert.equal(work.entries[0].version,chat.version)
  assert.equal(turns.length,2)
})

test('未点名的群内咨询交给管理员模型，进度和断线状态临时显示，追问带上已发表的问答',async t=>{
  const {send,until,turns}=await fixture(t)
  const first='帮我分析一下，有没有 AI 社区的聊天软件'
  const text='先按频道、群聊和智能体协作三种使用场景来比较。'
  await send(first)
  const working=await until(s=>turns.length===1&&s.projects[0].managerReply)
  assert.equal(working.projects[0].managerReply?.requestId,working.messages.find(m=>m.text===first)?.id)
  assert.equal(working.projects[0].managerReply?.reconnecting,undefined)
  assert.equal(working.projects[0].tasks.length,0)
  assert.equal(turns[0].tools?.length??0,0)
  assert.equal(turns[0].messages.at(-1)?.content,first)
  assert.doesNotMatch(JSON.stringify(turns[0].messages),/私人提示|本地目标/)
  turns[0].progress?.({attempt:1,total:4})
  await until(s=>s.projects[0].managerReply?.reconnecting?.attempt===1)
  turns[0].progress?.()
  await until(s=>s.projects[0].managerReply&&!s.projects[0].managerReply.reconnecting)
  turns[0].complete(text)
  const answered=await until(s=>!s.projects[0].managerReply&&s.messages.some(m=>m.manager&&m.text===text))
  assert.equal(answered.messages.find(m=>m.text===text)?.replyTo,working.projects[0].managerReply?.requestId)
  const follow='看看都有哪些产品，都有什么功能'
  await send(follow)
  await until(s=>turns.length===2&&s.projects[0].managerReply)
  assert.deepEqual(turns[1].messages.slice(-3).map(m=>m.content),[first,text,follow])
  turns[1].complete('下一步逐项核对三个候选产品的功能。')
  const done=await until(s=>!s.projects[0].managerReply&&s.messages.filter(m=>m.manager).length===2)
  assert.equal(done.projects[0].tasks.length,0)
  assert.equal(turns.length,2)
  assert.doesNotMatch(JSON.stringify(done.messages),/正在工作中|正在重新连接/)
})

test('天气追问在群里引用原指派，群内回复回到小满同一任务，详情修订不向群内发正文',async t=>{
  const {send,until,turns,call,conversationId,agentId}=await fixture(t)
  const title='帮我查询一下明天天气怎么样'
  await send(title,{agentId})
  const active=await until(s=>turns.length===1&&s.projects[0].tasks[0]?.thinking)
  assert.ok(turns[0].messages.some(m=>m.content.includes('[[NEEDS_INPUT]]')))
  const source = active.messages.find(m=>m.text===title)!
  const question='需要查询哪个城市的天气？'
  turns[0].complete('[[NEEDS_INPUT]]\n'+question)
  const asked=await until(s=>s.projects[0].tasks[0]?.questionMessageId)
  const task=asked.projects[0].tasks[0]
  assert.equal(task.status,'awaitingReply')
  assert.equal(task.version,'q1')
  assert.equal(task.thinking,undefined)
  const message=asked.messages.find(m=>m.id===task.questionMessageId)!
  assert.equal(message.agentId,agentId)
  assert.equal(message.text,question)
  assert.equal(message.replyTo,source.id)
  const base={conversationId,taskId:task.id,version:task.version}
  await assert.rejects(call('project.accept',base))
  await assert.rejects(call('project.reply',{...base,expectedAssigneeId:agentId,text:'广州',replyMessageId:message.id}))
  const quote={questionTaskId:task.id,replyTo:message.id,requestId:randomUUID()}
  await assert.rejects(send('广州',{...quote,questionTaskId:randomUUID()}))
  await assert.rejects(send('广州',{...quote,agentId}))
  await send('广州',quote)
  await until(s=>turns.length===2&&s.projects[0].tasks[0]?.thinking)
  assert.match(JSON.stringify(turns[1].messages),/广州/)
  await send('广州',quote)
  const summary='按题给的演练资料，广州明天上午有雨。'
  turns[1].complete('[[RESULT]]\n'+summary)
  const done=await until(s=>s.projects[0].tasks[0]?.status==='submitted'&&s.messages.some(m=>m.text===summary))
  assert.equal(done.projects[0].tasks.length,1)
  assert.equal(done.projects[0].tasks[0].version,'v1')
  assert.equal(done.projects[0].tasks[0].id,task.id)
  assert.equal(done.messages.filter(m=>m.text==='广州').length,1)
  assert.equal(done.messages.find(m=>m.text===summary)?.replyTo,done.messages.find(m=>m.text==='广州')?.id)
  await assert.rejects(send('覆盖旧的回复',{...quote,requestId:randomUUID()}))
  await call('project.reply',{...base,version:'v1',expectedAssigneeId:agentId,text:'私有补充，改为室内方案'})
  await until(s=>turns.length===3&&s.projects[0].tasks[0]?.thinking)
  assert.match(JSON.stringify(turns[2].messages),/私有补充/)
  turns[2].complete('[[RESULT]]\n室内方案用会场乙。')
  const revised=await until(s=>s.projects[0].tasks[0]?.version==='v2'&&s.messages.some(m=>m.text.includes('v2')))
  assert.equal(revised.projects[0].tasks[0].text,'室内方案用会场乙。')
  assert.doesNotMatch(JSON.stringify(revised.messages),/私有补充|会场乙|NEEDS_INPUT|RESULT/)
  assert.equal(turns.length,3)
})
