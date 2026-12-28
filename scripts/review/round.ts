import { randomUUID } from 'node:crypto'
import { mkdirSync,mkdtempDisposableSync,readFileSync,realpathSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAgent } from '../../src/app/defaults/index.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import type { Input } from '../../src/shared/api.ts'
import { InProcessModel, fingerprint, writeNew, type Responder } from './bridge.ts'

export interface Dispatch {
  role:string
  title:string
  template?:string
  dependsOn?:string[]
  evidence?:string
  sources?:unknown
}
interface Result {
  role:string
  version:string
  hash:string
  request:string
  output:string
}

/**
 * Run with disposable accounts. The application receives a normal plan, only
 * the model transport and the scoped, read-only source material are injected.
 * Accepting the returned text here checks transit and releases dependencies.
 * It does not approve a change to the source tree.
 */
export async function runRound(out:string,plan:Dispatch[],respond:Responder,signal?:AbortSignal){
  const receipts=await collectRound(out,plan,respond,signal)
  // Publish success only after the temporary session and its storage have closed.
  signal?.throwIfAborted()
  writeNew(join(out,'receipts.json'),receipts)
  return receipts.output
}

async function collectRound(out:string,plan:Dispatch[],respond:Responder,signal?:AbortSignal){
  signal?.throwIfAborted()
  if(!plan.length||new Set(plan.map(x=>x.role)).size!==plan.length)throw new Error('岗位编号重复或为空')
  const port=new InProcessModel(plan.map(x=>x.role),respond)
  const assignments=plan.map(job=>{
    const definition=defaultAgent(job.template??job.role)
    if(!definition)throw new Error('没有对应的本机岗位')
    return {role:job.role,definition}
  })
  const reports=join(out,'reports')
  mkdirSync(reports)
  const cache=resolve('.cache')
  mkdirSync(cache,{recursive:true})
  using resources=new DisposableStack()
  const tmp=resources.use(mkdtempDisposableSync(join(cache,'review-')))
  const home=realpathSync.native(tmp.path)
  const db=resources.adopt(new SqliteStore(),store=>store.close())
  const host=installation(home,'embedded')
  resources.defer(()=>{host.master.fill(0)})
  const cloud=createCloud(db)
  let group:string|undefined
  const actors=new Map<string,string>()
  host.modelPort={
    fetch:port.fetch,timeoutMs:1_200_000,
    material:(scope,taskId,actor)=>{
      const job=plan.find(job=>job.role===taskId)
      if(!job?.evidence||scope!==group||actors.get(taskId)!==actor.id)return
      return {text:job.evidence,version:fingerprint(job.evidence)}
    },
  }
  const session=new Session(host,cloud)
  // A host command may finish while cancellation is in flight. Do not consume
  // its result, release another dependency or export a report after that point.
  const call=async(action:string,input:Input)=>{
    signal?.throwIfAborted()
    const result=await session.call(action,input)
    signal?.throwIfAborted()
    return result.data
  }
  const stop=()=>port.close()
  signal?.addEventListener('abort',stop,{once:true})
  const output:Result[]=[]
  try{
    const account=await call('register',{username:'协作测试',password:randomUUID()})
    const settings=account.settings!
    await call('settings.save',{settings:{...settings,model:{...settings.model,provider:'local',
      model:port.name,endpoint:port.endpoint,roles:['chat','planning','knowledge','compression','memory']}}})
    for(const {role,definition} of assignments){
      const data=await call('agent.create',{requestId:randomUUID(),templateId:definition.id,
        name:definition.name,role:definition.role,shared:false})
      const agent=data.agents.find(a=>a.templateId===definition.id&&
        data.conversations.find(c=>c.id===data.activeId)?.agentIds.includes(a.id))
      if(!agent)throw new Error('未能核实已创建岗位')
      actors.set(role,agent.id)
    }
    const data=await call('create',{requestId:randomUUID(),kind:'project',title:'本地协作台自测',
      goal:'对本轮指定的实现和实测证据独立复核，提出可验证的改进。只对有依据的结论负责。',
      agentIds:[...actors.values()]})
    group=data.activeId
    if(!group)throw new Error('未生成项目群')
    const steps=plan.map(({role,title,dependsOn})=>({id:role,title:'【本轮岗位 '+role+'】'+title,
      assigneeId:actors.get(role),dependsOn:dependsOn??[]}))
    signal?.throwIfAborted()
    const {answerBinding}=respond
    writeNew(join(out,'plan.json'),{group,requestBinding:'sha256-transmission-v1',answerBinding,steps,materials:plan.map(row=>({role:row.role,sources:row.sources,
      digest:row.evidence&&fingerprint(row.evidence)}))})
    await call('project.plan',{conversationId:group,requestId:randomUUID(),steps})
    const expires=Date.now()+40*60_000
    while(output.length<plan.length) {
      const data=await call('state',{})
      const project=data.projects.find(p=>p.conversationId===group)
      if(!project||project.tasks.length!==plan.length)throw new Error('项目计划与预期不符')
      for (const task of project.tasks) {
        const role=task.id
        if(actors.get(role)!==task.assigneeId)throw new Error('派工岗位与出题范围不符')
        if(['paused','failed','cancelled'].includes(task.status))throw new Error(role+' 未完成，'+(task.reason??task.status))
        if(task.status!=='submitted')continue
        const receipt=port.receipts.find(row=>row.role===role)
        if(!task.text||!task.version||!receipt||fingerprint(task.text)!==receipt.digest)throw new Error('没有对应的原始答复回执')
        const confirmed={conversationId:group,taskId:role,version:task.version}
        await call('project.accept',{...confirmed,requestId:randomUUID()})
        const filename=role+'.md'
        await call('project.deliver',{...confirmed,requestId:randomUUID(),filename,backup:false})
        const content=readFileSync(join(settings.workspace,filename))
        if(!content.equals(Buffer.from(task.text,'utf8')))throw new Error('交付后读回的文件与已确认答复不匹配')
        signal?.throwIfAborted()
        writeNew(join(reports,filename),task.text)
        output.push({role,version:task.version,hash:receipt.digest,request:receipt.ref,output:'reports/'+filename})
        console.log('已核对并交付',role,task.version)
      }
      if(Date.now()>expires)throw new Error('本轮等待超时，未将缺席任务计为成功')
      if(output.length<plan.length)await delay(500,undefined,{signal})
    }
    const final=await call('state',{})
    // Preserve output and the file-answer protocol. Only the completed local
    // receipt needs the UUID used to recompute the original request reference.
    const transmissions=Object.fromEntries(output.map(({request})=>{
      const id=port.transmissionId(request)
      if(!id||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id))throw new Error('原始请求缺少有效传输编号')
      return [request,id]
    }))
    const captures=answerBinding&&Object.fromEntries(output.map(({request})=>{
      const raw=port.captureHash(request)
      if(!raw||!/^[a-f0-9]{64}$/u.test(raw))throw new Error('答复缺少有效实收摘要')
      return [request,raw]
    }))
    return {provider:port.name,externalRequests:0,group,output,transmissions,captures,events:final.projects[0].events,
      messages:final.messages.map(({seq,senderName,text,role})=>({seq,senderName,role,text}))}
  }finally{
    signal?.removeEventListener('abort',stop)
    port.close()
    await session.close()
  }
}
