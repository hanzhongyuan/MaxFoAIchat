import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomUUID } from 'node:crypto'
import { open, seal } from '../app/sync/envelope.ts'
import { withModelObserver, type ModelInput, type ModelOutput } from '../harness/model/observer.ts'
import type { Submission } from '../harness/model/submission.ts'
import type { CallRecord } from '../harness/model/types.ts'
import type { Store } from '../kernel/store/index.ts'
import type { SystemRoleEnd, SystemRoleInvocation, SystemRoleDetail } from '../shared/system-roles.ts'
import type { TaskFlowCall, TaskFlowContext, TaskFlowDetail, TaskFlowIndexEntry, TaskFlowNode,
  TaskFlowStatus, TaskFlowView } from '../shared/task-flow.ts'

export interface FlowKey { conversationId: string, membershipId: string, taskId: string, source?: true }
type Metadata = Pick<TaskFlowNode,'kind'|'title'|'actor'|'actorId'|'note'>
type Outcome = {status:TaskFlowStatus, note?:string}
type Entry = TaskFlowNode & { receipt?:string }
type Scope = { target:TaskFlows, key:FlowKey, parentId?:string, role?:TaskFlowCall['role'], actorId?:string }
type Step = { scope:Scope, end:(status?:TaskFlowStatus,note?:string)=>void }
const current = new AsyncLocalStorage<Scope|undefined>()
const roleScopes = new WeakMap<SystemRoleEnd,Scope>()
const noop = () => {}
const pageSize = 32
const maxPages = 128
const live = new Set<string>()
const bucket = 'app.device.task-flow.v1'
const contexts = 'app.device.task-context.v1'

function scoped<T>(scope:Scope|undefined, work:()=>T):T {
  return withModelObserver(scope && ((input,call)=>scope.target.capture(scope,input,call)),
    ()=>current.run(scope,work))
}

// The flow journal contains labels and descriptors only. Assembled inputs and
// public model outputs are sealed separately and opened individually.
function begin(meta:Metadata, entry?:SystemRoleInvocation, instant?:Outcome):Step|undefined {
  const scope = current.getStore()
  if (!scope) return
  try { return scope.target.begin(scope,meta,entry,instant) } catch { /* observers cannot alter execution */ }
}

export function startFlowStep(meta:Metadata) {
  return begin(meta)?.end ?? noop
}

export function flowEvent(meta:Metadata & {status?:TaskFlowStatus}) {
  begin(meta,undefined,{status:meta.status ?? 'succeeded'})
}

export async function flowStep<T>(meta:Metadata, work:()=>Promise<T>, outcome?:(value:T)=>Outcome):Promise<T> {
  const step = begin(meta)
  if (!step) return work()
  try {
    const value = await scoped(step.scope,work)
    let result:Outcome|undefined
    try { result = outcome?.(value) } catch { /* no diagnostic text */ }
    step.end(result?.status,result?.note)
    return value
  } catch (error) {
    step.end(error instanceof Error && error.name==='AbortError' ? 'cancelled' : 'failed')
    throw error
  }
}

// Store only a link to an existing role receipt. The caller must still pass
// the project membership check before the host will open that receipt.
export function traceRole(entry:SystemRoleInvocation, finish:SystemRoleEnd):SystemRoleEnd {
  const step=begin({kind:entry.kind, title:entry.operation},entry)
  if(!step)return finish
  const done:SystemRoleEnd=(status,response)=>{
    try { finish(status,response) } finally { step.end(status) }
  }
  roleScopes.set(done,step.scope)
  return done
}
export function withRoleFlow<T>(finish:SystemRoleEnd, work:()=>T):T {
  const scope=roleScopes.get(finish)
  return scope?scoped(scope,work):work()
}

type ActorCount = Pick<TaskFlowIndexEntry,'actorId'|'count'|'lastAt'>
interface Head { count:number, revision:string, actors?:ActorCount[] }
interface Journal extends Head { calls:Head }

function countActors(head:Head,item:Entry|TaskFlowCall,expired:(Entry|TaskFlowCall)[]){
  if(!item.actorId&&!expired.length)return
  const actors=new Map(head.actors?.map(actor=>[actor.actorId,actor]))
  for(const old of expired){
    if(!old.actorId)continue
    const actor=actors.get(old.actorId)
    if(!actor)continue
    actor.count--
    if(!actor.count)actors.delete(old.actorId)
  }
  if(item.actorId){
    const {actorId,startedAt}=item
    const actor=actors.get(actorId)
    actors.set(actorId,{actorId,count:(actor?.count??0)+1,lastAt:Math.max(actor?.lastAt??0,startedAt)})
  }
  head.actors=[...actors.values()]
}

function targets(key:FlowKey,source?:FlowKey) {
  const attached=source?.source===true&&!key.source&&source.conversationId===key.conversationId&&
    source.membershipId===key.membershipId
  return attached?[source,key]:[key]
}
/** One encrypted stream per local account, device, group admission and task.
 * Only the pages touched by a start/finish are rewritten. Nothing is added
 * to project snapshots or to the normal chat polling response. */
export class TaskFlows {
  readonly #db:Store
  readonly #master:Uint8Array
  readonly #owner:string
  readonly #pending=new Set<string>()
  #closed=false
  constructor(store:Store,accountId:string,deviceId:string,master:Uint8Array){
    this.#db=store
    this.#master=master
    this.#owner=JSON.stringify([accountId,deviceId])
  }
  #stream(key:FlowKey){
    return createHmac('sha256',this.#master).update(JSON.stringify([this.#owner,key.conversationId,
      key.membershipId,key.source===true,key.taskId])).digest('hex')
  }
  #read<T>(id:string,namespace=bucket){
    const data=this.#db.get<string>(namespace,id)
    return data===undefined?undefined:open<T>(this.#master,[namespace,id],data)
  }
  #write(id:string,value:unknown,namespace=bucket){
    this.#db.set(namespace,id,seal(this.#master,[namespace,id],value))
  }
  run<T>(key:FlowKey|undefined, work:()=>T):T {
    return scoped(key&&!this.#closed?{target:this,key:{...key}}:undefined,work)
  }
  // Keep the page sets independent, with one small header read per stream.
  // Older journals used a separate calls header. Adopt it on the next write.
  #journal(stream:string):Journal {
    const header=this.#read<Journal>(stream)
    if(header?.calls)return header
    return {...(header??{count:0,revision:'empty'}),
      calls:this.#read<Head>(stream+'.calls')??{count:0,revision:'empty'}}
  }
  #append<T extends Entry|TaskFlowCall>(stream:string,item:T,update?:(page:string,expired:T[])=>void){
    return this.#db.transaction(()=>{
      const journal=this.#journal(stream)
      const head='kind' in item?journal:journal.calls
      const prefix='kind' in item?stream:stream+'.calls'
      const index=Math.floor(head.count/pageSize)
      const page=prefix+'.'+index
      const first=head.count%pageSize===0
      const rows=first?[]:this.#read<T[]>(page)
      if(!rows)throw new Error('Missing local flow page')
      rows.push(item)
      const expired=first&&index>=maxPages?prefix+'.'+(index-maxPages):undefined
      const removed=expired?this.#read<T[]>(expired)??[]:[]
      countActors(head,item,removed)
      update?.(page,removed)
      head.count++
      head.revision=item.id
      this.#write(page,rows)
      this.#write(stream,journal)
      if(expired)this.#db.delete(bucket,expired)
      return page
    })
  }
  #address(stream:string,id:string){
    return createHmac('sha256',this.#master).update(JSON.stringify([stream,id])).digest('hex')
  }
  #settle<T extends TaskFlowCall|Entry>(stream:string,page:string,id:string,finish:(entry:T)=>void){
    if(!this.#pending.delete(id))return
    live.delete(id)
    try{
      this.#db.transaction(()=>{
        const rows=this.#read<T[]>(page)
        const entry=rows?.find(row=>row.id===id)
        if(!entry||entry.status!=='running')return
        finish(entry)
        entry.endedAt=Math.max(entry.startedAt,Date.now())
        this.#write(page,rows)
        const journal=this.#journal(stream)
        const head='kind' in entry?journal:journal.calls
        head.revision=randomUUID()
        this.#write(stream,journal)
      })
    }catch{ /* An interrupted span stays visible with unknown end time. */ }
  }
  capture(scope:Scope,input:ModelInput,call:Readonly<CallRecord>){
    if(this.#closed)return
    const {actorId,purpose,...body}=input
    const {transmissionId:id,model,effort,purpose:attempt,started:startedAt}=call
    const stream=this.#stream(scope.key)
    const address=this.#address(stream+'.calls',id)
    const item:TaskFlowCall={id,actorId,purpose,model,effort,attempt,startedAt,status:'running',
      role:scope.role,parentId:scope.parentId}
    const page=this.#append<TaskFlowCall>(stream,item,(page,expired)=>{
      for(const old of expired){
        const address=this.#address(stream+'.calls',old.id)
        this.#db.delete(contexts,address)
        this.#db.delete(contexts,address+'.out')
        this.#db.delete(contexts,address+'.sent')
      }
      this.#write(address,{page,body},contexts)
    })
    this.#pending.add(id)
    live.add(id)
    const submit=(value:Submission)=>{
      if(this.#pending.has(id)&&!this.#closed)this.#write(address+'.sent',value,contexts)
    }
    const finish=(output:ModelOutput)=>this.#settle<TaskFlowCall>(stream,page,id,entry=>{
      const {status,...response}=output
      entry.status=status
      this.#write(address+'.out',response,contexts)
    })
    return {submit,finish}
  }
  begin(scope:Scope,meta:Metadata,role?:SystemRoleInvocation,instant?:Outcome):Step|undefined {
    if(this.#closed)return
    const id=randomUUID()
    const stream=this.#stream(scope.key)
    const at=role?.startedAt??Date.now()
    const actorId=meta.actorId??scope.actorId
    const item:Entry={
      id, kind:meta.kind, title:meta.title.slice(0,100), startedAt:at, status:instant?.status??'running',
      ...(scope.parentId&&{parentId:scope.parentId}),...(instant&&{endedAt:at,instant:true as const}),
      ...(actorId&&{actorId}),...(meta.actor&&{actor:meta.actor.slice(0,80)}),...(meta.note&&{note:meta.note.slice(0,320)}),
      ...(role&&{role:role.role,receipt:role.id,model:role.model,effort:role.effort,detail:true as const}),
    }
    const page=this.#append(stream,item)
    if(instant)return
    this.#pending.add(id)
    live.add(id)
    return {scope:{...scope,actorId,parentId:id,role:role?.role??scope.role},end:(status='succeeded',note)=>
      this.#settle<Entry>(stream,page,id,entry=>{
        entry.status=status
        if(note)entry.note=note.slice(0,320)
      })}
  }
  #journals(key:FlowKey,source?:FlowKey){
    return targets(key,source).map(target=>{
      const stream=this.#stream(target)
      return {stream,journal:this.#journal(stream)}
    })
  }
  #entries<T=Entry>(journals:{stream:string,journal:Journal}[],suffix:''|'.calls'=''){
    const rows:T[]=[]
    const revisions:string[]=[]
    let truncated=false
    for(const {stream:prefix,journal} of journals){
      const stream=prefix+suffix
      const head=suffix?journal.calls:journal
      if(!head.count)continue
      revisions.push(head.revision)
      const pages=Math.ceil(head.count/pageSize)
      if(pages>maxPages)truncated=true
      for(let i=Math.max(0,pages-maxPages);i<pages;i++){
        const page=this.#read<T[]>(stream+'.'+i)
        if(page)rows.push(...page)
        else truncated=true
      }
    }
    return {rows,revision:revisions.join('.')||'empty',truncated}
  }
  view(key:FlowKey,source?:FlowKey):TaskFlowView {
    const journals=this.#journals(key,source)
    const {rows,revision,truncated}=this.#entries(journals)
    const calls=this.#entries<TaskFlowCall>(journals,'.calls')
    let interrupted=0
    const modelActors=new Map<string,string>()
    for(const row of calls.rows){
      if(row.status==='running'&&!live.has(row.id)){row.status='interrupted';interrupted++}
      if(row.parentId)modelActors.set(row.parentId,row.actorId)
    }
    calls.rows.sort((a,b)=>a.startedAt-b.startedAt)
    const nodes=rows.map(({receipt:_,...row})=>{
      if(row.status==='running'&&!live.has(row.id)){row.status='interrupted';interrupted++}
      // A delegated role may invoke the model as a different agent from its caller.
      if(row.kind==='model'&&modelActors.has(row.id))row.actorId=modelActors.get(row.id)
      return row
    }).sort((a,b)=>a.startedAt-b.startedAt)
    return {taskId:key.taskId,conversationId:key.conversationId,now:Date.now(),nodes,
      revision:revision+(calls.rows.length?'.'+calls.revision:'')+'.'+interrupted,
      ...(calls.rows.length&&{calls:calls.rows}),...((truncated||calls.truncated)&&{truncated:true})}
  }
  index(key:FlowKey,source?:FlowKey):TaskFlowIndexEntry[] {
    const actors=new Map<string,TaskFlowIndexEntry>()
    for(const {journal} of this.#journals(key,source)){
      for(const actor of journal.actors??[]){
        const prior=actors.get(actor.actorId)
        if(!prior?.count)actors.set(actor.actorId,{conversationId:key.conversationId,taskId:key.taskId,
          actorId:actor.actorId,count:0,lastAt:Math.max(prior?.lastAt??0,actor.lastAt)})
      }
      for(const actor of journal.calls.actors??[]){
        const prior=actors.get(actor.actorId)
        actors.set(actor.actorId,{conversationId:key.conversationId,taskId:key.taskId,actorId:actor.actorId,
          count:(prior?.count??0)+actor.count,lastAt:Math.max(prior?.count?prior.lastAt:0,actor.lastAt)})
      }
    }
    return [...actors.values()]
  }
  context(key:FlowKey,id:string,source?:FlowKey):TaskFlowContext|undefined {
    for(const target of targets(key,source)){
      const stream=this.#stream(target)+'.calls'
      const address=this.#address(stream,id)
      const record=this.#read<{page:string,body:Omit<ModelInput,'actorId'|'purpose'>}>(address,contexts)
      if(!record)continue
      const row=this.#read<TaskFlowCall[]>(record.page)?.find(call=>call.id===id)
      if(!row)continue
      if(row.status==='running'&&!live.has(id))row.status='interrupted'
      const response=this.#read<Omit<ModelOutput,'status'>>(address+'.out',contexts)
      const submitted=this.#read<Submission>(address+'.sent',contexts)
      return {...row,...record.body,...response,...(submitted&&{submitted})}
    }
  }
  detail(key:FlowKey,id:string,read:(role:NonNullable<Entry['role']>,receipt:string)=>SystemRoleDetail,
    source?:FlowKey):TaskFlowDetail|undefined {
    const item=this.#entries(this.#journals(key,source)).rows.find(row=>row.id===id)
    if(!item?.role||!item.receipt)return
    const {entry,demand,response}=read(item.role,item.receipt)
    if(entry.id!==item.receipt||entry.role!==item.role||entry.startedAt!==item.startedAt)return
    return {id,demand,response}
  }
  close(){
    this.#closed=true
    for(const id of this.#pending)live.delete(id)
    this.#pending.clear()
  }
}
