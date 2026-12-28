import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import type {Store} from '../kernel/store/index.ts'
import {allModelRoles, type Input, type ModelRole, type ModelSettings, type Settings} from '../shared/api.ts'
import type {ModelAssignments, ModelCatalog, ModelProfile, ModelSelection} from '../shared/model-catalog.ts'
import {choice, codexEndpoint, digest, efforts, id, logEvent, record, saveSettings, settings,
  string, validateSingleModel, type Installation} from './config.ts'
import {UserError} from './http.ts'
import {agentUsesModel} from './agent-profiles.ts'
import {forgetBinding, hasSelectionBinding, migrateBinding, saveModelBinding, singleConnectionVersion} from './model-connection.ts'

const bucket='app.device.model-catalog'
const slot=(install:Installation, account:string)=>digest(JSON.stringify([account,install.deviceId]))
const conflict=()=>new UserError('模型列表或岗位已在其他窗口更新，请刷新后重新确认')
const demo:ModelProfile={id:'demo',name:'离线演示',provider:'demo',endpoint:'http://127.0.0.1:11434/v1',
  model:'演示助手',effort:'default'}
function asSelection(profile:ModelProfile):ModelSelection {
  const {id:profileId,provider,endpoint,model,effort,connectionId}=profile
  return {profileId,provider,endpoint,model,effort,...(connectionId&&{connectionId})}
}
function defaultName(model:string) {
  return model==='codex-default'?'本机 Codex':model.slice(0,80)
}
function named(profiles:ModelProfile[],name:string,except?:string) {
  return profiles.some(p=>p.id!==except && p.name.toLowerCase()===name.toLowerCase())
}
function fields(input:Input,allowed:string[]) {
  if(Object.keys(input).some(k=>!allowed.includes(k)))throw new UserError('模型设置含有不支持的内容，请重新核对')
}

/** Reading a pre-catalog account never rewrites credentials or task revisions.
 * An explicit role override remains independent from changes to a profile default. */
function fromSingle(model:ModelSettings,install:Installation,account:string,connectionVersion?:string):ModelCatalog {
  if(model.routes)throw new UserError('未能读取这台设备的模型列表，请核对本机数据')
  const profiles:ModelProfile[]=[]
  const assignments:ModelAssignments={}
  if(install.mode==='embedded'||model.provider==='demo')profiles.push({...demo})
  const {provider,endpoint}=model
  function include(value:Pick<ModelSettings,'model'|'effort'>) {
    if(provider==='demo')return demo
    const saved=profiles.find(p=>p.provider===provider&&p.model===value.model)
    if(saved)return saved
    const base=defaultName(value.model)
    let name=base
    for(let i=2;named(profiles,name);i++)name=base.slice(0,74)+' ('+i+')'
    const item={id:'legacy-'+profiles.length,name,provider,endpoint,model:value.model,effort:value.effort}
    profiles.push(item)
    return item
  }
  const primary=include(model)
  for(const role of model.roles){
    const custom=model.overrides?.[role]
    const profile=custom?include(custom):primary
    assignments[role]={profileId:profile.id,...(custom&&{effort:custom.effort})}
  }
  return {revision:digest(JSON.stringify([slot(install,account),model,...(connectionVersion?[connectionVersion]:[])])),profiles,assignments}
}

export function modelCatalog(store:Store,install:Installation,account:string,model:ModelSettings):ModelCatalog {
  return store.get<ModelCatalog>(bucket,slot(install,account))??
    fromSingle(model,install,account,singleConnectionVersion(store,install,account))
}

function readProfile(input:unknown, profiles:ModelProfile[]) {
  const spec=record(input)
  fields(spec,['id','name','provider','model','endpoint','effort','connectionId'])
  const profileId=spec.id===undefined?randomUUID():id(spec.id)
  const previous=profiles.find(p=>p.id===profileId)
  if(spec.id!==undefined&&!previous)throw conflict()
  if(spec.connectionId!==undefined&&spec.connectionId!==previous?.connectionId)throw conflict()
  if(previous?.provider==='demo'||spec.provider==='demo')throw new UserError('离线演示是内置选项，不能修改')
  const isCodex=spec.provider==='codex'
  const single=validateSingleModel({
    provider:spec.provider,endpoint:isCodex?codexEndpoint:spec.endpoint,
    model:isCodex && !string(spec.model??'',128,true).trim()?'codex-default':spec.model,
    effort:spec.effort,roles:['chat'],
  })
  const {provider,endpoint,model,effort}=single
  const name=string(spec.name??'',80,true).trim()||defaultName(model)
  if(/[\r\n\t]/.test(name+model))throw new UserError('模型和显示名称不能包含换行或制表符')
  if(named(profiles,name,profileId))throw new UserError('已有同名模型，请换一个显示名称')
  return {id:profileId,name,provider,endpoint,model,effort}
}

function readAssignments(input:unknown):ModelAssignments {
  const result:ModelAssignments={}
  for(const [key,raw] of Object.entries(record(input))) {
    const role=choice(key,allModelRoles), item=record(raw)
    fields(item,['profileId','effort'])
    result[role]={profileId:id(item.profileId),...(item.effort!==undefined&&{effort:choice(item.effort,efforts)})}
  }
  if(!result.chat)throw new UserError('请为日常对话选择模型')
  return result
}

function resolveProfile(catalog:ModelCatalog,role:ModelRole) {
  const entry=catalog.assignments[role]
  const profile=entry&&catalog.profiles.find(p=>p.id===entry.profileId)
  if(!profile)throw new UserError('未找到所选的岗位模型，请重新选择')
  return profile
}

/** No unused profile or credential is part of the effective settings. */
function effective(catalog:ModelCatalog,install:Installation):ModelSettings {
  const {assignments}=catalog
  const chat=resolveProfile(catalog,'chat')
  if(chat.provider==='demo' && install.requireModelSetup)throw new UserError('请为日常对话选择真实模型')
  const settings:ModelSettings={provider:chat.provider,endpoint:chat.endpoint,model:chat.model,
    effort:assignments.chat?.effort??chat.effort,roles:[],overrides:{},routes:{}}
  for(const role of allModelRoles) {
    const entry=assignments[role]
    if(!entry)continue
    const profile=resolveProfile(catalog,role)
    if((profile.provider==='demo')!==(chat.provider==='demo'))throw new UserError('离线演示与真实岗位模型不能混用，请重新选择')
    settings.roles.push(role)
    settings.routes![role]={profileId:profile.id,provider:profile.provider,endpoint:profile.endpoint,
      ...(profile.connectionId&&{connectionId:profile.connectionId})}
    if(role!=='chat')settings.overrides![role]={model:profile.model,effort:entry.effort??profile.effort}
  }
  return settings
}

/** A lost chat binding reopens onboarding. Keep other profiles available for
 * manual review, and grant only the roles selected again in this wizard. */
export function repairModelCatalog(store:Store,install:Installation,account:string,single:ModelSettings,key?:string) {
  const location=slot(install,account)
  const saved=store.get<ModelCatalog>(bucket,location)
  if(!saved)throw new UserError('未能读取本机模型目录，请检查设备数据')
  const fresh=fromSingle(single,install,account)
  const assignments:ModelAssignments={}
  const replaced=saved.assignments.chat?.profileId
  const used=new Map<string,string>()
  for(const role of single.roles) {
    const selected=resolveProfile(fresh,role)
    let nextId=used.get(selected.id)
    if(!nextId) {
      const old=role==='chat'?saved.profiles.find(p=>p.id===replaced):undefined
      nextId=old?.id??randomUUID()
      const profile={...selected,id:nextId,connectionId:randomUUID()}
      if(old&&old.provider===profile.provider&&old.endpoint===profile.endpoint&&old.model===profile.model)profile.name=old.name
      for(let i=2;named(saved.profiles,profile.name,nextId);i++)profile.name=selected.name.slice(0,74)+' ('+i+')'
      if(old)saved.profiles.splice(saved.profiles.indexOf(old),1,profile)
      else saved.profiles.push(profile)
      saveModelBinding(store,install,account,asSelection(profile),key)
      used.set(selected.id,nextId)
    }
    assignments[role]={...fresh.assignments[role],profileId:nextId}
  }
  const catalog={...saved,revision:randomUUID(),assignments}
  const model=effective(catalog,install)
  store.set(bucket,location,catalog)
  return model
}

export async function editModels(store:Store,install:Installation,account:string,action:string,input:Input,
  current:()=>boolean):Promise<Settings> {
  const before=settings(store,install,account)
  const original=modelCatalog(store,install,account,before.model)
  if(input.revision!==original.revision)throw conflict()
  const next=structuredClone(original)
  let change:ModelProfile|undefined
  let remove:string|undefined
  let key:string|undefined
  let label:string
  if(action==='model.save') {
    fields(input,['revision','profile','apiKey'])
    change=readProfile(input.profile,next.profiles)
    key=input.apiKey===undefined?undefined:string(input.apiKey,8192,true).trim()
    if(key&&change.provider!=='api')throw new UserError('本机模式不需要 API 密钥')
    const index=next.profiles.findIndex(p=>p.id===change!.id)
    if(index<0) {
      if(next.profiles.length>=128)throw new UserError('模型列表已满，请先移除不再使用的模型')
      next.profiles.push(change)
    } else {
      const previous=next.profiles[index]
      if(key||previous.provider!==change.provider||previous.endpoint!==change.endpoint)change.connectionId=randomUUID()
      else if(previous.connectionId)change.connectionId=previous.connectionId
      next.profiles[index]=change
    }
    label=index<0?'添加模型':'修改模型'
    if(change.provider==='codex') {
      const {codexAvailable}=await import('./local-codex.ts')
      if(!await (install.modelPort?.codexAvailable ?? codexAvailable)())throw new UserError('未检测到已登录的本机 Codex，请安装并登录后重试')
    }
  } else if(action==='model.delete') {
    fields(input,['revision','id'])
    remove=id(input.id)
    const profile=next.profiles.find(p=>p.id===remove)
    if(!profile)throw conflict()
    if(profile.provider==='demo')throw new UserError('离线演示是内置选项，不能删除')
    if(Object.values(next.assignments).some(v=>v.profileId===remove))throw new UserError('仍有岗位在使用该模型，请先到岗位页面改选')
    next.profiles=next.profiles.filter(p=>p.id!==remove)
    label='删除模型'
  } else if(action==='model.assign') {
    fields(input,['revision','assignments'])
    next.assignments=readAssignments(input.assignments)
    label='分配岗位模型'
  } else throw new UserError('未识别的模型操作')
  const model=effective(next,install)
  next.revision=randomUUID()
  if(!current())throw new UserError('请先重新登录')
  return store.transaction(()=>{
    const latest=settings(store,install,account)
    if(!isDeepStrictEqual(latest,before)||modelCatalog(store,install,account,latest.model).revision!==original.revision)throw conflict()
    if(remove&&agentUsesModel(store,install,account,remove))throw new UserError('有智能体在使用这个模型，请先到「设置 → 智能体」更换')
    if(!before.model.routes) {
      for(const old of original.profiles)migrateBinding(store,install,account,asSelection(old))
      forgetBinding(store,install,account)
    }
    if(change)saveModelBinding(store,install,account,asSelection(change),key)
    if(remove)forgetBinding(store,install,account,remove)
    for(const profile of next.profiles) {
      if(profile.provider!=='demo' && Object.values(next.assignments).some(v=>v.profileId===profile.id) &&
          !hasSelectionBinding(store,install,account,asSelection(profile)))throw new UserError('所选模型缺少可用连接，请先编辑模型')
    }
    const updated={...before,model}
    store.set(bucket,slot(install,account),next)
    saveSettings(store,updated)
    logEvent(store,label,'完成')
    return updated
  })
}
