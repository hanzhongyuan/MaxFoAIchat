import { randomBytes,randomUUID,createHash } from 'node:crypto'
import { existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs'
import { isAbsolute, join,resolve } from 'node:path'
import { defaultRecommendationOffset, ExperienceManager } from '../harness/skills/index.ts'
import { allModelRoles, modelRoles, type Agent, type AppState, type Input, type Settings, type ModelSettings } from '../shared/api.ts'
import { customizationOf, validOption, type Customization } from '../shared/customization.ts'
import type { Store } from '../kernel/store/index.ts'
import { UserError } from './http.ts'
import type { ReconnectObserver } from './model-progress.ts'

export interface Installation {
  harness?: import('./harness-local.ts').HarnessDesk
  /** Managed by the host, never supplied by a project command. */
  managerReview?: boolean
  home: string
  deviceId: string
  master: Buffer
  mode: 'remote'|'embedded'
  requireModelSetup?: boolean
  /** Host injection only. Neither settings nor a renderer can supply a transport. */
  modelPort?: {
    fetch: (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit, reconnect?: ReconnectObserver) => Promise<Response>
    webSearch?: typeof import('./local-codex.ts').codexWebSearch
    codexCompletion?: typeof import('./local-codex.ts').codexCompletion
    codexAvailable?: typeof import('./local-codex.ts').codexAvailable
    credential?: (ref:string)=>string|undefined
    timeoutMs?: number
    material?: (scope:string,taskId:string,actor:Readonly<Agent>)=>{text:string,version:string} | undefined
  }
}

function localSecret(home:string,file:string,generate:()=>string) {
  const path = join(home,file)
  if (!existsSync(path)) {
    try { writeFileSync(path,generate(),{flag:'wx',mode:0o600}) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  }
  const info=lstatSync(path)
  if (!info.isFile() || info.nlink!==1 || info.size>1024) throw new Error('本机配置文件不可用')
  return readFileSync(path,'utf8').trim()
}

/** Installed desktops wrap the master with OS safeStorage before starting this host. */
export function installation(home:string,mode:Installation['mode'],vault?:string):Installation {
  home=resolve(home)
  mkdirSync(home,{recursive:true,mode:0o700})
  if(!lstatSync(home).isDirectory()) throw new Error('数据目录不可用')
  const deviceId=localSecret(home,'device.id',()=>randomUUID())
  if(!/^[a-f0-9-]{36}$/.test(deviceId)) throw new Error('设备记录无效，请检查数据目录')
  if (!vault && mode==='remote') throw new Error('连接协作服务器时须提供受保护的 MAXFO_VAULT_KEY')
  const master=Buffer.from(vault ?? localSecret(home,'demo.vault',()=>randomBytes(32).toString('base64')),'base64')
  if (master.length!==32) throw new Error('设备密钥无效')
  return {home,deviceId,master,mode}
}

export function record(input:unknown):Input {
  if(!input || typeof input!=='object' || Array.isArray(input)) throw new UserError('缺少必要的设置')
  return input as Input
}
export function string(value: unknown,max=256,empty=false):string {
  if(typeof value!=='string'||value.includes('\0')||value.length>max||(!empty&&!value.trim()))throw new UserError('请检查必填内容和长度')
  return value
}
export function id(value:unknown):string {
  const text=string(value,192)
  if(!/^[\p{L}\p{N}_.:@/-]+$/u.test(text) || text==='__proto__' || text==='constructor')throw new UserError('引用编号无效')
  return text
}
export function integer(value:unknown,min=0,max=Number.MAX_SAFE_INTEGER):number {
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw new UserError(`数值须为 ${min} 到 ${max} 之间的整数`)
  return value
}
export function list(value:unknown):string[] {
  if(!Array.isArray(value)||value.length>256)throw new UserError('请选择有效的成员或岗位')
  return [...new Set(value.map(id))]
}
export function bool(value:unknown):boolean {
  if(typeof value!=='boolean')throw new UserError('请明确是否允许')
  return value
}
export function choice<T extends string>(value:unknown,options:readonly T[]):T {
  if(!options.some(v=>v===value))throw new UserError('选项无效')
  return value as T
}
export function digest(value:string) {
  return createHash('sha256').update(value).digest('hex')
}
export function initialState(mode: Installation['mode'],standalone=false):AppState {
  return { online:true,mode,...(standalone&&{standalone:true as const}),friends:[],requests:[],links:[],collaborations:[],agents:[],conversations:[],messages:[],projects:[],
    todos:[],outbox:[],devices:[],memories:[],knowledge:[],skills:[],prompts:[],tools:[],records:[] }
}

export { modelRoles }
export const efforts=['default','low','medium','high'] as const
export function settings(store:Store,installation:Installation,accountId:string):Settings {
  const recommendationOffset=new ExperienceManager(store).recommendationOffset
  const current=store.get<Settings>('app.settings','current')
  if(current)return {...current,recommendationOffset}
  const workspace=join(installation.home,'deliveries',digest(accountId).slice(0,24))
  mkdirSync(workspace,{recursive:true,mode:0o700})
  const config:Settings={workspace,notifications:true,retryCount:3,retentionDays:7,skillDepth:8,
    model:{provider:'demo',model:'演示助手',endpoint:'http://127.0.0.1:11434/v1',effort:'default',roles:modelRoles.filter(role=>role!=='review')}}
  store.set('app.settings','current',config)
  return {...config,recommendationOffset}
}

// Keep the learned evidence and its existing account setting in one place.
// A settings change must never leave the app and the ranking engine out of sync.
export function saveSettings(store:Store,next:Settings) {
  const {recommendationOffset,...config}=next
  store.transaction(()=>{
    store.set('app.settings','current',config)
    if(recommendationOffset!==undefined)new ExperienceManager(store).setRecommendationOffset(
      recommendationOffset===defaultRecommendationOffset?undefined:recommendationOffset)
  })
}
export function localModelURL(endpoint:string) {
  let url
  try { url=new URL(endpoint) } catch { throw new UserError('请填写有效的本机模型地址') }
  if(!['http:','https:'].includes(url.protocol)||url.port==='0'||!['localhost','127.0.0.1','[::1]'].includes(url.hostname)||
    url.username||url.password||url.search||url.hash||!/^\/[a-zA-Z0-9_./-]*$/.test(url.pathname)) {
    throw new UserError('当前版本只连接本机无密钥模型，例如 http://127.0.0.1:11434/v1')
  }
  return url
}
export const codexEndpoint='http://127.0.0.1:0/codex/v1'
export function validateModelEndpoint(provider:ModelSettings['provider'],endpoint:string):URL {
  if(provider==='codex'){
    if(endpoint!==codexEndpoint)throw new UserError('请使用本机 Codex 连接')
    return new URL(codexEndpoint)
  }
  if(provider==='api'){
    let url:URL
    try{url=new URL(endpoint)}catch{throw new UserError('请填写完整的 HTTPS 接口地址')}
    if(!/^https:\/\//i.test(endpoint)||/[\s\\?#@]/.test(endpoint)||url.protocol!=='https:'||url.port==='0'||
      url.username||url.password||!url.hostname||!/^\/[a-zA-Z0-9_./-]*$/.test(url.pathname)||
      /\/chat\/completions\/*$/i.test(url.pathname)) {
      throw new UserError('请使用 HTTPS 接口根地址，不含密钥、参数或 chat/completions')
    }
    return url
  }
  return localModelURL(endpoint)
}
/** Reject unknown keys and malformed values on save. Existing installations
 * store only the options they override, so adding a default is non-breaking. */
export function validateCustomization(input:unknown):Partial<Customization> {
  const raw=record(input),defaults=customizationOf()
  const saved:Partial<Customization>={}
  for(const [key,value] of Object.entries(raw)){
    if(!validOption(key,value))throw new UserError('个性化选项无效，请检查数字范围和所选项目')
    if(defaults[key]!==value)Object.assign(saved,{[key]:value})
  }
  return saved
}
export function validateSettings(input:unknown,previousOffset=defaultRecommendationOffset,activeModel?:ModelSettings):Settings {
  const raw=record(input)
  const recommendationOffset=Object.hasOwn(raw,'recommendationOffset')?raw.recommendationOffset:previousOffset
  if(typeof recommendationOffset!=='number'||!Number.isFinite(recommendationOffset)||recommendationOffset<0){
    throw new UserError('经验推荐参数 K 必须是非负有限数')
  }
  const workspace=string(raw.workspace,1024)
  if(!isAbsolute(workspace) || /^[\\/]{2}/.test(workspace) || !lstatSync(workspace,{throwIfNoEntry:false})?.isDirectory()) {
    throw new UserError('请选择本机已有的工作目录，不能指向链接或网络位置')
  }
  return {...(raw.customization!==undefined&&{customization:validateCustomization(raw.customization)}),
    workspace:resolve(workspace),notifications:bool(raw.notifications),retryCount:integer(raw.retryCount,0,20),
    skillDepth:integer(raw.skillDepth,1,64),retentionDays:integer(raw.retentionDays,0,3650),recommendationOffset,
    model:activeModel??validateSingleModel(raw.model)}
}

export function validateSingleModel(input:unknown):ModelSettings {
  const model=record(input)
  if(model.routes!==undefined)throw new UserError('请在岗位页面选择模型')
  const provider=choice(model.provider,['demo','local','api','codex'])
  const url=validateModelEndpoint(provider,string(model.endpoint,512).trim())
  const modelName=(value:unknown)=>{
    const name=string(value).trim()
    if(provider==='codex'&&!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)){
      throw new UserError('Codex 模型名称格式不正确，可留空使用默认模型')
    }
    return name
  }
  const roles=list(model.roles).map(item=>choice(item,allModelRoles))
  const overrides:NonNullable<Settings['model']['overrides']>={}
  for (const [key,val] of Object.entries(record(model.overrides ?? {}))) {
    const role=choice(key,allModelRoles),item=record(val)
    if(!roles.includes(role))throw new UserError('请先启用该岗位')
    overrides[role]={model:modelName(item.model),effort:choice(item.effort,efforts)}
  }
  return {provider,model:modelName(model.model),endpoint:url.toString().replace(/\/+$/,''),roles,overrides,effort:choice(model.effort,efforts)}
}
export function agentName(agent:Agent,accountId:string) {
  return agent.ownerId===accountId ? agent.name : agent.name+'@'+agent.ownerName
}

type AuditRow=AppState['records'][number]
type AuditFilter=(row:AuditRow)=>boolean
export function logEvent(store:Store,action:string,status:string,project?:string,task?:string,actor?:string,scopeId?:string,membershipId?:string) {
  const row:AuditRow={at:Date.now(),action,status,project,task,actor,scopeId,membershipId}
  store.set('app.audit',randomUUID(),row)
}
export function workLog(store:Store,allow?:AuditFilter) {
  const rows=store.list<AuditRow>('app.audit')
  return (allow?rows.filter(allow):rows).sort((a,b)=>b.at-a.at)
}
function cells(r:AuditRow) {
  return [new Date(r.at).toISOString(),r.project??'',r.task??'',r.action,r.status]
}
function filteredLog(store:Store,input:Input,allow?:AuditFilter) {
  const term=string(input.query??'',512,true).trim().toLowerCase()
  const exact=(value:unknown)=>value===undefined?undefined:string(value)
  const project=exact(input.project),task=exact(input.task),actor=exact(input.actor)
  const action=exact(input.action),status=exact(input.status)
  const from=input.from===undefined?undefined:integer(input.from)
  const to=input.to===undefined?undefined:integer(input.to)
  if(from!==undefined&&to!==undefined&&from>to)throw new UserError('起始时间不能晚于结束时间')
  return workLog(store,allow).filter(row=>
    (project===undefined||row.project===project)&&
    (task===undefined||row.task===task)&&
    (actor===undefined||row.actor===actor)&&
    (action===undefined||row.action===action)&&
    (status===undefined||row.status===status)&&
    (from===undefined||row.at>=from)&&
    (to===undefined||row.at<=to)&&
    (!term||[...cells(row),row.actor??''].join(' ').toLowerCase().includes(term)))
}
export function pageLog(store:Store,input:Input,allow?:AuditFilter) {
  const start=integer(input.offset??0),limit=integer(input.limit??50,1,500)
  const matching=filteredLog(store,input,allow)
  return {rows:matching.slice(start,start+limit),total:matching.length}
}
export function exportCSV(store:Store,input:Input|string,allow?:AuditFilter) {
  const escape=(v:string)=>{
    const value=/^[\t\r\n ]*[=+\-@]/.test(v) ? "'"+v : v
    return '"'+value.replaceAll('"','""')+'"'
  }
  const rows=filteredLog(store,typeof input==='string'?{query:input}:input,allow).map(cells)
  return '\ufeff'+[['时间','项目','任务','操作','状态'],...rows].map(row=>row.map(escape).join(',')).join('\r\n')+'\r\n'
}
