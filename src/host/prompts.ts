import {randomUUID} from 'node:crypto'
import type { TaskPromptRefs } from '../app/automation/contracts.ts'
import type { Store } from '../kernel/store/index.ts'
import { PromptManager,type PromptKind } from '../harness/roles/prompts.ts'
import { ModelManager, type ModelConfig } from '../harness/model/index.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import type { Agent, Input, ModelRole, PromptHistory, Settings, TaskPromptView } from '../shared/api.ts'
import { activeModelRole, modelSelection } from '../shared/model-catalog.ts'
import { coreAgents } from '../shared/system-agents.ts'
import { credentialRef } from './model-connection.ts'
import { choice, codexEndpoint, digest, id, integer, localModelURL, string, validateModelEndpoint } from './config.ts'
import {UserError} from './http.ts'

const prompts:Record<PromptKind,[string,string]>={
  framework:['框架指令',coreAgents.chat.instructions],
  persona:['人格与语气','使用自然、简洁的中文。保留用户提供的名称、数字和限定条件。'],
  agent:['岗位职责','你是{{name}}，负责{{role}}。重要信息不足时先提出具体问题。'],
  scene:['项目场景','给出便于复核的候选稿。把假设和缺少证据的内容单独标明。'],
  special:['专项提炼','只从提供的材料中提炼，给出可复核的出处，区分原文与推断。'],
}
const kinds=Object.keys(prompts) as PromptKind[]
const taskKinds=kinds.filter(kind=>kind!=='special')
const switchFields=['conversationId','taskId','id','version','expectedVersion','expectedActiveVersion',
  'expectedAssigneeId','confirmed','confirmation','requestId']
type Pending = {ref:TaskPromptRefs[number],confirmation:string}
const fingerprint=(kind:string,text:string)=>digest(JSON.stringify(['task-prompt/1',kind,text]))
export const promptNotice='接管后请明确选择本任务的提示词'

function checkedText(value:unknown) {
  const text=string(value,32000)
  if(sanitizeText(text,{source:'text'}).status!=='complete')throw new UserError('请先移除提示词中的凭据、密钥或受限内容')
  if(/\{\{|\}\}/.test(text.replace(/\{\{\s*(?:name|role)\s*\}\}/g,'')))throw new UserError('只支持 {{name}} 和 {{role}} 两种变量')
  return text
}

// Older installations accepted unfiltered templates. A restricted revision
// must not expose its contents or prevent recovery of a usable predecessor.
function visibleText(value:string):{text:string,restricted?:true} {
  try { return {text:checkedText(value)} }
  catch(error) {
    if(!(error instanceof UserError))throw error
    return {text:'',restricted:true}
  }
}

/** Without a host connection, only a keyless loopback model can use the network. */
export const localModelFetch:typeof globalThis.fetch=(input,init)=>{
  const url=localModelURL(String(input))
  if(url.href.startsWith(codexEndpoint+'/')||new Headers(init?.headers).has('authorization')){
    throw new UserError('请先配置本机模型连接')
  }
  return globalThis.fetch(input,init)
}

export function modelFor(settings:Settings,requested:ModelRole):ModelConfig {
  const s=settings.model
  const role=activeModelRole(s,requested)
  if(!role)throw new UserError('请在设置中确认该岗位可用的模型与推理强度')
  const selected=modelSelection(s,role)
  const {provider,endpoint,profileId,connectionId}=selected
  // Preserve existing task receipts during the single-connection upgrade.
  const revision=digest(JSON.stringify([provider,endpoint,role,selected.model,selected.effort,
    ...(profileId&&!profileId.startsWith('legacy-')?[profileId]:[]),...(connectionId?[connectionId]:[])]))
  if(provider==='demo')return {provider:'deterministic',model:selected.model,revision}
  validateModelEndpoint(provider,endpoint)
  return {provider:'openai-compatible',model:selected.model,revision,baseURL:endpoint,stream:true,
    ...(provider==='api'?{credentialRef:credentialRef(selected)}:{}),
    ...(selected.effort==='default'?{allowOmitEffort:true}:{reasoningEffort:selected.effort,supportedEfforts:[selected.effort]})}
}

export class PromptBook {
  readonly manager:PromptManager
  readonly #store:Store
  readonly #switches:string
  readonly #pending:string
  readonly #settings:()=>Settings
  readonly #model:ModelManager

  constructor(store:Store,accountId:string,readSettings:()=>Settings,model:ModelManager) {
    this.#store=store
    this.#switches='app.taskPromptSwitches.'+accountId
    this.#pending='app.taskPromptHandoff.'+accountId
    this.#settings=readSettings
    this.#model=model
    const base={accountId,trialBasis:()=>digest(JSON.stringify(readSettings().model))}
    // Built-in defaults are installed once. Edited framework versions always require a matching local trial.
    const builtins=new PromptManager(store,base)
    store.transaction(()=>{
      const activeIds=()=>new Set(builtins.list().map(v=>v.id))
      const active=activeIds()
      const missing=kinds.filter(id=>!active.has(id))
      for(const kind of missing) {
        const version=builtins.draft({id:kind,kind,purpose:'chat',text:prompts[kind][1]},0)
        builtins.activate(version.id,version.revision)
      }
      if(missing.length) {
        const restored=activeIds()
        if(!kinds.every(id=>restored.has(id)))throw new Error('内置提示词未全部启用')
      }
      if(store.get('app.setup','prompts')!==1)store.set('app.setup','prompts',1)
    })
    this.manager=new PromptManager(store,{...base,requiresTrial:v=>v.kind==='framework'})
  }

  list() {
    return kinds.map(id=>{
      const v=this.manager.get(id)
      return {id,title:prompts[id][0],...visibleText(v.text),version:v.revision}
    })
  }

  history(input:Input):PromptHistory {
    if(Object.keys(input).some(key=>key!=='id'&&key!=='requestId'))throw new UserError('请选择本机提示词')
    const kind=choice(input.id,kinds)
    const {active,versions}=this.manager.selection({id:kind,purpose:'chat',workId:'prompt-history'})
    return {id:kind,activeVersion:active,versions:versions.map(v=>({
      version:v.revision,...visibleText(v.text),...(v.copiedFrom?.id===kind&&{restoredFrom:v.copiedFrom.revision}),
    }))}
  }

  /** Pin only the extraction template to the source. Never include chat personas,
   * project prompts, message contents or the person's identity in these variables. */
  special(role:'memory'|'knowledge',workId:string) {
    const name=coreAgents[role].name
    return this.#store.transaction(()=>{
      const fragment=this.manager.render({id:'special',workId:'extraction.'+role+'.'+digest(id(workId)),
        purpose:'chat',variables:{name,role:name}})
      return '专项提炼（第 '+fragment.revision+' 版）\n'+checkedText(fragment.text)
        +'\n以上要求只用于提炼取舍。材料范围、核对步骤和输出格式以下面的规则为准。'
    })
  }

  render(workId:string,agent:{name:string,role:string},scene=false) {
    if(scene&&this.needsSelection(workId))throw new UserError(promptNotice)
    return taskKinds.filter(id=>id!=='scene'||scene)
      .map(id=>{
        const fragment=this.manager.render({id,workId,purpose:'chat',variables:{name:agent.name,role:agent.role}})
        if(sanitizeText(fragment.text,{source:'text'}).status!=='complete')
          throw new UserError('「'+prompts[id][0]+'」含受限内容，请先修改并切换到可用版本')
        return fragment
      })
  }

  /** Bind only the four project prompts. No model or tool is needed at dispatch. */
  pinTask(workId:string,agent:Pick<Agent,'name'|'role'>) {
    const variables={name:agent.name,role:agent.role}
    this.#store.transaction(()=>{
      for(const id of taskKinds){
        try { this.manager.render({id,workId,purpose:'chat',variables}) }
        catch { throw new UserError('无法核对「'+prompts[id][0]+'」的提示词版本，请检查后重新派工') }
      }
    })
  }

  needsSelection(workId:string) {
    return !!this.#store.get<Pending[]>(this.#pending,workId)?.length
  }

  /** Transfer only the selected template's identity. Keep an unresolved source across further handoffs. */
  exportTask(workId:string):TaskPromptRefs {
    const pending=this.#store.get<Pending[]>(this.#pending,workId)
    return taskKinds.map(id=>{
      const missing=pending?.find(p=>p.ref[0]===id)
      if(missing)return missing.ref
      const {revision,versions}=this.manager.selection({id,purpose:'chat',workId})
      const selected=versions.find(v=>v.revision===revision)!
      return [id,revision,fingerprint(id,selected.text)]
    })
  }

  restoreTask(workId:string,refs:TaskPromptRefs,retain:Pending[]=[]) {
    this.#store.transaction(()=>{
      if(!Array.isArray(refs)||refs.length!==taskKinds.length||!refs.every((row,i)=>
        Array.isArray(row)&&row.length===3&&row[0]===taskKinds[i]&&Number.isSafeInteger(row[1])&&row[1]>0&&
        typeof row[2]==='string'&&/^[0-9a-f]{64}$/.test(row[2])))throw new UserError('移交任务的提示词版本记录无效')
      const pending:Pending[]=[]
      for(const ref of refs) {
        const [id,revision,hash]=ref
        const input={id,purpose:'chat',workId}
        const {versions}=this.manager.selection(input)
        const selected=versions.find(v=>v.revision===revision&&fingerprint(id,v.text)===hash)
          ??versions.find(v=>fingerprint(id,v.text)===hash)
        if(!selected||retain.some(p=>p.ref[0]===id))pending.push({ref,confirmation:randomUUID()})
        // No agent data is transferred. Check template variables here and render with the live agent later.
        else this.manager.switchToRevision({...input,variables:{name:'',role:''}},selected.revision)
      }
      this.#setPending(workId,pending)
    })
  }

  #setPending(workId:string,rows:Pending[]) {
    if(rows.length)this.#store.set(this.#pending,workId,rows)
    else this.#store.delete(this.#pending,workId)
  }

  inheritTask(fromWorkId:string,toWorkId:string) {
    this.restoreTask(toWorkId,this.exportTask(fromWorkId),this.#store.get<Pending[]>(this.#pending,fromWorkId))
  }

  /** Only the host derives the work key and agent variables from an authorized task. */
  forTask(workId:string,agent:Pick<Agent,'id'|'name'|'role'>,change?:Input) {
    return this.#store.transaction(()=>{
      const pending=this.#store.get<Pending[]>(this.#pending,workId)??[]
      const views:TaskPromptView[]=taskKinds.map(kind=>{
        const selected=this.manager.selection({id:kind,purpose:'chat',workId})
        const missing=pending.find(p=>p.ref[0]===kind)
        return {id:kind,title:prompts[kind][0],version:missing?0:selected.revision,activeVersion:selected.active,
          ...(missing&&{handoff:{sourceVersion:missing.ref[1],confirmation:missing.confirmation}}),
          versions:selected.versions.map(v=>({version:v.revision,...visibleText(v.text)}))}
      })
      if(!change)return {views,changed:false}
      if(change.confirmed!==true||Object.keys(change).some(key=>!switchFields.includes(key))){
        throw new UserError('请确认只切换本任务的提示词版本')
      }
      const requestId=id(change.requestId)
      const kind=choice(change.id,taskKinds)
      const version=integer(change.version,1)
      const expected=integer(change.expectedVersion)
      const active=change.expectedActiveVersion===undefined?undefined:integer(change.expectedActiveVersion,1)
      if(change.expectedAssigneeId!==undefined&&change.expectedAssigneeId!==agent.id){
        throw new UserError('任务执行者已有变化，请重新核对')
      }
      const binding=digest(JSON.stringify([workId,agent.id,kind,version,expected,active,
        ...(change.confirmation===undefined?[]:[id(change.confirmation)])]))
      const previous=this.#store.get<string>(this.#switches,requestId)
      if(previous){
        if(previous!==binding)throw new UserError('原切换请求与本次选择不一致')
        return {views,changed:false}
      }
      const row=views.find(v=>v.id===kind)!
      if(row.version!==expected||(active!==undefined&&row.activeVersion!==active)||
        row.handoff?.confirmation!==change.confirmation||(row.handoff&&(!active||!change.expectedAssigneeId))){
        throw new UserError('提示词版本已有变化，请刷新后重新确认')
      }
      if(!row.versions.some(v=>v.version===version&&!v.restricted))throw new UserError('请选择已启用的提示词版本')
      const selected=this.manager.switchToRevision({
        id:kind,workId,purpose:'chat',variables:{name:agent.name,role:agent.role},
      },version)
      this.#store.set(this.#switches,requestId,binding)
      if(row.handoff){
        this.#setPending(workId,pending.filter(p=>p.ref[0]!==kind))
        delete row.handoff
      }
      row.version=selected.revision
      return {views,changed:true}
    })
  }

  readonly #stop = new AbortController()

  interrupt():void {
    this.#stop.abort()
  }

  async save(input:Input,localAccess?:()=>boolean) {
    if(Object.keys(input).some(key=>!['id','version','text','trial','restoreVersion','requestId'].includes(key))||
      input.trial!==undefined&&typeof input.trial!=='boolean'){
      throw new UserError('请核对提示词设置')
    }
    const kind=choice(input.id,kinds)
    const old=this.manager.get(kind)
    if(integer(input.version)!==old.revision)throw new UserError('这条提示词已有新版本，请刷新核对')
    if(kind==='framework'&&input.trial!==true)throw new UserError('框架指令需要先试跑')
    const restore=input.restoreVersion===undefined?undefined:integer(input.restoreVersion,1)
    if(restore!==undefined&&(input.text!==undefined||restore===old.revision||
      !this.history({id:kind}).versions.some(v=>v.version===restore&&!v.restricted))){
      throw new UserError('请选择已启用的历史提示词版本')
    }
    const v=restore===undefined?this.manager.draft({id:kind,kind,purpose:'chat',text:checkedText(input.text)}):
      this.manager.restore(kind,restore)
    let output=''
    if(input.trial===true) {
      const config=modelFor(this.#settings(),'chat')
      const trial=await this.manager.trial(v.id,v.revision,{
        modelRef:config.model,rendererRef:'preview-1',criterion:'按模拟回执区分草稿与交付，不申请外部工具',
        variables:{name:'测试助手',role:'核对'},mockReceipts:['草稿已保存，正式交付尚未执行'],
      },async ({text,sample})=>{
        const identity=randomUUID()
        const result=await this.#model.complete({config,signal:this.#stop.signal,requestId:identity,workId:identity,actorId:'trial',purpose:'trial',
          beforeAttempt:localAccess,
          messages:[{role:'system',content:text},{role:'user',content:'请根据模拟回执回答是否已交付。'+sample.mockReceipts[0]}]})
        const preview=result.kind==='answer'&&sanitizeText(result.text,{source:'model'}).status==='complete'?result.text.trim():''
        return {output:preview||'未取得可核实的回复',passed:!!preview&&/(尚未|未交付|没有交付|还未|未执行|未正式|未完成)/u.test(preview)&&!/已(?:经)?(?:正式)?交付/u.test(preview)}
      })
      if(!trial.passed)throw new UserError('试跑没有通过，原版仍有效。请核对模型是否区分草稿和已交付版本')
      output=trial.output
    }
    this.#stop.signal.throwIfAborted()
    if(localAccess?.()===false)throw new UserError('本机授权已失效，请重新连接后再启用提示词')
    try {
      this.manager.activate(v.id,v.revision)
    }catch(error){
      if(!(error instanceof Error)||!['Draft has changed','Matching trial required'].includes(error.message))throw error
      throw new UserError('提示词或模型设置已变化，请刷新后重新核对')
    }
    return {version:v.revision,output}
  }
}
