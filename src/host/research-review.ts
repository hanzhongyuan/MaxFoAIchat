import { receiptFacts } from './review-evidence.ts'

// Dates, time stamps, security codes and links are useful context, not observations.
// Preserve a date marker so that a pasted two-column price history still works.
function observations(request: string) {
  return request.normalize('NFKC')
    .replace(/(?:https?:\/\/|www\.)[^\s,;。、<>]+/giu, ' ')
    .replace(/\b\d{4} *[-/.年] *\d{1,2} *[-/.月] *\d{1,2}日?|\b\d{1,2}月\d{1,2}[日号]|\b(?:19|20)\d{6}\b/gu, '§')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?|\b\d{6,}\b/gu, '#')
    .replace(/["'“”]/gu, '')
}

function columns(row: string) {
  return row.trim().replace(/^\||\|$/gu, '').split(/[,|\t]/u).map(value => value.trim())
}

function hasPrices(request: string) {
  const series = /走势|区间|趋势|交易日|前后|比较|对比|一周|周报|trend|week/iu.test(request)
  let measured = 0
  let priceColumn = -1
  let datedPrices = false
  for (const row of observations(request).split(/[;。\n]/u)) {
    // A labelled, numeric-only vector is also a valid brief. No arbitrary numbers from a sentence.
    if (/(?:^|[:\s]|以下|给定|提供的)(?:数据|价格|行情)(?:如下|为)?\s*:\s*\[?\s*(?:\d{3,5}|\d+\.\d+)(?:[\s,、]+\d{1,5}(?:\.\d+)?)+\s*\]?\s*$/u.test(row)) return true
    const cells = columns(row)
    if (/^(?:日期|交易日|date)$/iu.test(cells[0])) {
      priceColumn = cells.findIndex(cell => /^(?:收盘价?|开盘价?|股价|点位|涨跌幅|close|price)$/iu.test(cell))
      datedPrices = false
      continue
    }
    if (priceColumn > 0 && cells[0] === '§' && /^[+-]?\d+(?:\.\d+)?(?:元|点|%)?$/u.test(cells[priceColumn])) {
      if (++measured >= (series ? 2 : 1)) return true
      continue
    }
    if (/(?:收盘(?:价|数据)?|点位|股价|行情数据|以下数据|原始数据)(?:如下|为)?\s*:/u.test(row)) datedPrices = true
    let last = 0
    let sequence = false
    for (const match of row.matchAll(/[+-]?\d+(?:\.\d+)?/gu)) {
      const n = match[0]
      const before = row.slice(last, match.index)
      last = match.index + n.length
      const after = row.slice(last, last + 12)
      const labelled = /(?:收盘(?:价|点位|指数)?|开盘价?|点位|股价|指数值|涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|行情数据|价格序列|close|price)(?:数据|序列|分别|依次|如下|为|是|在|报|收于|[ \t:=,|\[])*$/iu.test(before)
      const dated = datedPrices && /(?:^|[:,|\s])§[\s:,|]+$/u.test(before)
      const units = Number(n) >= 100 && /^\s*点/u.test(after) ||
        /(?:涨至|跌至|由|至|收于|前收|成交价|市价|回报率|收益率)\s*$/u.test(before) && /^\s*(?:元|美元|港元|%)/u.test(after)
      const next: boolean = sequence && /^(?:\s*(?:点|元|%|美元|港元))?[\s,、|至到→]+$/u.test(before)
      sequence = (labelled || units || dated || next) &&
        !/^\s*(?:年|月|日|号|篇|项|个|周|分钟|份|家|次|页|条|:|\/\d|-\d)/u.test(after) &&
        !/(?:代码|编号|序号|编号为|指标编号|ID)[:\s]*$/iu.test(before)
      if (sequence && ++measured >= (series ? 2 : 1)) return true
    }
  }
  return false
}

function hasProductData(request: string) {
  const rows = observations(request).split(/[;。\n]/u)
  const subjects = new Set<string>()
  const supplied = /给定|我提供|已有资料|以下(?:是|数据|资料|材料)|产品数据|竞品数据|资料如下/u.test(request)
  const fields = /^(?:功能|能力|定价|价格|费用|成本|月费|特点|部署|许可|优势|用户数|星标|评分|features?|price|stars?)$/iu
  let column = -1
  for (const row of rows) {
    const cells = columns(row)
    if (cells.length > 1 && /^(?:产品|名称|产品名|产品名称|应用|竞品|软件|项目|name|product)$/iu.test(cells[0])) {
      column = cells.findIndex(cell => fields.test(cell))
      continue
    }
    if (column > 0 && /[\p{L}]/u.test(cells[0]) && cells[column] && /[\p{L}\d]/u.test(cells[column]) &&
        !/^(?:未知|待查|是否|待核实|未提供|待补充|N\/A)/iu.test(cells[column])) subjects.add(cells[0])
    for (const value of cells) {
      const cell = value.replace(/^[^:]{0,12}(?:以下|已有|给定|补充|提供)[^:]{0,12}:/u, '')
      if (/是否|能否|哪些|多少|有无|待查|待核实|待确认|待补|未知|未提供|[?？]/u.test(cell)) continue
      const pair = /^([\p{L}\d _-]{1,24}):\s*([^:]{2,80})$/u.exec(cell)
      if (pair && (supplied || /^(?:产品|工具|竞品|软件|应用)\s*\S+$/u.test(pair[1])) && !fields.test(pair[1]) &&
          !/名单|编号|调研|比较|分析|对比|要求|栏目|请|链接|网址|指标|时间|期限|范围|来源|格式|目标|标题|预算|对象/u.test(pair[1]) &&
          !fields.test(pair[2]) && /\p{L}/u.test(pair[2]) && !/^(?:请|查|比较|核实|对比)/u.test(pair[2])) {
        subjects.add(pair[1].trim())
        continue
      }
      // Require a subject and a concrete attribute. A list of products or requested columns is not data.
      const fact = /(?:不?支持|具备|拥有|提供|主打|仅有|只能|采用|包含|可用|允许|面向|supports?)\s*\S+|(?:定价|月费|价格|费用|功能|特点|部署|用户数|星标|评分|price|features?)\s*(?:[:=为是]\s*\S+|\d+)|(?:免费|付费|开源|闭源)$|(?:[$¥]\s*\d+|\d+(?:\.\d+)?\s*(?:元|美元|星|分|人))/iu.exec(cell)
      if (!fact) continue
      const subject = cell.slice(0, fact.index).replace(/(?:[:\s]|每月|每年|每席|月付|价格|月费|定价)+$/u, '').split(':').at(-1)?.trim()
      if (!subject || subject.length > 48 || !/\p{L}/u.test(subject) ||
          /^(?:我们|我方|本项目|用户|现有产品|产品特点|竞品名称)|调研|比较|对比|分析|查询|核实|要求|例如|希望|需要|给我|请/u.test(subject) ||
          fields.test(subject)) continue
      subjects.add(subject)
    }
  }
  return subjects.size >= 2 || subjects.size === 1 &&
    /(?:这款|这一款|这家|单个|仅分析|只分析|仅根据|仅用|只用|所给资料|已提供的资料)/u.test(request)
}

// These booleans only describe host-verified receipts for this turn. Never scan report prose for them.
function requiredTools(request: string, receipts: string[], facts: ReturnType<typeof receiptFacts>) {
  const has = (prefix: string) => receipts.some(line => line.startsWith(prefix))
  const weather = has('Open-Meteo 天气预报')
  const gfs = has('Open-Meteo NOAA GFS')
  const tools: [RegExp, string, boolean][] = [
    [/\b(?:index_week|market-index)\b|(?:指数|股票|股市)?行情(?:查询)?工具/iu, '指数行情', facts.market],
    [/\b(?:search_projects|github-projects)\b|GitHub\s*(?:开源)?项目检索|(?:开源项目|GitHub)(?:搜索|检索|查询)?工具/iu, 'GitHub 项目检索', facts.projects],
    [/\bweb_search\b|Codex\s*(?:原生)?(?:联网|网页)(?:搜索|检索)/iu, '本机 Codex 联网搜索及来源引用', receiptFacts(receipts.filter(r=>r.startsWith('本机 Codex 于 '))).web],
    [/\bweb_search_exa\b|Exa\s*(?:公开)?(?:联网|网页)?(?:检索|搜索)/iu, 'Exa 网页检索及来源引用', receiptFacts(receipts.filter(r=>r.startsWith('Exa 于 '))).web],
    [/\bweather_forecast\b|Open-Meteo\s*天气预报/iu, '天气预报', weather],
    [/\bgfs_forecast\b|NOAA\s*GFS/iu, 'GFS 天气预报', gfs],
    [/\bconvert_unit\b|(?:换算|单位转换)工具/iu, '单位换算', has('本机单位换算，')],
    [/\bworld_time\b|世界时钟|(?:时间|时区)工具/iu, '世界时钟', has('世界时钟，')],
    [/\b(?:date_add|calendar_info)\b|(?:日期|日历|公历)(?:推算|计算|查询)?工具/iu, '公历日期', has('本机公历，')],
    [/\btext_stats\b|(?:文本统计|字数统计|字数|字符统计)工具/iu, '文本统计', has('本机文本统计，')],
  ]
  const distinct = tools.filter(([, , available]) => available).length
  // A general request for weather accepts either forecast, without counting one provider twice.
  tools.push([/(?:网页|联网|网络|公开网页)(?:检索|搜索)工具/u, '联网搜索及来源引用', facts.web])
  tools.push([/(?:天气|气象)(?:查询|预报)?工具/u, '天气查询', weather || gfs])
  const missing = new Set<string>()
  for (const sentence of request.split(/[;；。！？\n]/u)) {
    let active = false
    for (const clause of sentence.trim().split(/[,，]\s*(?!或)|(?:并且|但|然后|以及|并)(?=请|可|需|不|再|调用|使用|用)/u)) {
      const action = clause.search(/调用|使用|采用|借助|通过|运行|请用|先用|再用|分别用|改用|^用|必须|务必|要求|核实|核验|核对|实查|联网|交叉验证|回执|\b(?:call|use|run|must)\b/iu)
      const optional = clause.search(/不要|不必|不需要|不要求|不允许|不用|无需|禁止|不得|不联网|可以|如有必要|按需|建议|如何/iu)
      if ((optional >= 0 && (action < 0 || optional <= action)) || /可选|用法|示例|教程|optional/iu.test(clause)) {
        active = false
        continue
      }
      active ||= action >= 0
      if (!active) continue
      const named = tools.filter(([pattern]) => pattern.test(clause))
      const alternative = /或|任选|任一|\bor\b/iu.test(clause)
      if (alternative && named.some(([, , available]) => available)) continue
      const absent = named.filter(([, , available]) => !available).map(([, label]) => label)
      if (absent.length) missing.add(absent.join(alternative ? '或' : '、'))
      const count = /([2-6二两三四五六])\s*(?:个|款|种|项)?(?:不同|独立)?的?工具/u.exec(clause)?.[1]
      if (count && /调用|用|借助|通过|交叉验证/u.test(clause)) {
        const expected = Number(count) || '零一二三四五六'.indexOf(count === '两' ? '二' : count)
        if (distinct < expected) missing.add(expected + ' 种工具的独立核实')
      } else if (!named.length && !distinct && /(?:用|借助|通过).{0,20}工具.{0,12}(?:核实|核验|验证|查询|核对|实查|查证)/u.test(clause)) {
        missing.add('工具核实')
      }
      if (/联网(?:检索|搜索|核实|核验|查证|查询)/u.test(clause) && !facts.web && !facts.market && !facts.projects && !weather && !gfs) {
        missing.add('联网核实')
      }
    }
  }
  if (missing.size) return '缺少本轮指定工具的有效回执（' + [...missing].join('、') +
    '）。请在已有授权内逐项核实并引用依据。工具不可用或未获授权时按受阻处理。'
}

/**
 * The manager assesses the substance. A model cannot attest to a read the
 * client did not perform. Never treat the candidate, a plan, or a citation
 * embedded by the author as the tool's own receipt.
 */
export function missingResearch(input: {
  title: string
  criteria?: string
  explicitOnly?: boolean
  supplements: string[]
  content: string
  receipts: string[]
}) {
  const { title, supplements, content, receipts } = input
  const request = [title, ...supplements].join('\n')
  const facts = receiptFacts(receipts)
  const specified = requiredTools(request + '\n' + (input.criteria ?? ''), receipts, facts)
  if (specified || input.explicitOnly) return specified
  if (/^(?:请|帮我|仅|只需|只要|麻烦|先|\s)*(?:(?:把|将).{1,60})?(?:翻译|改写|润色|转述|校对|模拟|虚构|假设|如何)/u.test(title) ||
      /(?:调研|报告|分析|研究)(?:计划|模板|提纲|大纲|方法|方案|示例|样例)(?:[。！？\s]|$)|(?:虚构|示例|模拟|演示|假设)数据(?:生成|撰写|写|演示|做)/u.test(title)) return
  const subject = request.replace(/(?:股票|股市|竞品调研|竞品分析)(?:工作|项目|研究)?(?:小组|团队|部门|同事|人员|员工|负责人)/gu, '')
  const stock = /股市|股票|股指|A\s*股|上证|沪深|恒生指数|美股|港股|纳斯达克|大盘走势|股价|stock market/iu.test(subject)
  const recent = /最近|近[一二两三四五六七八九十\d]|本周|上周|这周|当前|实时|最新|这几天|一周|昨日|今日|今天|交易日|收盘|走势|行情|last week|this week|recent|latest/iu.test(request)
  const products = /竞品(?:分析|比较|调研|对比|调查|报告)|(?:分析|调研|对比|比较|调查).{0,12}竞品|产品.{0,8}调研|调研.{0,15}(?:产品|软件|应用|同类)|同类.{0,8}(?:分析|比较|对比)|类似.{0,15}(?:产品|软件|应用)|product research|competitor analysis/iu.test(subject)
  if (!products && !(stock && recent)) return
  if (/^(?:[ #>*-]*)(?:调研计划|执行计划|工作计划|报告提纲|我(?:将|会|准备|打算|先))/u.test(content.trim()) &&
      !/(?:来源|结论|结果|https?:\/\/|收盘|交易日.{0,30}\d)/u.test(content) &&
      !/(?:制定|列出|起草|拟定|写|只要|仅需).{0,16}(?:计划|大纲|提纲|方案)/u.test(title)) {
    return '目前只有计划。请完成实际查询和比较，提交含结论、依据与来源的完整报告。'
  }
  if (facts.web) return
  // The owner may already have provided a data series in the brief. It is
  // reviewed by the manager as input, never relabelled as live market data.
  const offline = /不(?:要|用|需|得|允许)?(?:联网|上网)|禁止联网|仅用|只用|仅根据|只根据/u.test(request)
  if (stock && recent && !facts.market && !hasPrices(request)) {
    return offline ? '没有可核对的行情数据。请用户补充日期与实际行情数值，不得自行估计。' :
      '没有可核对的本轮行情回执。请在授权内查询对应市场的交易日和收盘数据，说明数据截止日、计算基准与来源。不能取得数据时按受阻处理，不得自行估计。'
  }
  if (products && !facts.projects && !hasProductData(request)) {
    return offline ? '没有可核对的竞品资料。请用户补充实际产品属性或比较数据，不能凭名单或链接编造结论。' :
      '没有可核对的本轮调研资料。请在授权内检索目标产品，给出可查的来源和实际比较。只查到开源项目就说明范围，缺少资料时不要假称已调研。'
  }
}
