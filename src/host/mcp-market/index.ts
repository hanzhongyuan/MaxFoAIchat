import type { ToolContext, ToolManager, ToolSummary, ToolManagerOptions } from '../../harness/tools/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import type { Agent, Input, Settings } from '../../shared/api.ts'
import type { McpMarketView, McpSearch } from '../../shared/mcp-market.ts'
import { featuredSkills } from '../../shared/featured-skills.ts'
import type { Learning } from '../learning.ts'
import { installSkill, readySkill } from './install-skill.ts'
import { skillOffers } from './skill-offers.ts'
import type { SystemRolePort } from '../../shared/system-roles.ts'
import { bool, choice, digest, id, string, type Installation } from '../config.ts'
import { UserError } from '../http.ts'
import { compareOffers } from './compare.ts'
import { InstalledMcp } from './installed.ts'
import { providers } from './providers.ts'
import { remotes } from './remotes.ts'
import { McpRequests } from './requests.ts'
import { capabilityNeed, rankCapabilities, searchOffers, topicFor, type ToolTopic } from './search.ts'
import { verifyTools } from './suitability.ts'

const catalog = [...providers, ...remotes]
const preferenceKey = 'app.device.mcp.preferences'
type Preferences = Pick<McpMarketView,'automatic'|'onlineSearch'|'weatherAccess'>
const defaults:Preferences = {automatic:true,onlineSearch:true,weatherAccess:false}
const weather = (id:string) => id === 'open-meteo' || id === 'open-meteo-gfs'
function skillTerm(term:string){
  return /^(?:安装技能|获取技能|install skill)[\s:：]+(.{1,80})$/iu.exec(term.trim())?.[1]?.trim()
}

// Display labels only. Directory entries can be supplied by third parties,
// and even a short, manually typed search can contain a private address.
function publicLabel(text:string|undefined){
  if(text && /^[\p{L}\p{N}\p{M} ，、。？！；（）「」《》·_+-]{1,128}$/u.test(text)
    && !/附件|凭据|密钥|密码|令牌|[a-z0-9_-]{32}/iu.test(text))return text
}
function searchResult(page:McpSearch){
  const rows=page.offers.map(item=>{
    const known=catalog.find(row=>row.id===item.id)
    const label=known?.name??publicLabel(item.name)??'在线目录候选'
    const state=item.installable?'可申请安装':known&&item.note?item.note:'仅供查看'
    return label+'（'+state+'）'+(known?' '+known.description:'')
  })
  return [page.reason,...rows,page.notice].filter(Boolean).join('\n')
}
interface Options {
  learning?:Learning
  accountId:string
  deviceId:string
  agents:()=>Agent[]
  online:()=>boolean
  scope?:(conversationId:string)=>string|undefined
  settings:()=>Settings
  systemRoles?:SystemRolePort
  modelPort?:Installation['modelPort']
  fetch?:typeof fetch
}

export interface ToolRequestContext {
  actorId:string
  conversationId:string
  taskId?:string
  requestId:string
}
export const discoveryGuidance = [
  '需要工具时使用 find_tool 的 query 向工具管理员描述本步用途和所需输入输出，例如“按城市查询明日天气预报”“时区时间换算”“长度单位换算”。不要传入用户资料、地点、文件名、账号或整句需求。',
  '它先查本机，缺少时会比较 MCP 并在当前会话申请安装。获得摘要后用 find_tool 的 ref 加载选定工具，再实际调用。',
  '工具管理员只提供工具。你负责核实数据、处理业务并回复用户。收到拒绝、权限不足或没有可用服务时不得重复申请、虚构结果或把申请当成交付。',
  '只浏览技能请查找 find_skill。需要安装或复用指定技能时用 find_tool 的 query 写“安装技能 ”加功能关键词，例如“安装技能 会议纪要”。只在安装、试跑通过后按返回的技能步骤工作。',
  'MCP_NETWORK_DENIED 表示天气查询未授权，可请用户在设置的 MCP 管理中开启天气数据授权。',
].join('\n')

/** The host brokers a tool for one authenticated actor. It never delegates
 * the task, gives a model a shell, or runs commands from registry metadata. */
export class McpMarket {
  readonly #store:Store
  readonly #options:Options
  readonly #partition:string
  readonly #installed:InstalledMcp
  readonly #requests:McpRequests
  readonly #stop=new AbortController()
  #prefs:Preferences

  constructor(store:Store,options:Options){
    this.#store=store
    this.#options=options
    this.#partition=digest(JSON.stringify([options.accountId,options.deviceId]))
    this.#prefs=store.get<Preferences>(preferenceKey,this.#partition)??{...defaults}
    this.#installed=new InstalledMcp(store,this.#partition,options.fetch)
    this.#requests=new McpRequests(store,this.#partition,(name,actor,can,signal,row)=>{
      if(name.startsWith('skill-')&&options.learning){
        const scope=row.taskId?row.conversationId:options.accountId
        const title=skillOffers.find(item=>item.id===name)?.name??'精选技能'
        return this.#local('安装并试跑精选技能',
          '为'+this.#recipient(actor)+'在'+(row.taskId?'当前项目':'个人范围')+'安装并试跑「'+title+'」。',
          ()=>installSkill(options.learning!,name,actor,scope,can,signal),
          result=>'「'+result.offer.name+'」已通过试跑并启用。',signal)
      }
      return this.#install(name,actor,can,signal)
    },{always:conversationId=>this.directInstall(conversationId)===true})
    this.#requests.configure(this.#prefs.automatic)
  }

  #agent(actorId:string){
    return this.#options.agents().find(a=>a.id===actorId&&a.ownerId===this.#options.accountId&&!a.manager)
  }
  #live(actorId?:string){
    return !this.#stop.signal.aborted && this.#options.online() && (!actorId||!!this.#agent(actorId))
  }
  get weatherAccess(){return this.#prefs.weatherAccess}
  rank(query:string,entries:readonly ToolSummary[]){
    if(skillTerm(query))return []
    return rankCapabilities(query,entries,catalog)
  }
  /** Decisions live only in this turn. An approved summary may be resolved
   * once more by ref without another model call, never across a new goal. */
  lookup(context:ToolRequestContext,task:string,current:()=>boolean,stop:AbortSignal,
    thinking:(active:boolean)=>void){
    const reviewed=new Set<string>()
    const rejected=new Set<string>()
    const failed=new Map<string,string>()
    const can=()=>!stop.aborted&&this.#live(context.actorId)&&current()
    const checkLookup:NonNullable<ToolManagerOptions['checkLookup']>=async(ctx,input,candidates)=>{
      if(!can())return {allowed:[],notice:'使用工具的权限已变化。'}
      const exact='ref' in input||input.exact
      if(exact&&candidates.length===1){
        const {ref}=candidates[0]
        if(reviewed.has(ref))return {allowed:[ref]}
        if(failed.has(ref))return {allowed:[],notice:failed.get(ref)}
      }
      const term='query' in input?input.query:candidates[0]?.name??''
      const need=capabilityNeed(term,task)
      thinking(true)
      try{
        const decision=await verifyTools(need,candidates,{
          store:this.#store,settings:this.#options.settings,port:this.#options.modelPort,
          systemRoles:this.#options.systemRoles,signal:AbortSignal.any([stop,ctx.signal]),authorize:can,
        })
        if(!can())return {allowed:[],notice:'使用工具的权限已变化。'}
        for(const item of candidates){
          if(decision.verified&&decision.allowed.includes(item.ref)){
            reviewed.add(item.ref)
            failed.delete(item.ref)
          }else{
            reviewed.delete(item.ref)
            failed.set(item.ref,decision.reason)
          }
        }
        if(!decision.verified||exact&&!decision.allowed.length)return {allowed:[],notice:decision.reason}
        if(!decision.allowed.length){
          const topic=topicFor(term,catalog)
          const installed=this.#installed.list().filter(row=>row.actorId===context.actorId)
          if(!topic.matches.some(offer=>!installed.some(item=>item.offer.id===offer.id))&&
            (topic.matches.length||!topic.keyword))return {allowed:[],notice:decision.reason}
          rejected.add(term)
        }
        return {allowed:decision.allowed}
      }finally{thinking(false)}
    }
    const onMissing:NonNullable<ToolManagerOptions['onMissing']>=(ctx,query)=>
      this.missing(context,query,current,AbortSignal.any([ctx.signal,stop]),capabilityNeed(query,task),rejected.has(query))
    return {checkLookup,onMissing,verified:(ref:string)=>reviewed.has(ref)&&can()}
  }
  list(){return this.#requests.list()}
  handling(conversationId:string,taskId:string,actorId:string){
    return this.#requests.activeOrRecent(conversationId,taskId,actorId)
  }
  #grantKey(conversationId:string){
    const scope=this.#options.scope?.(conversationId)
    return scope&&digest(JSON.stringify([this.#partition,scope]))
  }
  directInstall(conversationId:string){
    const key=this.#grantKey(conversationId)
    if(key)return this.#store.get<boolean>(preferenceKey+'.scope',key)===true
  }
  #grant(key:string,allow:boolean){
    if(allow)this.#store.set(preferenceKey+'.scope',key,true)
    else this.#store.delete(preferenceKey+'.scope',key)
    this.#requests.applyPolicy()
  }
  #set(next:Preferences){
    this.#store.set(preferenceKey,this.#partition,next)
    this.#prefs=next
    this.#requests.configure(next.automatic)
  }

  #recipient(actorId:string) {
    const name=publicLabel(this.#agent(actorId)?.name)
    return name?'智能体「'+name+'」':'当前智能体'
  }

  async #local<T>(operation:string,demand:string,work:()=>Promise<T>,describe:(value:T)=>string,signal?:AbortSignal){
    const finish=this.#options.systemRoles?.begin('tools',{kind:'local',operation,demand})
    try{
      const value=await work()
      finish?.('succeeded',describe(value))
      return value
    }catch(error){
      const stopped=this.#stop.signal.aborted||signal?.aborted
      const reason=error instanceof UserError?publicLabel(error.message):undefined
      finish?.(stopped?'cancelled':'failed',reason)
      throw error
    }
  }

  async #search(topic:ToolTopic,actorId:string|undefined,can:()=>boolean,signal:AbortSignal,need?:string) {
    const includeRegistry=this.#prefs.onlineSearch&&!!topic.keyword
    const valid=()=>can()&&(!includeRegistry||this.#prefs.onlineSearch)
    const query=publicLabel(topic.query)??topic.matches.map(item=>item.name).join('、')
    const page=await this.#local(includeRegistry?'查找本机和在线工具':'查找本机工具',
      query?'查找可用于「'+query+'」的工具。':'查找工具（检索词已省略）。',()=>searchOffers(topic,{
      online:this.#prefs.onlineSearch, signal, fetch:this.#options.fetch,
      installed:actorId?this.#installed.list().filter(item=>item.actorId===actorId):[],
    }),searchResult,signal)
    if (!valid()) throw new UserError('搜索权限已变化，请重试。')
    return compareOffers(page,{store:this.#store,settings:this.#options.settings,port:this.#options.modelPort,
      systemRoles:this.#options.systemRoles,signal,authorize:valid,need})
  }

  #install(name:string,actorId:string,can:()=>boolean,signal:AbortSignal) {
    const offer=catalog.find(item=>item.id===name)
    if(!offer?.installable||!can())throw new UserError('只能安装本人智能体获准使用的精选服务。')
    return this.#local('安装并验证 '+offer.name,'为'+this.#recipient(actorId)+'安装并验证「'+offer.name+'」。',
      ()=>this.#installed.install(name,actorId,can,signal),
      result=>'「'+result.offer.name+'」已验证，'+(result.enabled?'已启用':'未启用')+'。提供 '+result.offer.tools.join('、')+'。',signal)
  }

  async command(action:string,input:Input){
    if(this.#stop.signal.aborted)throw new UserError('会话已结束')
    if(action==='mcp.market.list'){
      return {available:structuredClone(catalog),installed:this.#installed.list(),
        requests:this.list(),...this.#prefs} satisfies McpMarketView
    }
    if(action==='mcp.market.settings'){
      this.#set({automatic:bool(input.automatic),onlineSearch:bool(input.onlineSearch),weatherAccess:bool(input.weatherAccess)})
      return
    }
    if(action==='mcp.market.scope'){
      const key=this.#grantKey(id(input.conversationId))
      if(!key||!this.#live())throw new UserError('当前会话不能修改安装授权，请核对项目状态和身份。')
      this.#grant(key,bool(input.allow))
      return
    }
    if(action==='mcp.market.respond'){
      const key=id(input.id), accept=bool(input.accept)
      const selected=input.offerId===undefined?undefined:id(input.offerId)
      const pending=this.list().find(item=>item.id===key&&item.status==='pending')
      if(!pending||!this.#live(pending.actorId))throw new UserError('该申请已结束或不再有效，请刷新查看。')
      const choice=selected??pending.recommended
      const grant=input.always===true?this.#grantKey(pending.conversationId):undefined
      if(input.always!==undefined&&(!accept||input.always!==true||!grant))throw new UserError('当前会话不能修改安装授权。')
      if(input.weatherAccess!==undefined){
        if(!accept||input.weatherAccess!==true||!choice||!weather(choice)||
           !pending.offers.some(item=>item.id===choice&&item.installable))throw new UserError('请核对所选服务的权限。')
        this.#set({...this.#prefs,weatherAccess:true})
      }
      const result=this.#requests.respond(key,accept,selected)
      // A skill trial can make two model calls. Never hold the window's
      // command queue while the trial is running. Its card stays live.
      if(accept&&choice?.startsWith('skill-')){
        const current=this.list().find(item=>item.id===key)
        if(current?.status==='installing'&&current.decision==='manual'){
          if(grant)this.#grant(grant,true)
          void result.catch(()=>{})
          return current
        }
      }
      const response=await result
      if(grant&&response.status==='installed'&&response.decision==='manual'&&this.#live(pending.actorId)&&
         this.#grantKey(pending.conversationId)===grant)this.#grant(grant,true)
      return response
    }
    const actorId=input.actorId===undefined?undefined:id(input.actorId)
    const can=()=>this.#live(actorId)
    if(!can())throw new UserError('请连接协作服务并选择本人智能体。')
    const signal=this.#stop.signal
    if(action==='mcp.market.search'){
      return this.#search(topicFor(string(input.query,80),catalog,true),actorId,can,signal)
    }
    if(!actorId)throw new UserError('请指定使用此工具的本人智能体。')
    const name=id(input.id)
    if(action==='mcp.market.install')return this.#install(name,actorId,can,signal)
    if(action==='mcp.market.change'){
      const change=choice(input.action,['enable','disable','remove','refresh'] as const)
      const label={enable:'启用',disable:'停用',remove:'移除',refresh:'验证'}[change]
      const service=catalog.find(item=>item.id===name)?.name??'所选服务'
      return this.#local(label+' MCP 服务','为'+this.#recipient(actorId)+label+'「'+service+'」。',async()=>{
        if(change==='refresh')await this.#installed.refresh(name,actorId,can,signal)
        else await this.#installed.change(name,actorId,change,can)
      },()=>'已'+label+'「'+service+'」。',signal)
    }
    throw new UserError('未识别的 MCP 操作。')
  }

  bind(manager:ToolManager,ctx:ToolContext,can:()=>boolean){
    return this.#installed.bind(manager,ctx,()=>this.#live(ctx.actorId)&&can(),()=>this.#prefs.weatherAccess)
  }

  async #skill(context:ToolRequestContext,term:string,actorName:string,can:()=>boolean,signal:AbortSignal){
    const learning=this.#options.learning
    const {actorId,taskId,conversationId,requestId}=context
    const scope=taskId?conversationId:this.#options.accountId
    const q=term.toLowerCase()
    const matches=skillOffers.filter(offer=>[offer.name,...offer.keywords].some(k=>
      k.toLowerCase()===q||q.length>=2&&(k.toLowerCase().includes(q)||q.includes(k.toLowerCase()))))
    if(!learning||!matches.length)return {notice:'没有匹配的精选技能。可查找 find_skill 查看公开目录，在技能库中核对来源并试跑。'}
    const ready=(name:string)=>can()&&readySkill(learning,name,actorId,scope)
    let chosen=matches.find(o=>ready(o.id))?.id
    if(!chosen){
      const query='技能 '+matches[0].name
      const row=await this.#requests.request({runId:requestId,actorId,actorName,conversationId,
        ...(taskId&&{taskId}),query},s=>compareOffers({query,offers:matches,reason:'仅安装精选文本步骤，启用前会试跑。'},
        {store:this.#store,settings:this.#options.settings,port:this.#options.modelPort,
          systemRoles:this.#options.systemRoles,signal:s,authorize:can}),can,signal)
      if(row.status!=='installed'||!row.selected)return {notice:row.message??'技能没有启用。'}
      chosen=row.selected
    }
    const template=featuredSkills.find(item=>'skill-'+item.id===chosen)
    if(!template||!ready(chosen))return {notice:'未找到通过试跑的有效技能。'}
    return {notice:'已核对并加载文本技能《'+template.name+'》。仅作步骤参考，不更改任务要求和权限。\n'+template.instructions}
  }

  async missing(context:ToolRequestContext,query:string,current:()=>boolean,signal:AbortSignal,need?:string,skipInstalled=false) {
    const {actorId,conversationId,taskId,requestId}=context
    const actor=this.#agent(actorId)
    const can=()=>!signal.aborted&&this.#live(actorId)&&current()
    if(!actor||!can())return {notice:'当前没有使用工具管理员的权限。'}
    const term=skillTerm(query)
    if(term)return this.#skill(context,term,actor.name,can,signal)
    const topic=topicFor(query,catalog)
    if(!topic.keyword&&!topic.matches.length){
      return {notice:'未识别具体能力。请用通用工具名称重新查询，或在设置的工具目录中手动检索。'}
    }
    const installed=this.#installed.list().filter(item=>item.actorId===actorId)
    const previous=installed.find(item=>item.enabled&&topic.matches.some(offer=>offer.id===item.offer.id))
    if(previous&&!skipInstalled)return {service:'maxfo-addon-'+previous.offer.id,notice:'该工具已就绪。'}
    const row=await this.#requests.request({runId:requestId,actorId,actorName:actor.name,conversationId,
      ...(taskId&&{taskId}),query:topic.query},s=>this.#search(topic,actorId,can,s,need),can,signal)
    if(row.status==='installed'&&row.selected&&can()){
      if(weather(row.selected)&&!this.weatherAccess)return {notice:'工具已安装，天气数据访问尚未获准。请在设置的 MCP 管理中开启天气数据授权。'}
      return {service:'maxfo-addon-'+row.selected,notice:'已安装并验证。请按引用加载工具。'}
    }
    return {notice:row.message??'工具未安装，请查看申请记录。'}
  }

  close(){
    if(this.#stop.signal.aborted)return
    this.#stop.abort()
    this.#requests.close()
    this.#installed.close()
  }
}
