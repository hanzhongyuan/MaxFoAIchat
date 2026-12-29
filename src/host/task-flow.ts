import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomUUID } from 'node:crypto'
import { open, seal } from '../app/sync/envelope.ts'
import type { Store } from '../kernel/store/index.ts'
import type { SystemRoleEnd, SystemRoleInvocation, SystemRoleDetail } from '../shared/system-roles.ts'
import type { TaskFlowDetail, TaskFlowKind, TaskFlowNode, TaskFlowStatus, TaskFlowView } from '../shared/task-flow.ts'

export interface FlowKey { conversationId: string, membershipId: string, taskId: string, source?: true }
type Metadata = {kind:TaskFlowKind, title:string, actor?:string, note?:string}
type Outcome = {status:TaskFlowStatus, note?:string}
type Entry = TaskFlowNode & { receipt?:string }
type Scope = { target:TaskFlows, key:FlowKey, parentId?:string }
type Step = { scope:Scope, end:(status?:TaskFlowStatus,note?:string)=>void }
const current = new AsyncLocalStorage<Scope|undefined>()
const roleScopes = new WeakMap<SystemRoleEnd,Scope>()
const noop = () => {}
const pageSize = 32
const maxPages = 128
const live = new Set<string>()
const bucket = 'app.device.task-flow.v1'

// The host supplies labels only. No provider payload, hidden instruction, error
// string, attachment, token or tool arguments go through this journal.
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
    const value = await current.run(step.scope,work)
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
  return scope?current.run(scope,work):work()
}

interface Head { count:number, revision:string }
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
  #read<T>(id:string){
    const data=this.#db.get<string>(bucket,id)
    return data===undefined?undefined:open<T>(this.#master,[bucket,id],data)
  }
  #write(id:string,value:unknown){
    this.#db.set(bucket,id,seal(this.#master,[bucket,id],value))
  }
  run<T>(key:FlowKey|undefined, work:()=>T):T {
    return current.run(key&&!this.#closed?{target:this,key:{...key}}:undefined,work)
  }
  begin(scope:Scope,meta:Metadata,role?:SystemRoleInvocation,instant?:Outcome):Step|undefined {
    if(this.#closed)return
    const id=randomUUID()
    const stream=this.#stream(scope.key)
    const at=role?.startedAt??Date.now()
    const item:Entry={
      id, kind:meta.kind, title:meta.title.slice(0,100), startedAt:at, status:instant?.status??'running',
      ...(scope.parentId&&{parentId:scope.parentId}),...(instant&&{endedAt:at,instant:true as const}),
      ...(meta.actor&&{actor:meta.actor.slice(0,80)}),...(meta.note&&{note:meta.note.slice(0,320)}),
      ...(role&&{role:role.role,receipt:role.id,model:role.model,effort:role.effort,detail:true as const}),
    }
    const page=this.#db.transaction(()=>{
      const count=this.#read<Head>(stream)?.count??0
      const index=Math.floor(count/pageSize)
      const page=stream+'.'+index
      const rows=count%pageSize===0?[]:this.#read<Entry[]>(page)
      if(!rows)throw new Error('Missing local flow page')
      rows.push(item)
      this.#write(page,rows)
      this.#write(stream,{count:count+1,revision:id})
      if(index>=maxPages&&count%pageSize===0)this.#db.delete(bucket,stream+'.'+(index-maxPages))
      return page
    })
    if(instant)return
    this.#pending.add(id)
    live.add(id)
    return {scope:{...scope,parentId:id},end:(status='succeeded',note)=>{
      if(!this.#pending.delete(id))return
      live.delete(id)
      try{
        this.#db.transaction(()=>{
          const rows=this.#read<Entry[]>(page)
          const entry=rows?.find(row=>row.id===id)
          if(!entry||entry.status!=='running')return
          entry.status=status
          entry.endedAt=Math.max(entry.startedAt,Date.now())
          if(note)entry.note=note.slice(0,320)
          this.#write(page,rows)
          const head=this.#read<Head>(stream)
          if(head)this.#write(stream,{count:head.count,revision:randomUUID()})
        })
      }catch{ /* An interrupted span stays visible with unknown end time. */ }
    }}
  }
  #entries(key:FlowKey,source?:FlowKey){
    const rows:Entry[]=[]
    const revisions:string[]=[]
    let truncated=false
    const attached=source?.source===true&&!key.source&&source.conversationId===key.conversationId&&
      source.membershipId===key.membershipId
    for(const target of attached?[source,key]:[key]){
      const stream=this.#stream(target)
      const head=this.#read<Head>(stream)
      if(!head)continue
      revisions.push(head.revision)
      const pages=Math.ceil(head.count/pageSize)
      if(pages>maxPages)truncated=true
      for(let i=Math.max(0,pages-maxPages);i<pages;i++){
        const page=this.#read<Entry[]>(stream+'.'+i)
        if(page)rows.push(...page)
        else truncated=true
      }
    }
    return {rows,revision:revisions.join('.')||'empty',truncated}
  }
  view(key:FlowKey,source?:FlowKey):TaskFlowView {
    const {rows,revision,truncated}=this.#entries(key,source)
    let interrupted=0
    const nodes=rows.map(({receipt:_,...row})=>{
      if(row.status==='running'&&!live.has(row.id)){row.status='interrupted';interrupted++}
      return row
    }).sort((a,b)=>a.startedAt-b.startedAt)
    return {taskId:key.taskId,conversationId:key.conversationId,revision:revision+'.'+interrupted,now:Date.now(),nodes,
      ...(truncated&&{truncated:true})}
  }
  detail(key:FlowKey,id:string,read:(role:NonNullable<Entry['role']>,receipt:string)=>SystemRoleDetail,
    source?:FlowKey):TaskFlowDetail|undefined {
    const item=this.#entries(key,source).rows.find(row=>row.id===id)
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
