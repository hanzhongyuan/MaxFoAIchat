import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { Session } from '../src/host/session.ts'
import { installation } from '../src/host/config.ts'
import type { AppState, Input } from '../src/shared/api.ts'

function fixture(t: TestContext) {
  // A Windows Store sandbox can provide a temp path too long for SQLite + WAL.
  const root=process.platform==='win32'&&realpathSync.native(tmpdir()).length>100?join(process.cwd(),'.cache'):tmpdir()
  mkdirSync(root,{recursive:true})
  const directory = mkdtempDisposableSync(join(root, 'maxfo-desk-'))
  const home = realpathSync.native(directory.path)
  const database = new SqliteStore(join(home,'cloud.sqlite'))
  const cloud = createCloud(database,{files:{objectRoot:join(home,'objects')}})
  const sessions = new Set<Session>()
  const start = (device:string) => {
    const session = new Session(installation(join(home,device),'embedded'),cloud)
    sessions.add(session)
    return session
  }
  t.after(async()=>{
    for (const session of sessions) await session.close()
    database.close()
    directory.remove()
  })
  return { start, database }
}

function invoke(session:Session,action:string,input:Input={}){
  return session.call(action,{requestId:randomUUID(),...input})
}
function person(username:string) {return {username,password:randomUUID()}}
async function until(session:Session, predicate:(data:AppState)=>boolean, note:string) {
  const expires=Date.now()+12_000
  let diagnostic:unknown
  do {
    const {data}=await session.call('state',{})
    if(predicate(data))return data
    diagnostic={notice:data.notice,projects:data.projects.map(p=>({status:p.status,control:p.control,
      tasks:p.tasks.map(t=>({status:t.status,reason:t.reason}))})),messages:data.messages.map(m=>[m.status,m.role])}
    await delay(40)
  }while(Date.now()<expires)
  assert.fail(note+' '+JSON.stringify(diagnostic))
}

test('桌面主链 · 注册、内置岗位、真实工具调用、幂等发送、草稿与账户隔离',async t=>{
  const {start}=fixture(t)
  const alice=person('alice')
  const first=start('laptop')
  const registration=await first.call('register',alice)
  assert.equal(registration.data.session?.username,alice.username)
  assert.ok((registration.result as {recoveryKey:string}).recoveryKey)
  assert.ok(registration.data.templates?.some(row=>row.id==='architecture'))
  const input={requestId:randomUUID(),templateId:'assistant',name:'小程',role:'通用助手'}
  const created=await first.call('agent.create',input)
  const conversationId=created.data.activeId
  assert.ok(conversationId)
  assert.equal(created.data.agents[0].templateId,'assistant')
  await first.call('agent.create',input)
  await assert.rejects(invoke(first,'agent.create',{...input,role:'其他'}))
  const message={conversationId,text:'统计字数：四个汉字',requestId:randomUUID()}
  await first.call('send',message)
  const answer=await until(first,s=>s.messages.some(m=>m.text.includes('4 个字符')),'缺少工具结果')
  assert.equal(answer.messages.length,2)
  assert.equal(answer.messages[1].replyTo,answer.messages[0].id)
  await first.call('send',message)
  await invoke(first,'draft',{conversationId,text:'明天补充',scroll:35})
  assert.equal((await first.call('state',{})).data.messages.length,2)
  const loggedOut=await first.call('logout',{})
  assert.equal(loggedOut.data.session,undefined)
  await assert.rejects(first.call('send',message))
  const second=await first.call('register',person('bob'))
  assert.deepEqual(second.data.agents,[])
  assert.deepEqual(second.data.messages,[])
  await assert.rejects(first.call('open',{conversationId}))
  await first.close()
  const reopened=await start('laptop').call('login',alice)
  assert.equal(reopened.data.conversations[0].draft,'明天补充')
  assert.equal(reopened.data.conversations[0].scroll,35)
  assert.equal(reopened.data.agents.length,1)
  assert.equal(reopened.data.messages.length,2)
})

test('P02 / P09 / P27 · 点名、核验原稿、交付、独立备份及另一设备按权限取回',async t=>{
  const {start}=fixture(t)
  const user=person('reporter')
  const session=start('desktop')
  const {result}=await session.call('register',user)
  const {data:created}=await invoke(session,'agent.create',{name:'小程',role:'报告撰写'})
  const agentId=created.agents[0].id
  const {data:room}=await invoke(session,'create',{title:'年报',kind:'project',goal:'按来源核对并生成摘要',agentIds:[agentId]})
  const conversationId=room.activeId
  assert.ok(conversationId)
  assert.ok(room.projects.find(p=>p.conversationId===conversationId))
  const cmd={conversationId,requestId:randomUUID(),text:'准备年度报告初稿',agentId}
  await session.call('send',cmd)
  const submitted=await until(session,s=>s.projects[0].tasks[0]?.status==='submitted','项目未提交')
  const candidate=submitted.projects[0].tasks[0]
  assert.ok(candidate.text?.includes(cmd.text))
  assert.equal(candidate.assigneeId,agentId)
  await session.call('send',cmd)
  const op={conversationId,taskId:candidate.id,version:candidate.version}
  const filename='年度报告.md'
  await assert.rejects(invoke(session,'project.deliver',{...op,filename}))
  await assert.rejects(invoke(session,'project.accept',{...op,version:'v1000'}))
  const {data:accepted}=await invoke(session,'project.accept',op)
  assert.equal(accepted.projects[0].tasks.length,1)
  assert.equal(accepted.projects[0].tasks[0].status,'accepted')
  assert.ok(!readdirSync(accepted.settings!.workspace).includes(filename))
  const delivery={...op,requestId:randomUUID(),filename,backup:true}
  const response=await session.call('project.deliver',delivery)
  assert.equal(response.data.projects[0].tasks[0].status,'delivered')
  const original=readFileSync(join(accepted.settings!.workspace,filename),'utf8')
  assert.equal(original,candidate.text)
  const repeated=await session.call('project.deliver',delivery)
  assert.deepEqual(repeated.result,response.result)
  assert.equal((response.result as {backup:string}).backup,'verified')
  const replacement=start('replacement')
  const logged=await replacement.call('login',user)
  assert.ok(logged.data.session?.locked)
  await assert.rejects(replacement.call('backup.list',{}))
  await replacement.call('unlock',{recoveryKey:(result as {recoveryKey:string}).recoveryKey})
  const backups=(await replacement.call('backup.list',{})).result as {id:string,name:string}[]
  assert.equal(backups.length,1)
  assert.equal(backups[0].name,filename)
  const file=(await replacement.call('backup.download',{id:backups[0].id})).result as {base64:string}
  assert.equal(Buffer.from(file.base64,'base64').toString(),original)
  const csv=(await session.call('records.export',{query:'确认交付'})).result as string
  assert.match(csv,/确认交付/u)
  assert.ok(!csv.includes(cmd.text))
})

test('桌面主链 · 好友双向授权、消息与附件跨账户解密、归档唤醒和群公告',async t=>{
  const {start,database}=fixture(t)
  const a=start('office')
  const b=start('home')
  const alice=person('alice'),bob=person('bob')
  const self=(await a.call('register',alice)).data.session!
  const friend=(await b.call('register',bob)).data.session!
  await assert.rejects(invoke(a,'create',{kind:'direct',memberIds:[friend.accountId]}))
  await invoke(a,'friend.request',{username:bob.username})
  const request=(await b.call('state',{})).data.requests.find(r=>r.from.accountId===self.accountId)
  assert.ok(request)
  await invoke(b,'friend.respond',{requestId:request.id,accept:true})
  const group=(await invoke(a,'create',{kind:'group',memberIds:[friend.accountId],title:'编辑部'})).data
  const conversationId=group.activeId!
  await invoke(b,'open',{conversationId})
  await invoke(b,'archive',{conversationId,archived:true})
  const payload=Buffer.from('仅限收件人的完整附件。')
  const sent=(await invoke(a,'send',{conversationId,text:'此消息不应出现在服务端明文',
    attachment:{name:'记录.txt',base64:payload.toString('base64')}})).data.messages.at(-1)!
  assert.ok(sent.attachment)
  await invoke(a,'group.announce',{conversationId,messageId:sent.id})
  const follow=(await b.call('state',{})).data
  assert.equal(follow.conversations[0].archived,false)
  assert.equal(follow.conversations[0].announcement,sent.text)
  assert.equal(follow.messages.at(-1)?.text,sent.text)
  assert.ok(!JSON.stringify(database.list('chat.messages')).includes(sent.text))
  const file=await b.call('attachment.download',{conversationId,id:sent.attachment.id})
  assert.equal((file.result as {base64:string}).base64,payload.toString('base64'))
  await assert.rejects(invoke(b,'group.announce',{conversationId,messageId:null}))
  await invoke(a,'group.member',{conversationId,accountId:friend.accountId,remove:true})
  await assert.rejects(b.call('attachment.download',{conversationId,id:sent.attachment.id}))
})

test('桌面主链 · 确认记忆、回退过期写入、精读、分级检索、提示词试跑',async t=>{
  const {start}=fixture(t)
  const a=start('notebook')
  const {data}=await a.call('register',person('editor'))
  const scopeId=data.session!.accountId
  await invoke(a,'memory.save',{scopeId,text:'月报使用中文'})
  const first=(await a.call('state',{})).data.memories[0]
  assert.ok(first.confirmed)
  const revision=(await invoke(a,'memory.save',{...first,text:'月报包含中文版'})).data.memories[0]
  assert.equal(revision.version,first.version+1)
  await assert.rejects(invoke(a,'memory.save',{...first,text:'旧版不能覆盖新版'}))
  const history=(await invoke(a,'memory.history',{id:revision.id})).result as unknown[]
  assert.equal(history.length,2)
  await invoke(a,'memory.delete',{id:revision.id,version:revision.version})
  assert.equal((await a.call('state',{})).data.memories.length,0)
  const article=await invoke(a,'knowledge.add',{title:'维护规范',text:'# 有效期\n本项目验证码有效期为五分钟。\n# 提醒\n请及时重新申请。'})
  assert.equal(article.data.knowledge[0].status,'已精读')
  const found=await invoke(a,'knowledge.search',{query:'验证码有效期'})
  assert.ok((found.result as {text:string,level:number}[]).some(row=>row.text.includes('五分钟')&&row.level===1))
  await invoke(a,'knowledge.remove',{id:article.data.knowledge[0].id})
  assert.deepEqual((await invoke(a,'knowledge.search',{query:'验证码有效期'})).result,[])
  const edited={id:'framework',version:1,text:'请按回执区分候选与交付'}
  await assert.rejects(invoke(a,'prompt.save',edited))
  const tested=await invoke(a,'prompt.save',{...edited,trial:true})
  assert.equal(tested.data.prompts.find(p=>p.id==='framework')?.version,2)
  await assert.rejects(invoke(a,'settings.save',{settings:{...data.settings,model:{...data.settings!.model,endpoint:'https://example.invalid'}}}))
})
