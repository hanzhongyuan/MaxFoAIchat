import type { Input, Settings } from '../../shared/api.ts'
import type { SystemRolePort } from '../../shared/system-roles.ts'
import { modelSelection } from '../../shared/model-catalog.ts'
import type { PublicSkillDetail, SkillOrigin } from '../../shared/featured.ts'
import { featuredSkills } from '../../shared/featured-skills.ts'
import { digest, id, record, string, type Installation } from '../config.ts'
import { UserError } from '../http.ts'
import { codexWebSearch } from '../local-codex.ts'
import { PublicSkills } from './public-skills.ts'
import { searchMcp } from './public-mcp.ts'
import { tryTool } from './tools.ts'
import { adaptSkill } from './adapt.ts'

type Receipt = {status:'running'} | {status:'failed', error:string} | {status:'done', value:unknown}
interface Job { controller:AbortController, hash:string, receipt:Receipt, expires:number, source?:AbortSignal }
interface Options {
  model: NonNullable<Installation['modelPort']>
  systemRoles?: SystemRolePort
  settings: () => Settings
  online: () => boolean
  fetch?: typeof fetch
  web?: typeof codexWebSearch
}

const readKey = (item:{id:string,version:string}) => item.id + '@' + item.version
const networkError = '未能核实本机 Codex 已完成联网搜索，请检查 Codex 版本、登录和网络后重试'
const webErrors = new Set([networkError,'未收到 Codex 实际联网搜索的记录，无法确认查询结果','Codex 未提供可核对的来源网址，请重新查询'])

/** An authenticated desktop session owns its directory cache, reviewed public
 * documents and short-lived operation receipts. None are shared with the cloud. */
export class Featured {
  readonly skills:PublicSkills
  readonly #options:Options
  readonly #stop=new AbortController()
  readonly #reviewed=new Map<string,{detail:PublicSkillDetail,source:AbortSignal}>()
  readonly #jobs=new Map<string,Job>()
  constructor(options:Options) {
    this.#options=options
    this.skills=new PublicSkills({fetch:options.fetch,settings:options.settings})
  }

  close() {
    this.#stop.abort()
    this.skills.close()
    this.#reviewed.clear()
    this.#jobs.clear()
  }

  origin(reference:string):SkillOrigin|undefined {
    const item=featuredSkills.find(s=>'featured/'+s.id===reference)
    if (item) return {source:'MaxFoAIchat 精选',name:item.name,version:digest(JSON.stringify(item))}
    this.sourcesChanged()
    const detail=this.#reviewed.get(reference)?.detail
    if (!detail) return
    const {source,name,version,url,license}=detail
    return {source,name,version,url,...(license && {license:license.slice(0,200)})}
  }

  modelChanged() {
    for (const job of this.#jobs.values()) {
      if (job.receipt.status==='running') job.controller.abort()
    }
  }

  sourcesChanged() {
    this.skills.sourcesChanged()
    for (const [key,item] of this.#reviewed) if(item.source.aborted)this.#reviewed.delete(key)
    for (const job of this.#jobs.values()) {
      if (!job.source?.aborted) continue
      // Keep the request id reserved, but never replay a revoked draft.
      job.receipt={status:'failed',error:'该技能来源已停用，请重新选择'}
      delete job.source
    }
  }

  async run(action:string,input:Input):Promise<unknown> {
    const signal=this.#stop.signal
    if (signal.aborted) throw new UserError('会话已结束')
    if (action==='featured.try') return tryTool(id(input.name),record(input.args),signal)
    if (action==='featured.search') {
      return this.skills.search(string(input.query??'',256,true),input.refresh===true,signal)
    }
    if (action==='featured.mcp') return searchMcp(string(input.query,80).trim(),signal,this.#options.fetch)
    if (action==='featured.read') {
      const skill=id(input.id),source=this.skills.permit(skill)
      const detail=await this.skills.read(skill,id(input.version),signal)
      signal.throwIfAborted()
      if (!source || source.aborted) throw new UserError('技能来源已变化，请重新查询')
      const key=readKey(detail)
      this.#reviewed.delete(key)
      this.#reviewed.set(key,{detail,source})
      while (this.#reviewed.size>6) this.#reviewed.delete(this.#reviewed.keys().next().value!)
      return {...structuredClone(detail),reference:key}
    }
    this.sourcesChanged()
    for (const [key,job] of this.#jobs) {
      if (job.expires<=Date.now()) { job.controller.abort(); this.#jobs.delete(key) }
    }
    const requestId=id(input.requestId)
    const prior=this.#jobs.get(requestId)
    if (action==='featured.status'||action==='featured.cancel') {
      if (!prior) throw new UserError('未找到该操作记录，请核对处理结果后再试')
      if (action==='featured.cancel' && prior.receipt.status==='running') prior.controller.abort()
      return prior.receipt
    }
    if (!['featured.web','featured.adapt'].includes(action)||input.confirmed!==true) {
      throw new UserError('请先确认本次使用模型处理的内容')
    }
    const web=action==='featured.web'
    const query=web?string(input.query,1000).trim():''
    const key=web?'':readKey({id:id(input.id),version:id(input.version)})
    const hash=digest(JSON.stringify([action,query,key]))
    if (prior) {
      if (prior.hash!==hash) throw new UserError('请求编号已经用于其他操作')
      return prior.receipt
    }
    if (!this.#options.online()) throw new UserError('请先恢复账号连接再使用模型')
    if ([...this.#jobs.values()].some(job=>job.receipt.status==='running')) throw new UserError('已有查询或技能整理正在进行')
    const settings=this.#options.settings()
    const profile=settings.model
    const role=web?'chat':'planning'
    const selected=modelSelection(profile,role)
    if (web && selected.provider!=='codex') throw new UserError('当前未选择本机 Codex')
    if (selected.provider==='demo'||!profile.roles.includes(role)) throw new UserError('请在「设置 → 岗位」中启用对应岗位')
    const reviewed=this.#reviewed.get(key)
    if (!web&&!reviewed) throw new UserError('请先重新查看这份公开技能说明')
    const revision=JSON.stringify(profile)
    const controller=new AbortController()
    const stop=AbortSignal.any([controller.signal,signal,AbortSignal.timeout(200_000),...(reviewed?[reviewed.source]:[])])
    const job:Job={hash,controller,receipt:{status:'running'},expires:Date.now()+600_000,source:reviewed?.source}
    this.#jobs.set(requestId,job)
    while (this.#jobs.size>12) this.#jobs.delete(this.#jobs.keys().next().value!)
    const work=web?(this.#options.web??codexWebSearch)({query,model:selected.model,effort:selected.effort,signal:stop})
      :adaptSkill(reviewed!.detail,settings,this.#options.model,stop,this.#options.systemRoles,this.#options.settings)
    void work.then(value=>{
      if (stop.aborted||revision!==JSON.stringify(this.#options.settings().model)) throw new UserError('任务已停止或模型配置已变更')
      job.receipt={status:'done',value}
    }).catch(error=>{
      if(job.receipt.status!=='running')return
      const message=stop.aborted?'操作已停止，已提交的请求仍可能产生用量'
        :error instanceof UserError?error.message
        :web?(error instanceof Error&&webErrors.has(error.message)?error.message:networkError)
        :'未能整理为草稿，请先手动编辑'
      job.receipt={status:'failed',error:message}
    })
    return job.receipt
  }
}
