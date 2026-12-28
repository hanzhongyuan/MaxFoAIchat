import {randomUUID} from 'node:crypto'
import type {Store} from '../kernel/store/index.ts'
import {open,seal} from '../app/sync/envelope.ts'
import {defaultAgent,type DefaultAgent} from '../app/defaults/index.ts'
import type {Agent,AgentProfileDraft,AppState,Input,ModelSettings} from '../shared/api.ts'
import {capabilityEnabled,type CapabilityGroup} from '../shared/agent-capabilities.ts'
import {parseCapabilities} from './agent-capabilities.ts'
import type {ModelCatalog} from '../shared/model-catalog.ts'
import {choice,digest,efforts,id,record,string,type Installation} from './config.ts'
import {hasModelBinding,modelConnection} from './model-connection.ts'
import type {AgentTemplates} from './agent-templates.ts'
import {UserError} from './http.ts'

interface Saved extends AgentProfileDraft {
  revision:string
  original?:DefaultAgent
  createdWith?:string
  pinnedOnly?:true
}
interface ProjectRole {
  agentId:string
  instructions?:string
}
export interface PersonalChat {
  revision:string
  instructions?:string
  model?:ModelSettings
  port?:Installation['modelPort']
}

const bucket=(install:Installation,account:string)=>'app.device.agents.'+digest(JSON.stringify([account,install.deviceId]))
const conflict=()=>new UserError('智能体设置已更新，请重新打开后再编辑')
const changed=()=>new UserError('模板目录已更新，请重新选择并核对模板')
const unavailable=()=>new UserError('智能体的个人对话模型不可用，请在「编辑智能体」中重新选择')

function read(store:Store,install:Installation,account:string,agentId:string) {
  const scope=bucket(install,account)
  const saved=store.get<string>(scope,agentId)
  if(!saved)return
  try{return open<Saved>(install.master,[scope,agentId],saved)}
  catch{throw new UserError('本机智能体设置无法读取，请检查设备数据')}
}

export function agentUsesModel(store:Store,install:Installation,account:string,profileId:string) {
  return store.entries<string>(bucket(install,account)).some(([agentId])=>
    read(store,install,account,agentId)?.profileId===profileId)
}

/** This is a local, owner-only preference, separate from the shared directory.
 * Built-in template snapshots never include editable private instructions. */
export class AgentProfiles {
  readonly #store:Store
  readonly #install:Installation
  readonly #account:string
  readonly #templates:AgentTemplates
  readonly #catalog:()=>ModelCatalog
  readonly #current:()=>ModelSettings
  readonly #abilities:(actor?:Agent)=>CapabilityGroup[]
  readonly #flags=new Map<string,{cipher:string,settings?:Record<string,boolean>}>()
  constructor(store:Store,install:Installation,account:string,templates:AgentTemplates,
    catalog:()=>ModelCatalog,current:()=>ModelSettings,abilities:(actor?:Agent)=>CapabilityGroup[]) {
    this.#store=store
    this.#install=install
    this.#account=account
    this.#templates=templates
    this.#catalog=catalog
    this.#current=current
    this.#abilities=abilities
  }
  #own(agent:Agent|undefined):asserts agent is Agent {
    if(!agent||agent.ownerId!==this.#account||agent.manager)throw new UserError('只能编辑自己的普通智能体')
  }
  #get(agentId:string){return read(this.#store,this.#install,this.#account,agentId)}
  // The tool broker may check each candidate several times. Cache only the
  // toggles and compare the encrypted value on every check, even across windows.
  #capabilities(agent:Agent) {
    const cipher=this.#store.get<string>(bucket(this.#install,this.#account),agent.id)
    if(!cipher){this.#flags.delete(agent.id);return}
    const cached=this.#flags.get(agent.id)
    if(cached?.cipher===cipher)return cached.settings
    const settings=this.#get(agent.id)?.capabilities
    this.#flags.set(agent.id,{cipher,settings})
    return settings
  }
  allows(agent:Agent,key:string){
    return agent.ownerId===this.#account&&capabilityEnabled(this.#capabilities(agent),!!agent.manager,key)
  }
  abilityVersion(agent:Agent){
    return JSON.stringify(this.#capabilities(agent)??{})
  }
  #write(agentId:string,value:Saved) {
    const key=bucket(this.#install,this.#account)
    this.#store.set(key,agentId,seal(this.#install.master,[key,agentId],value))
  }
  // Keep role snapshots out of shared prompt references and project handoffs.
  // Bind even an empty role so a subsequent edit cannot affect dispatched work.
  #projectRole(workId:string) {
    const scope=bucket(this.#install,this.#account)+'.projectRoles'
    const cipher=this.#store.get<string>(scope,workId)
    if(!cipher)return
    try{return open<ProjectRole>(this.#install.master,[scope,workId],cipher)}
    catch{throw new UserError('本机项目岗位指令无法读取，请检查设备数据')}
  }
  #saveProjectRole(workId:string,role:ProjectRole) {
    const scope=bucket(this.#install,this.#account)+'.projectRoles'
    this.#store.set(scope,workId,seal(this.#install.master,[scope,workId],role))
  }
  pinProjectRole(workId:string,agent:Agent) {
    this.#own(agent)
    if(this.#projectRole(workId)?.agentId===agent.id)return
    const template=this.template(agent)
    const instructions=this.#get(agent.id)?.projectInstructions??
      template?.instructions.replace('你是'+template.name,()=> '你是'+agent.name)
    this.#saveProjectRole(workId,{agentId:agent.id,instructions})
  }
  inheritProjectRole(from:string,to:string) {
    const role=this.#projectRole(from)
    if(role&&!this.#projectRole(to))this.#saveProjectRole(to,role)
  }
  projectInstructions(workId:string,agent:Agent) {
    this.#own(agent)
    const role=this.#projectRole(workId)
    if(role?.agentId===agent.id)return role.instructions
  }
  #chat(profile:AgentProfileDraft) {
    const current=this.#current()
    const item=this.#catalog().profiles.find(p=>p.id===profile.profileId)
    if(!item||item.provider==='demo'||!current.roles.includes('chat'))throw unavailable()
    const {provider,endpoint,model,connectionId}=item
    // Older installations have a single key slot until the first catalog edit.
    const selected:ModelSettings={provider,endpoint,model,effort:profile.effort??item.effort,roles:['chat'],
      ...(current.routes&&{routes:{chat:{provider,endpoint,profileId:item.id,...(connectionId&&{connectionId})}}})}
    if(!hasModelBinding(this.#store,this.#install,this.#account,selected))throw unavailable()
    return selected
  }
  #draft(input:Input,actor?:Agent,prior?:Saved):AgentProfileDraft {
    const draft=record(input.profile)
    if(Object.keys(draft).some(k=>!['instructions','projectInstructions','profileId','effort','capabilities'].includes(k))){
      throw new UserError('智能体设置只接受工作指令、模型、推理强度和能力选择')
    }
    const instructions=string(draft.instructions??'',8000,true).trim()
    const next:AgentProfileDraft=instructions?{instructions}:{}
    const projectInstructions=string(draft.projectInstructions??'',8000,true).trim()
    if(projectInstructions)next.projectInstructions=projectInstructions
    const capabilities=draft.capabilities===undefined?prior?.capabilities:
      parseCapabilities(draft.capabilities,this.#abilities(actor),prior?.capabilities)
    if(capabilities&&Object.keys(capabilities).length)next.capabilities=capabilities
    if(draft.profileId!==undefined) {
      if(this.#catalog().revision!==input.catalogRevision)throw new UserError('模型列表已更新，请重新选择')
      next.profileId=id(draft.profileId)
      if(draft.effort!==undefined)next.effort=choice(draft.effort,efforts)
      this.#chat(next)
    }else if(draft.effort!==undefined)throw new UserError('请先选择个人对话模型')
    return next
  }
  // Validate before creating a public card. A retry of the same request must
  // not undo a subsequent edit, even if the conversation response was lost.
  creation(input:Input) {
    const original=input.templateId!==undefined?this.#templates.get(id(input.templateId)):undefined
    if(input.templateId!==undefined&&(!original||input.templateRevision!==undefined&&
      input.templateRevision!==this.#templates.currentRevision()))throw changed()
    const profile=input.profile!==undefined?this.#draft(input):{}
    const stamp=digest(JSON.stringify([original,profile]))
    return {original,commit:(agent:Agent)=>{
      this.#own(agent)
      if(!original&&!Object.keys(profile).length)return
      if(agent.templateId!==original?.id||original&&agent.role!==original.role)throw changed()
      const existing=this.#get(agent.id)
      if(existing){
        if(existing.createdWith===stamp)return
        // A notification can deliver the new card before the response to
        // createAgent. Only replace an untouched automatic template pin.
        if(!existing.pinnedOnly||!original||digest(JSON.stringify(existing.original))!==digest(JSON.stringify(original)))throw conflict()
      }
      if(profile.profileId)this.#draft(input)
      this.#write(agent.id,{...profile,revision:randomUUID(),createdWith:stamp,...(original&&{original})})
    }}
  }
  #updateFor(agent:Agent,saved:Saved) {
    if(saved.instructions||!saved.original||!agent.templateId)return
    const next=this.#templates.get(agent.templateId)
    if(next&&next.role===agent.role&&next.instructions!==saved.original.instructions)return next
  }
  updateTemplate(cards:Agent[],input:Input) {
    const agent=cards.find(a=>a.id===input.agentId)
    this.#own(agent)
    this.#store.transaction(()=>{
      const saved=this.#get(agent.id)
      if(!saved||saved.revision!==input.revision)throw conflict()
      const original=this.#updateFor(agent,saved)
      if(!original||input.templateRevision!==this.#templates.currentRevision())throw changed()
      const {pinnedOnly:_,...previous}=saved
      this.#write(agent.id,{...previous,original,revision:randomUUID()})
    })
  }
  edit(cards:Agent[],input:Input) {
    const agent=cards.find(a=>a.id===input.agentId)
    this.#own(agent)
    this.#store.transaction(()=>{
      const previous=this.#get(agent.id)
      if((previous?.revision??'')!==input.revision)throw conflict()
      const profile=this.#draft(input,agent,previous)
      let original=previous?.original
      if(input.templateRevision!==undefined){
        const selected=previous&&this.#updateFor(agent,previous)
        if(!selected||input.templateRevision!==this.#templates.currentRevision())throw changed()
        original=selected
      }
      this.#write(agent.id,{...profile,revision:randomUUID(),...(original&&{original}),
        ...(previous?.createdWith&&{createdWith:previous.createdWith})})
    })
  }
  editManager(manager:Agent,input:Input) {
    if(!manager.manager||manager.shared||manager.id!==input.agentId||manager.ownerId!==this.#account)
      throw new UserError('只能设置本群当前的管理员能力')
    this.#store.transaction(()=>{
      const previous=this.#get(manager.id)
      if((previous?.revision??'')!==input.revision)throw conflict()
      const capabilities=parseCapabilities(input.capabilities,this.#abilities(manager),previous?.capabilities)
      this.#write(manager.id,{revision:randomUUID(),...(Object.keys(capabilities).length&&{capabilities})})
    })
  }
  // Pin an old installation's official definition once, before refreshing its
  // catalog. Future catalog updates do not change active assistants in place.
  pin(cards:Agent[]) {
    for(const agent of cards) {
      if(!agent.templateId||agent.ownerId!==this.#account||agent.manager)continue
      if(this.#store.get(bucket(this.#install,this.#account),agent.id))continue
      const original=this.#templates.get(agent.templateId)??defaultAgent(agent.templateId)
      if(original&&original.role===agent.role)this.#write(agent.id,{revision:randomUUID(),original,pinnedOnly:true})
    }
  }
  project(out:AppState,cards:Agent[]) {
    out.templates=this.#templates.list().map(item=>({...item}))
    out.templateRevision=this.#templates.currentRevision()
    for(const card of cards) {
      if(card.ownerId!==this.#account||card.manager&&card.shared)continue
      const entry=this.#get(card.id)
      if(!entry)continue
      if(card.manager){
        (out.agentProfiles??={})[card.id]={revision:entry.revision,...(entry.capabilities&&{capabilities:entry.capabilities})}
        continue
      }
      const {original,createdWith:_,pinnedOnly:_pin,...profile}=entry
      if(original)(out.agentTemplates??={})[card.id]=original
      if(this.#updateFor(card,entry))(out.agentTemplateUpdates??=[]).push(card.id)
      out.agentProfiles??={}
      out.agentProfiles[card.id]=profile
    }
  }
  template(agent:Agent) {
    if(agent.ownerId!==this.#account||!agent.templateId||agent.manager)return
    return this.#get(agent.id)?.original??this.#templates.get(agent.templateId)??defaultAgent(agent.templateId)
  }
  personal(agent:Agent):PersonalChat|undefined {
    this.#own(agent)
    const saved=this.#get(agent.id)
    if(!saved)return
    const {revision,instructions}=saved
    if(!saved.profileId)return {revision,instructions}
    const current=()=>{
      if(this.#get(agent.id)?.revision!==revision)throw conflict()
      return this.#chat(saved)
    }
    return {revision,instructions,model:current(),port:modelConnection(this.#store,this.#install,this.#account,current)}
  }
}
