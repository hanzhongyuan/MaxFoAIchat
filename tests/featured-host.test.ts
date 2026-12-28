import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { Featured } from '../src/host/featured/index.ts'
import { featuredTools } from '../src/shared/featured-tools.ts'
import { codexEndpoint } from '../src/host/config.ts'
import type { Settings } from '../src/shared/api.ts'

const forbidden = async () => assert.fail('该操作不应请求网络或调用模型')
const profile = ():Settings => ({
  workspace:'private',notifications:true,retentionDays:7,retryCount:3,skillDepth:8,
  model:{provider:'codex',endpoint:codexEndpoint,effort:'medium',model:'codex-default',roles:['chat']},
})
test('工具目录的每个内置样例执行真实处理器，预览不进入网络或模型',async t=>{
  const f = new Featured({settings:profile, model:{fetch:forbidden},online:()=>false,fetch:forbidden,web:forbidden})
  t.after(()=>f.close())
  const outputs:Record<string,unknown> = {}
  for(const tool of featuredTools){
    assert.ok(!Object.hasOwn(outputs,tool.id))
    outputs[tool.id]=await f.run('featured.try',{name:tool.id,args:tool.example})
    assert.ok(outputs[tool.id])
  }
  assert.equal(Object.keys(outputs).length,10)
  assert.deepEqual(outputs.calculate,{expression:'(120 + 80) * (1 - 12.5%)',result:175,rounded:false})
  assert.deepEqual(outputs.json_query,{pointer:'/items/0/name',value:'小程'})
  await assert.rejects(f.run('featured.try',{name:'calculate',args:{expression:'1/0'}}),/零/)
  await assert.rejects(f.run('featured.try',{name:'find_skill',args:{query:'联网'}}),/精选/)
  await assert.rejects(f.run('featured.try',{name:'search_text',args:{text:'no',query:'no',file:'private'}}),/参数/)
  await assert.rejects(f.run('featured.web',{requestId:randomUUID(),query:'a',confirmed:true}),/恢复/)
})

test('同一手动操作只启动一次，切换账号或模型后取消旧查询，不发聊天记录',async()=>{
  const settings=profile()
  let count=0
  const sent:string[]=[]
  const f=new Featured({settings:()=>settings,model:{fetch:forbidden},online:()=>true,fetch:forbidden,
    web:async query=>{
      const {signal,...visible}=query
      count++
      sent.push(JSON.stringify(visible))
      if(query.query==='公开资料')return {text:'参考 https://example.test/',searches:1}
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('禁止回显')),{once:true}))
    }})
  const requestId=randomUUID()
  const input={requestId,query:'公开资料',privateText:'绝不能读',confirmed:true}
  await assert.rejects(f.run('featured.web',{...input,confirmed:false}),/确认/)
  assert.deepEqual(await f.run('featured.web',input),{status:'running'})
  await setImmediate()
  const final=await f.run('featured.status',{requestId})
  assert.deepEqual(final,{status:'done',value:{text:'参考 https://example.test/',searches:1}})
  assert.deepEqual(await f.run('featured.web',input),final)
  await assert.rejects(f.run('featured.web',{...input,query:'替换'}),/其他操作/)
  assert.equal(count,1)
  assert.deepEqual(JSON.parse(sent[0]),{query:'公开资料',model:'codex-default',effort:'medium'})
  for(const cancel of ['featured.cancel','settings.save']){
    const next={...input,requestId:randomUUID(),query:'慢查询'}
    await f.run('featured.web',next)
    await assert.rejects(f.run('featured.web',{...next,requestId:randomUUID()}),/正在进行/)
    if(cancel==='settings.save')f.modelChanged()
    else await f.run(cancel,next)
    await setImmediate()
    const receipt=JSON.stringify(await f.run('featured.status',next))
    assert.match(receipt,/停止/)
    assert.doesNotMatch(receipt,/禁止回显/)
  }
  await assert.rejects(f.run('featured.adapt',{id:'openai/x',version:'0'.repeat(40),
    requestId:randomUUID(),confirmed:true}),/岗位/)
  settings.model.roles.push('planning')
  await assert.rejects(f.run('featured.adapt',{id:'openai/x',version:'0'.repeat(40),
    requestId:randomUUID(),confirmed:true}),/重新查看/)
  f.close()
  await assert.rejects(f.run('featured.status',input),/会话已结束/)
})
