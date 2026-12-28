import { capabilityDefault, requiredCapability, type CapabilityGroup, type CapabilityItem } from '../shared/agent-capabilities.ts'
import { featuredSkills } from '../shared/featured-skills.ts'
import { featuredTools } from '../shared/featured-tools.ts'
import type { Agent, SkillView } from '../shared/api.ts'
import type { McpInstalled, McpOffer } from '../shared/mcp-market.ts'
import type { LocalConnector } from './connectors.ts'
import { toolName } from './role-detail.ts'
import { topicFor } from './mcp-market/search.ts'
import { bool, record } from './config.ts'
import { UserError } from './http.ts'

interface Inventory {
  offers: readonly McpOffer[]
  installed: McpInstalled[]
  local: LocalConnector[]
  skills: SkillView[]
  scopeName: (id:string) => string
}

/** Only advertised group capabilities go to the manager. Private connectors,
 * private instructions and skill names are not a group directory. A service
 * that can only be requested is never described as ready or authorized. */
export function workerAbilities(text:string, offers:readonly McpOffer[], installed:McpInstalled[],
  allowed:(key:string)=>boolean):string[]|undefined {
  const abilities:string[]=[]
  const possible=new Set<string>()
  if (allowed('useTools')) {
    abilities.push(...featuredTools.filter(t=>allowed('tool:'+t.id)).map(t=>t.name))
    for (const offer of offers) {
      const enabled=installed.find(i=>i.offer.id===offer.id)?.enabled
      if (!(enabled??allowed('acquire'))) continue
      const names=offer.tools.filter(t=>allowed('mcp:'+offer.id+':'+t))
      if (!names.length) continue
      for(const name of names)possible.add(name)
      abilities.push(offer.name+'（'+names.map(toolName).join('、')+(enabled?'，已安装':'，可申请')+'）')
    }
    if(allowed('acquire'))abilities.push('可向工具管理员申请新工具，取数另需授权')
  }
  if(allowed('skills'))abilities.push('使用已获准技能')
  // A disabled forecast tool cannot be replaced by a city lookup. Only
  // constrain concrete live lookups, not e.g. writing a story about weather.
  const topic=topicFor(text,offers)
  if (topic.keyword==='weather' && /查|预报|实时|(?:今天|明天|后天|当前|今日|明日|现在).{0,8}(?:天气|气温|下雨|降水)|weather forecast/iu.test(text) &&
    !/(?:写|制作|起草|翻译|解释|介绍|讨论|分析|教程|示例|样例|文案|计划|通知|模板)/u.test(text) &&
    !possible.has('weather_forecast')&&!possible.has('gfs_forecast'))return
  if (topic.keyword==='timezone' && /现在几点|查.{0,8}(?:当地时间|时区)|当前.{0,8}时间/u.test(text) &&
    !possible.has('world_time'))return
  return abilities
}

/** Summaries only. Reading or editing these flags never installs, loads or
 * activates a skill and never grants file access or permission to go online. */
export function capabilityGroups(actor: Agent | undefined, inventory: Inventory): CapabilityGroup[] {
  const manager = !!actor?.manager
  const item = (id:string, name:string, description:string): CapabilityItem => {
    const requires = requiredCapability(id)
    return {id, name, description, defaultOn:capabilityDefault(id,manager), ...(requires && {requires})}
  }
  const basic = manager
    ? [item('delegate','安排群内工作','从本群已有的执行者中选择人选，分派明确的查询或制作任务。')]
    : [
      item('acceptDelegation','接受管理员派工','允许群管理员选择我执行任务。关闭后，群主仍能直接点名。'),
      item('memory','使用记忆','回答时检索当前个人或项目范围内已确认的记忆。'),
      item('knowledge','检索知识库','在本人的私聊中引用有权查看的知识和出处。'),
      item('experience','参考经验','复用当前范围内与任务相关的成功和失败经验。'),
      item('materials','读取附件与任务材料','读取本轮明确提供的文本材料，沿用原有的文件和范围限制。'),
      item('skills','使用技能','按需参考获准的精选技能和已启用的个人、项目技能。'),
      item('learn','自动提炼技能','从多次成功经验起草技能并试跑。关闭后保留已有记录。'),
    ]
  basic.push(
    item('useTools',manager?'亲自使用只读工具':'使用工具',manager
      ? '默认把执行工作交给群成员。开启后可在本群亲自查找和使用获准的只读工具。'
      : '通过工具管理员查找并调用下方勾选的工具。关闭后仍可对话。'),
    item('acquire','缺工具时申请安装','允许工具管理员查找新服务并按原规则申请安装。不会自动授予数据访问权限。'),
  )
  const tools = featuredTools.map(t => item('tool:'+t.id,t.name,t.description))
  if (!manager) tools.push(
    item('tool:web_search','公开网页调研','可在授权范围内使用 Exa 或本机 Codex 检索去敏后的公开关键词。'),
    item('tool:read_selected_file','读取指定本地文件','仅本人私聊明确选定的单个文本文件。不能遍历工作区。'),
    item('tool:material_read','按行读取材料','摘取本轮已获准材料的指定行。'),
    item('tool:material_find','在材料中查找','查找已提供材料中的关键字与上下文。'),
    item('tool:material_table','分析材料表格','在本机处理材料中的 CSV 或 TSV 表格。'),
    item('tool:find_skill','查找技能','在本人私聊中查找已勾选的精选技能。'),
    item('onlineSkills','联网查找技能','仅查阅公开目录的摘要，仍需原有联网授权。'),
  )
  const mcp: CapabilityItem[] = []
  for (const offer of inventory.offers) {
    if (manager && offer.id==='exa-web') continue
    const installed = inventory.installed.find(i=>i.actorId===actor?.id && i.offer.id===offer.id)
    const status = installed ? installed.enabled ? '已安装' : '已停用' : '未安装'
    for (const name of offer.tools) {
      const title = offer.tools.length>1 ? offer.name+' · '+toolName(name) : offer.name
      mcp.push(item('mcp:'+offer.id+':'+name,title,status+'。'+offer.description+' '+offer.permission))
    }
  }
  if (actor && !manager) {
    for (const service of inventory.local.filter(s=>s.actors.includes(actor.id))) {
      for (const name of service.tools) {
        mcp.push(item('local:'+service.id+':'+name, service.serverName+' · '+name,
          '手动接入的本机只读服务。仅在原服务授权范围内使用。'))
      }
    }
  }
  const groups:CapabilityGroup[] = [
    {id:'core',name:'基础能力',items:basic},
    {id:'tools',name:'内置工具',items:tools},
    {id:'mcp',name:'MCP 服务',items:mcp},
  ]
  if (!manager) {
    groups.push({id:'featured',name:'精选技能',items:featuredSkills.map(s=>item('featured:'+s.id,s.name,s.description))})
    const skills=inventory.skills.filter(s=>s.agentId===actor?.id&&!s.archived)
    if (skills.length) groups.push({id:'skills',name:'我的技能',items:skills.map(s=>item('skill:'+s.id,s.name,
      inventory.scopeName(s.scopeId)+' · '+(s.activeRevision ? '使用第 '+s.activeRevision+' 版' : '待试跑通过')+'。'+s.description))})
  }
  return groups
}

export function parseCapabilities(value: unknown, groups: CapabilityGroup[], prior?: Record<string,boolean>) {
  const options = new Map(groups.flatMap(group=>group.items).map(entry=>[entry.id,entry]))
  const next:Record<string,boolean> = {}
  for (const [key,valueAtKey] of Object.entries(record(value))) {
    const option = options.get(key)
    const enabled = bool(valueAtKey)
    // A disconnected service can return later. Keep a previous restriction
    // while editing another switch but don't accept new arbitrary keys.
    if (!option && !(prior && Object.hasOwn(prior,key) && prior[key]===enabled)) {
      throw new UserError('可选能力已变化，请重新打开智能体设置')
    }
    if (option?.defaultOn!==enabled) next[key]=enabled
  }
  return next
}
