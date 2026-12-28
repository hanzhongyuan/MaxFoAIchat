import assert from 'node:assert/strict'
import {randomBytes, randomUUID} from 'node:crypto'
import {test, type TestContext} from 'node:test'
import {SqliteStore} from '../src/kernel/store/index.ts'
import {AgentProfiles} from '../src/host/agent-profiles.ts'
import {AgentTemplates} from '../src/host/agent-templates.ts'
import {digest, type Installation} from '../src/host/config.ts'
import {Intelligence} from '../src/host/intelligence.ts'
import {TaskModels} from '../src/host/task-model.ts'
import type {Agent, Settings} from '../src/shared/api.ts'

const account = 'owner'
const editor: Agent = {id:'editor', ownerId:account, ownerName:'本人', name:'小编', role:'编辑', shared:true}
const checker = {...editor, id:'checker', role:'校对'}
const personal = '私聊时请采用短段落。'
const first = '初版岗位以审查表格为主。'
const revised = '新版岗位以核实引文为主。'
const settings: Settings = {
  workspace:process.cwd(), notifications:true, retryCount:0, retentionDays:0, skillDepth:1,
  model:{provider:'local', endpoint:'http://127.0.0.1:11434/v1', model:'general', effort:'medium', roles:['chat']},
}

function fixture(t:TestContext) {
  const store = new SqliteStore()
  t.after(()=>store.close())
  const install: Installation = {home:process.cwd(), deviceId:'desktop', mode:'embedded', master:randomBytes(32)}
  const local = (deviceId=install.deviceId, owner=account) => new AgentProfiles(store,{...install,deviceId},owner,
    new AgentTemplates(store,owner,async()=>undefined),()=>({revision:'1',profiles:[],assignments:{}}),
    ()=>settings.model,()=>[])
  const profiles = local()
  profiles.creation({profile:{instructions:personal,projectInstructions:first}}).commit(editor)
  const models = new TaskModels(store,account)
  const work = models.key('team','draft')
  return {store,profiles,models,local,work,install}
}

test('项目岗位按本机账号与执行者加密冻结，关联修订继承，改派及空白版本不串用', t=>{
  const {store,profiles,work,local,install}=fixture(t)
  profiles.pinProjectRole(work,editor)
  const revision=profiles.personal(editor)!.revision
  profiles.edit([editor],{agentId:editor.id,revision,profile:{instructions:personal,projectInstructions:revised}})
  profiles.pinProjectRole(work,editor)
  profiles.inheritProjectRole(work,'revision')
  assert.equal(local().projectInstructions('revision',editor),first)
  assert.equal(local('different-device').projectInstructions(work,editor),undefined)
  assert.equal(local('desktop','other').projectInstructions(work,{...editor,ownerId:'other'}),undefined)
  assert.throws(()=>profiles.projectInstructions(work,{...editor,ownerId:'other'}))
  assert.throws(()=>profiles.pinProjectRole(work,{...editor,manager:true}))
  assert.equal(profiles.projectInstructions(work,checker),undefined)
  profiles.pinProjectRole(work,checker)
  assert.equal(profiles.projectInstructions(work,editor),undefined)
  profiles.creation({profile:{projectInstructions:revised}}).commit(checker)
  profiles.pinProjectRole(work,checker)
  assert.equal(profiles.projectInstructions(work,checker),undefined)
  profiles.pinProjectRole('new',checker)
  assert.equal(profiles.projectInstructions('new',checker),revised)
  const bucket='app.device.agents.'+digest(JSON.stringify([account,install.deviceId]))
  const records=store.list<string>(bucket+'.projectRoles')
  assert.equal(records.length,3)
  for(const value of [...records,...store.list<string>(bucket)]) {
    assert.ok(![personal,first,revised].some(text=>value.includes(text)))
  }
})

test('模型请求只在本人实际执行时带项目岗位，互聊、受邀和私聊均隔离，发送和重连前复核执行资格',async t=>{
  const {store,profiles,models,work}=fixture(t)
  const calls:string[]=[]
  let allowed=true, losePermission=false, revokeOnReconnect=false, cancelled=false
  const brain=new Intelligence(store,{
    accountId:account,deviceId:'desktop',profiles,settings:()=>settings,agents:()=>[editor,checker],canRun:()=>true,
    canUseProjectInstructions:(_actor,scope)=>allowed&&scope==='team',
    memory:async()=>{if(losePermission)allowed=false;return []},
    modelPort:{fetch:async(_,init,reconnect)=>{
      calls.push(String(init?.body))
      if(revokeOnReconnect) {
        allowed=false
        reconnect?.({attempt:1,total:2})
        cancelled=init?.signal?.aborted===true
        init?.signal?.throwIfAborted()
      }
      return Response.json({choices:[{message:{role:'assistant',content:'整理完毕'},finish_reason:'stop'}]})
    }},
  })
  try {
    await brain.start()
    brain.prompts.pinTask(work,editor)
    const refs=brain.prompts.exportTask(work)
    profiles.pinProjectRole(work,editor)
    profiles.pinProjectRole(models.key('other','draft'),editor)
    profiles.pinProjectRole(models.key('team','draft',false),editor)
    assert.equal(refs.length,4)
    assert.deepEqual(brain.prompts.exportTask(work),refs)
    assert.ok(!JSON.stringify(brain.prompts.forTask(work,editor)).includes(first))
    const ask=async(patch:Partial<Parameters<Intelligence['answer']>[0]>={})=>{
      const before=calls.length
      await brain.answer({scopeId:'team',taskId:'draft',actorId:editor.id,prompt:'整理内容',requestId:randomUUID(),...patch})
      assert.equal(calls.length,before+1)
      const sent=calls.at(-1)!
      return [sent.includes(first),sent.includes(personal)]
    }
    assert.deepEqual(await ask(),[true,false])
    assert.deepEqual(await ask({scopeId:account,taskId:undefined}),[false,true])
    for(const patch of [{taskId:undefined},{isolated:true},{privateOnly:true},{scopeId:'other'},{actorId:checker.id}]) {
      assert.deepEqual(await ask(patch),[false,false])
    }
    const count=calls.length
    losePermission=true
    await assert.rejects(ask())
    assert.equal(allowed,false)
    assert.equal(calls.length,count)
    allowed=true
    losePermission=false
    revokeOnReconnect=true
    await assert.rejects(ask())
    assert.ok(cancelled)
    assert.equal(calls.length,count+1)
  } finally {await brain.close()}
})
