import type {Store} from '../kernel/store/index.ts'
import {defaultAgents,templateRevision,type DefaultAgent} from '../shared/agent-templates.ts'

const bucket='app.agent-template-catalog'
const version=/^[a-f0-9]{64}$/
const valid=(s:unknown,n:number):s is string=>
  typeof s==='string'&&s.length<=n&&s.trim().length>0&&!/[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(s)

function validate(value:unknown,expected?:string) {
  if(!value||typeof value!=='object')return
  const {templates,revision}=value as {templates?:unknown,revision?:unknown}
  if(typeof revision!=='string'||!version.test(revision)||expected&&revision!==expected||
    !Array.isArray(templates)||!templates.length||templates.length>128)return
  const ids=new Set<string>()
  const catalog:DefaultAgent[]=[]
  for(const item of templates){
    if(!item||typeof item!=='object'||Array.isArray(item))return
    const {id,name,role,description,instructions}=item
    if(Object.keys(item).length!==5||typeof id!=='string'||!/^[a-z][a-z0-9-]{0,47}$/.test(id)||ids.has(id)||
      !valid(name,64)||!valid(role,128)||!valid(description,512)||!valid(instructions,8000))return
    ids.add(id)
    catalog.push(Object.freeze({id,name,role,description,instructions}))
  }
  if(templateRevision(catalog)!==revision)return
  return {revision,templates:Object.freeze(catalog)}
}

/** The chat feed carries only a directory digest. Keep the last complete
 * version while offline. A stale response may never undo a later refresh. */
export class AgentTemplates {
  readonly #store:Store
  readonly #account:string
  readonly #load:(revision:string)=>Promise<unknown>
  #current:{revision:string,templates:readonly DefaultAgent[]}
  #request?:{revision:string,job:Promise<boolean>}
  #retry?:{revision:string,at:number}
  constructor(store:Store,accountId:string,load:(revision:string)=>Promise<unknown>){
    this.#store=store
    this.#account=accountId
    this.#load=load
    this.#current=validate(store.get(bucket,accountId))??{revision:templateRevision(defaultAgents),templates:defaultAgents}
  }
  list(){return this.#current.templates}
  get(id:string){return this.list().find(item=>item.id===id)}
  currentRevision(){return this.#current.revision}
  refresh(revision?:string):Promise<boolean> {
    if(typeof revision!=='string'||!version.test(revision)||revision===this.currentRevision()){
      this.#request=undefined
      return Promise.resolve(false)
    }
    if(this.#request?.revision===revision)return this.#request.job
    if(this.#retry?.revision===revision&&Date.now()<this.#retry.at){
      // Even during backoff this notice supersedes an in-flight request
      // for a different revision.
      this.#request=undefined
      return Promise.resolve(false)
    }
    const job:Promise<boolean>=Promise.resolve().then(()=>this.#load(this.currentRevision())).then(result=>{
      if(this.#request?.job!==job)return false
      const next=validate(result,revision)
      if(!next)return false
      this.#store.set(bucket,this.#account,next)
      this.#current=next
      this.#retry=undefined
      return true
    }).catch(()=>false).finally(()=>{
      if(this.#request?.job!==job)return
      if(this.currentRevision()!==revision)this.#retry={revision,at:Date.now()+30000}
      this.#request=undefined
    })
    this.#request={revision,job}
    return job
  }
}
