import { sanitizeText } from '../../harness/copies/index.ts'
import { rankTools } from '../../harness/tools/retrieval.ts'
import type { ToolSummary } from '../../harness/tools/index.ts'
import { embed } from '../embeddings.ts'
import type { McpInstalled, McpOffer, McpSearch } from '../../shared/mcp-market.ts'
import { digest, string } from '../config.ts'
import { searchMcp } from '../featured/public-mcp.ts'
import { UserError } from '../http.ts'

// Never use the actual chat message, model arguments or a file name as a Registry URL.
// Even a query containing a location, personal name or invoice number maps to a public topic.
const explicitExa=/\bexa\b|web[ _-]?search[ _-]?exa/iu
const nativeWeb=/^web_search$/iu
const exaTopic: [string, string, RegExp] = ['exa', '公开网页检索',
  /公开网页|(?:网页|网络|联网|上网)(?:检索|搜索|查)|(?:检索|搜(?:索)?)(?:网页|互联网)|搜索引擎|\b(?:web|online|internet)[ -]+search\b|\bsearch (?:(?:the )?(?:web|internet)|online|engine)\b/iu]

// The local date difference calculator takes two dates. Offsets and facts
// about a single day need different tools even though all mention dates.
function calendarTool(term:string) {
  if (/日期(?:之间的?|的)?(?:相?差|间隔)|(?:相差|相隔|间隔)(?:多少|几)?(?:自然|工作)?天|工作日(?:数|天数)|\bdate[ _-]?diff(?:erence)?\b|\bdays? between\b|\bdifference between (?:two )?dates?\b/iu.test(term)) return 'date_difference'
  if (/日期\s*(?:加|减|推算|偏移|[+-])|推算日期|到货日|(?:天|自然日)(?:之|以)?[前后]|\bdate[ _-]?(?:add|offset|plus|minus)\b|\b(?:add|subtract)\s+(?:\d+\s+)?days?\b|\bdays? (?:before|after|later|ago|from)\b/iu.test(term)) return 'date_add'
  if (/星期|周几|闰年|年内天数|calendar[ _-]?info|day[ _-]?of[ _-]?week/iu.test(term)) return 'calendar_info'
}

const topics: [string, string, RegExp][] = [
  ['stock', '股票行情', /股市|股票|股价|行情|指数走势|沪深|上证|股指|涨跌幅|A股|大盘|\bstocks?\b|index[ _-]?week|market[ _-]?index|\bSSE (?:Composite )?Index\b/iu],
  ['github', '开源项目调研', /github|readme|开源项目|开源产品|开源软件|代码仓库|开源竞品|search[ _-]?projects|open[ -]source (?:projects?|software|repos?|repositor(?:ies|y))\b/iu],
  ['weather', '天气预报', /气象|天气|降水|降雨|气温|刮风|下雨|台风|气候|雨量|气压|风速|预报|weather|forecast|rainfall|open[- ]?meteo|气象站/iu],
  ['timezone', '时区时间', /时区|世界时间|当地时间|本地时间|现在几点|时间换算|当前时间|现在时间|世界时钟|时间差|time.?zone|world.?time|clock|current.?time|^time$/iu],
  ['unit', '单位换算', /单位|度量衡|公英制|英里|海里|华氏|摄氏|磅转|千克转|公里转|英寸|盎司|unit.?conver|convert.?unit|fahrenheit|celsius|nautical miles?|^unit$/iu],
  ['calendar', '日期计算', /日期|日历|星期|周几|几号|天后|天前|date.?add|date.?utils|calendar|day.?of.?week/iu],
  ['microsoft-learn', '微软技术文档', /微软|microsoft|azure|powershell|\.net\b/iu],
  ['context7', '软件开发库文档', /context\s?7|开发库文档|软件库文档|框架文档|库文档|编程文档|技术文档|api\s?文档|library.?docs|package.?documentation/iu],
  exaTopic,
  ['search', '网页搜索', /联网|网页搜索|网络搜索|网络检索|互联网|搜索引擎|上网查|竞品|产品调研|同类产品|市场调研|公开资料|web.?search|google|bing|^search$/iu],
  ['ocr', '文字识别', /文字识别|扫描件识别|识别图片|图文识别|ocr/iu],
  ['pdf', 'PDF 文档', /pdf/iu], ['excel', '电子表格', /excel|xlsx|电子表格|spreadsheet/iu],
  ['slides', '幻灯片', /ppt|简报|幻灯片|slides|powerpoint/iu],
  ['word', 'Word 文档', /docx|word/iu], ['translation', '语言翻译', /翻译|translat/iu],
  ['image', '图片处理', /图片|图像|绘图|画图|生图|image/iu],
  ['map', '地图路线', /地图|路线|导航|经纬度|位置查询|geocod|maps?\b/iu],
  ['currency', '汇率换算', /汇率|外币|货币换算|currency|exchange.?rate/iu],
  ['news', '新闻资讯', /新闻|资讯|news/iu], ['flight', '航班查询', /航班|机票|flight/iu],
  ['email', '电子邮件', /邮件|邮箱|email|smtp/iu], ['browser', '浏览器', /浏览器|browser|playwright/iu],
  ['filesystem', '文件系统', /文件系统|文件管理|filesystem/iu],
  ['gitlab', 'GitLab', /gitlab/iu],
  ['notion', 'Notion', /notion/iu], ['figma', 'Figma', /figma/iu],
  ['sqlite', 'SQLite', /sqlite/iu], ['postgres', 'PostgreSQL', /postgres/iu],
  ['mysql', 'MySQL', /mysql/iu], ['database', '数据库', /数据库|database|sql\b/iu],
  ['slack', 'Slack', /slack/iu], ['jira', 'Jira', /jira/iu], ['feishu', '飞书', /飞书|feishu/iu],
  ['arxiv', '论文检索', /论文|学术文献|arxiv/iu], ['wikipedia', '维基百科', /百科|维基|wikipedia/iu],
  ['video', '视频处理', /视频|video/iu], ['audio', '音频处理', /音频|语音|audio/iu],
  ['charts', '数据可视化', /图表|可视化|chart/iu],
]

function topicOf(term:string) {
  if(explicitExa.test(term))return exaTopic
  return topics.find(([key,,match])=>match.test(term)||key==='calendar'&&calendarTool(term))
}

const byTopic: Record<string, string[]> = {
  weather: ['open-meteo','open-meteo-gfs'], timezone: ['world-clock'], unit: ['unit-converter'], calendar: ['date-utils'],
  stock:['market-index'], github:['github-projects'], exa:['exa-web'],
  context7: ['context7'], 'microsoft-learn':['microsoft-learn'],
}
const fold = (s:string) => s.normalize('NFKC').toLowerCase().replace(/[\s_.-]+/gu,'')
function matches(query:string, row:McpOffer) {
  const q=fold(query)
  return !!q && [row.id,row.name, ...row.tools,...row.keywords].some(item=>{
    const term=fold(item)
    return term && (term===q || (term.length>=2 && q.includes(term)) || (q.length>=3 && term.includes(q)))
  })
}

export function manualQuery(input:unknown) {
  const query=string(input,80).trim()
  if (/[\p{Cc}\p{Cf}@\\]|:\/\/|[A-Za-z0-9_-]{40,}/u.test(query) || sanitizeText(query).status!=='complete') {
    throw new UserError('请简述需要的能力，不要填写网址、账号、凭据或文件路径。')
  }
  return query
}

// Preserve what the tool must be able to do, without copying the task, a
// selected file, real coordinates or a whole conversation into another role.
// The executing agent supplies an abstract, per-step query in find_tool.
export function capabilityNeed(term:string,task:string) {
  const brief=term.normalize('NFKC').trim()
  const plain=/^[\p{L}\p{M}\p{N} _+.-]{1,100}$/u.test(brief)&&!/\d{4}|[a-f0-9]{24}/iu.test(brief)&&
    !/\b\w+\.(?:txt|csv|md|pdf|json|docx?|xlsx?)\b/iu.test(brief)&&sanitizeText(brief).status==='complete'
  const topic=topicOf(brief)
  const label=plain&&brief!==task?brief:topic?.[1]??'核对请求所需的工具能力'
  const words=(task.slice(0,1000)+' '+brief).match(
    /当前|实时|现在|历史|变更|明日|明天|今日|今天|昨天|昨日|后天|一周|未来|预报|逐小时|逐日|降水|降雨|气温|风速|经纬度|城市|时区|夏令时|冬令时|转换|换算|长度|温度|质量|重量|体积|速度|面积|单位|英里|公里|千米|厘米|英寸|华氏|摄氏|日期|星期|周几|自然日|天后|天前|到货日|推算|相差|日历|闰年|会议纪要|工作总结|周报|技能|筛选|合计|求和|平均值|总额|金额|统计|查找|检索|代码示例|版本|文档|翻译|表格|文本|读取|只读|本地文件|附件|字数|字符|行数|计算|不联网|离线|不可写|写入|保存|发送|CSV|TSV|JSON|Markdown|UTC|tomorrow|today|historical|current|weather|time.?zone|temperature|forecast|calculate|convert|history|version|read.only|filter|summary/giu)??[]
  // A broad query like "单位换算" must retain the requested units. Otherwise
  // the model cannot distinguish a supported mile from a nautical mile.
  const units=topic?.[0]==='unit'?(brief+' '+task.slice(0,1000)).match(
    /海里|英里|公里每小时|公里|千米|分米|厘米|毫米|微米|纳米|英寸|英尺|英码|米|千克|公斤|毫克|盎司|磅|吨|毫升|公升|加仑|华氏|摄氏|开尔文|\b(?:nautical miles?|miles?|yards?|inches|feet|kilometers?|meters?|nmi|mi|km|cm|mm|kg|lb|oz|mph|KiB|MiB|GiB)\b/giu):null
  // Separate a step's constraints from the other work in a composite task.
  // "按日期和公斤核算交货" must never require date_add to convert pounds.
  const qualifiers:Record<string,RegExp>={
    unit:/换算|单位|长度|质量|重量|体积|速度|面积|温度|英里|公里|千米|厘米|英寸|华氏|摄氏|convert|temperature/iu,
    calendar:/明天|明日|今天|今日|昨天|昨日|后天|日期|星期|周几|自然日|天后|天前|到货日|推算|相差|日历|闰年|tomorrow|today/iu,
    timezone:/时区|夏令时|冬令时|当前|现在|日期|相差|UTC|today|time.?zone/iu,
    weather:/实时|历史|预报|逐小时|逐日|降水|降雨|气温|风速|经纬度|城市|温度|华氏|摄氏|当前|明天|明日|今天|今日|昨天|昨日|后天|未来|一周|tomorrow|today|historical|current|weather|temperature|forecast/iu,
    stock:/实时|历史|当前|一周|逐日|今天|今日|日期|周报|未来|预报|historical|history|current|forecast/iu,
    github:/检索|查找|读取|筛选|文档|版本|历史|current|history|version/iu,
  }
  const selected=topic&&qualifiers[topic[0]]
  const relevant=selected?words.filter(word=>selected.test(word)||/不联网|离线|只读|不可写|read.only/iu.test(word)):words
  const context=[...new Set([...(units??[]),...relevant])].slice(0,18)
  return label+(context.length?'。本步相关要求包括'+context.join('、'):'')
}

export interface ToolTopic {query:string, keyword?:string, matches:McpOffer[]}

/** Keep the service manifest intact. Only the names available to this actor
 * enter comparison and approval. An exact disabled tool cannot become an
 * automatic request for a sibling through a shared topic such as calendar. */
export function restrictTopic(input:string,topic:ToolTopic,allowed:(id:string,name:string)=>boolean):ToolTopic|undefined {
  const raw=fold(input)
  const required=topic.keyword==='calendar'?calendarTool(input.normalize('NFKC')):undefined
  const exact=(offer:McpOffer,names:string[])=>[offer.id,offer.name,...names].some(name=>fold(name)===raw)
  const specified=topic.matches.some(offer=>exact(offer,offer.tools))
  const matches=topic.matches.flatMap(offer=>{
    const tools=offer.tools.filter(name=>allowed(offer.id,name))
    if(!tools.length||specified&&!exact(offer,tools)||required&&!tools.includes(required))return []
    if(tools.length===offer.tools.length)return [offer]
    const note=[offer.note,'当前智能体仅可使用 '+tools.join('、')+'。'].filter(Boolean).join(' ')
    return [{...offer,tools,note}]
  })
  if(topic.matches.length&&!matches.length)return
  return {...topic,matches}
}

/** A single shared Han character in a description does not mean that a
 * calculator can convert units or that a text search can forecast weather. */
export function rankCapabilities(query:string,entries:readonly ToolSummary[],catalog:readonly McpOffer[]){
  const raw=query.normalize('NFKC').trim()
  const exact=entries.filter(e=>e.name.toLowerCase()===raw.toLowerCase())
  if(exact.length||nativeWeb.test(raw))return exact.map(e=>e.ref)
  const topic=topicFor(query,catalog)
  const required=topic.keyword==='calendar'?calendarTool(raw):undefined
  const named=topic.matches.filter(offer=>[offer.id,offer.name,...offer.tools].some(alias=>fold(alias)===fold(raw)))
  if(named.length)return entries.filter(e=>named.some(o=>e.service==='maxfo-addon-'+o.id)&&
    (!required||e.name===required)).map(e=>e.ref)
  if(!topic.keyword||!topic.matches.length&&!byTopic[topic.keyword])return rankTools(entries,query,embed,e=>e.ref)
  const match=topics.find(([key])=>key===topic.keyword)![2]
  // A catalog tool's description can mention dates, products or web pages
  // without providing that capability. Only search free text for other services.
  const installed=entries.filter(e=>(!required||e.name===required)&&topic.matches.some(offer=>
    e.service==='maxfo-addon-'+offer.id&&offer.tools.includes(e.name)))
  if(explicitExa.test(raw))return installed.map(e=>e.ref)
  const others=entries.filter(entry=>{
    if(entry.service==='maxfo.web'||catalog.some(o=>entry.service==='maxfo-addon-'+o.id))return false
    const name=entry.name.replace(/[_-]+/g,' ')
    if(required)return (calendarTool(name)??calendarTool(entry.description))===required
    return entry.name!=='date_difference'&&(match.test(name)||match.test(entry.description))
  })
  // Keep an installed Exa ahead of a generic web description. The separate
  // native web_search entry is opt-in by name and must not block acquisition.
  const preferred=topic.keyword==='exa'?installed.map(e=>e.ref):[]
  const relevant=preferred.length?others:[...installed,...others]
  if(!relevant.length)return preferred
  const ranked=rankTools(relevant,query,embed,e=>e.ref)
  return [...preferred,...(ranked.length?ranked:relevant.map(e=>e.ref))]
}
export function topicFor(input:string, catalog:readonly McpOffer[], manual=false):ToolTopic {
  const raw=input.slice(0,256).normalize('NFKC').trim()
  if(nativeWeb.test(raw))return {query:manual?manualQuery(input):'本机 Codex 网页搜索',matches:[]}
  const topic=topicOf(raw)
  if(topic?.[0]==='calendar'&&calendarTool(raw)==='date_difference')
    return {query:manual?manualQuery(input):'日期差',keyword:'calendar',matches:[]}
  const direct=catalog.filter(row=>matches(raw,row))
  const keyword=topic?.[0]
  const group=keyword ? byTopic[keyword] : undefined
  const offers=group ? catalog.filter(row=>group.includes(row.id)) : direct
  const specific=offers.find(row=>[row.id,row.name,...row.tools].some(alias=>fold(alias)===fold(raw)))
  // The caller's free-form text never goes into an agent's installation history.
  const query=manual?manualQuery(input):specific?.name ?? topic?.[1] ?? direct[0]?.name ?? '未识别的工具能力'
  return {query,keyword,matches:offers}
}

export async function searchOffers(topic:ToolTopic,options:{
  online:boolean, signal:AbortSignal, installed?:McpInstalled[], fetch?:typeof fetch
}):Promise<McpSearch> {
  const {query,keyword}=topic
  const {signal,installed=[]}=options
  signal.throwIfAborted()
  const offers:McpOffer[]=topic.matches.map(original=>{
    const item=structuredClone(original)
    const current=installed.find(row=>row.offer.id===item.id)
    if(current){
      item.automatic=false
      item.installable=false
      item.note=current.enabled?'该智能体已安装，可直接使用。':'该智能体已停用此服务，请在已安装列表中手动启用。'
    }
    return item
  })
  let notice:string|undefined
  if(!options.online) notice='本次仅查询本机目录。'
  else if(!keyword) notice='未识别出可公开检索的工具关键词。可到工具目录手动查询官方 MCP 目录。'
  else {
    try {
      const page=await searchMcp(keyword,signal,options.fetch)
      signal.throwIfAborted()
      for(const entry of page.items) {
        if (offers.some(row=>row.id===entry.name||row.name===entry.name||row.source===entry.name)) continue
        offers.push({
          id:'registry-'+digest(entry.name).slice(0,24),name:entry.name,version:entry.version,
          description:entry.description||'发布者未提供可显示的简介。',source:entry.source??'MCP 官方目录',
          tools:[],keywords:[],kind:'registry',automatic:false,installable:false,
          permission:'尚未验证工具、费用和数据权限。',note:entry.kind,
        })
        if (offers.length>=8) break
      }
    } catch {
      signal.throwIfAborted()
      notice='未能连接官方 MCP 目录，仍可使用本机候选。'
    }
  }
  return {query,offers,...(notice&&{notice}),...(keyword&&options.online&&{keyword}),
    reason:offers.length?'按所需能力筛选，安装前请核对服务来源和数据范围。':'未找到可用候选。请换一个工具关键词或手动接入服务。'}
}
