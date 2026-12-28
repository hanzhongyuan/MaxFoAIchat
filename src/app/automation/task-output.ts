import { text } from './contracts.ts'

type TaskOutput = { kind: 'question' | 'blocked' | 'answer', text: string }

// Unmarked output from older models is a question only when the whole turn
// asks for missing input. A questionnaire or a closing offer can be the result.
function asksForInput(body: string, title: string) {
  if (body.length > 240 || /问卷|问答|访谈提纲|提问清单|问题清单|问句|出题|\b(?:quiz|questionnaire|interview questions)\b/iu.test(title) ||
    /(?:翻译|译成|改写|润色|translate).+[？?]/iu.test(title) ||
    /(?:撰写|写|设计|生成|列出|提出|提供|拟).{0,10}(?:问题|提问)/u.test(title)) return false
  const line = body.trim().replace(/^(?:好[的啊]|可以|当然可以|没问题|[您你]好)[，,。！!、\s]+/u, '')
    .replace(/([?？])\s*[（(]?(?:比如|例如|举例)[^。？！\n]{1,60}[。)）]?$/u, '$1')
  if (/[\r\n]|[。！？!?.]\s*\S|(?:^|[，,])(?:如果|如有|是否还|还需要|要不要|需要我|你还|您还|也可以)/u.test(line)) return false
  if (/^(?:what|which|where|when|who|may I know)\b.{0,120}\?$/iu.test(line) ||
    /^(?:(?:could|can|would) you |please )(?:please )?(?:provide|specify|tell me|share|clarify|confirm)\b/iu.test(line)) return true
  const question = line.replace(/[?？。！!\s]+$/u, '')
    .replace(/^(?:要|为了|若要|想要)(?:[为帮给][您你])?(?:查|分析|处理|整理|确定|计算|继续|完成)[^，,]{0,32}[，,]\s*/u, '')
    .replace(/^请问[，,\s]*/u, '')
  if (/^(?:我还?需要(?:先)?(?:知道|了解|确认)|告诉我|麻烦告知).+/u.test(question) ||
    /^(?:[您你]能否|能否|能不能|可否|可以|麻烦|请|还请|需要[您你]|[您你]需要先)[您你]?(?:先|再|帮我|一下)?(?:告诉我|告知|提供|补充|说明|指定|明确|确认|给出|发来|上传).+/u.test(question)) return true
  const missing = /哪(?:个|座|一|里|儿|天|家|些|种|年|月|份|项|类|位)|什么|多少|几(?:点|号|月|年)|谁/u.exec(question)
  if (!missing || missing.index > 32) return false
  const before = question.slice(0, missing.index)
  return !before || !/[，,；;：:]/u.test(before) &&
    /^(?:[您你]|想|要|需要|请|是|指|查|看|了解|具体|所在|城市|地区|地点|明天|今天|后天)/u.test(before)
}

function capabilityBlocked(body: string) {
  if (body.length > 180) return false
  const line = body.trim().replace(/^(?:抱歉|对不起|很遗憾)[，,。\s]+/u, '')
  return /^(?:我|本机|当前环境)?(?:暂时|目前|当前|现在)?(?:还|暂)?(?:无法|不能|没有权限|没有能力)(?:直接|实时|在线)?(?:联网|上网|访问|连接|获取|查询|读取|调用)[^。！？\n]*[。！]?$/u.test(line) &&
    !/[，,](?:但是?|不过|根据|以下|可供)/u.test(line)
}

export function taskOutput(output: string, title: string): TaskOutput {
  const marker = /^\s*\[\[(NEEDS_INPUT|BLOCKED|RESULT)\]\]\s*/u.exec(output)
  const body = text(marker ? output.slice(marker[0].length) : output, '任务答复', 4_000_000)
  if (marker?.[1] === 'RESULT') return { kind: 'answer', text: body }
  if (marker?.[1] === 'NEEDS_INPUT' || !marker && asksForInput(body, title)) {
    return { kind: 'question', text: text(body.trim(), '待补充的问题', 8000) }
  }
  if (marker?.[1] === 'BLOCKED' || !marker && capabilityBlocked(body)) {
    return { kind: 'blocked', text: body.trim().slice(0, 2000) }
  }
  return { kind: 'answer', text: body }
}

// A worker in a group never has to send its own reply. Generic text tasks
// about quoting a message or designing a messaging feature are still valid.
export function chatDeliveryExcuse(text: string, title: string) {
  if (/翻译|转述|复述|原样|照抄|逐字|改写|润色|写一[段篇]|排查|调试|文案|解释|分析.{0,10}(?:消息|群聊|故障|报错)|(?:添加|设计|实现|开发|测试).{0,12}(?:功能|群聊)|其他群|另一个群|跨群|邮件|私信|私聊/u.test(title)) return false
  // A research report may be *about* group chat. “A 产品不支持群聊”
  // describes the product, not the worker. Preserve explicit first-person
  // delivery blockers, but do not join features across rows or sentences.
  const report = /竞品|调研|市场调查|同类产品|功能对比|产品比较|需求分析/u.test(title)
  const body = text.replace(/[ \t]+/gu, '')
  const channel = /群聊|群内|群里|本群|发群|回群|项目群|消息发送功能|消息发送工具|群消息|(?:发到|回复到|发送到)[「『“]?[^。！？]{1,30}群/u
  if (!channel.test(body)) return false
  if (report) return /(?:我(?!们|司|方|的产品|公司)(?:目前|当前|在这里)?|本轮|本次|当前环境|当前会话|本智能体)[^。！？\n]{0,12}(?:没有|无法|不能|无权|缺少|不具备|未接入)[^。！？\n]{0,20}(?:群聊消息发送|发到[该本]群|直接发群|回群|群里发|向群内发送|发送成功的回执|回复到[「『“]?[^。！？\n]{1,30}群)|(?:请你|请您|需要你|需要您)[^。！？\n]{0,12}(?:代发|转发到群|复制到群|开通群聊发送)/u.test(body)
  return /(?:没有|无法|不能|无权|不支持|缺少|未提供|未开放|不具备|未接入|找不到)[^。！？\n]{0,30}(?:群聊消息发送|发群|回群|发送群消息|群内发送|群里发|发送功能|发送工具|发消息|发送权限|发送回执|发送成功的回执|回复到)/u.test(body) ||
    /(?:请|需要).{0,14}(?:代发|转发到群|复制到群|开通.{0,10}(?:群聊|发消息|发送权限))|(?:已|已经)(?:成功)?(?:发到|发送到|回复到|发布到).{0,25}群/u.test(body)
}

export function incompleteAnswer(body: string, title: string) {
  if (chatDeliveryExcuse(body, title)) {
    return '本群的消息由客户端发送。保留可核实的查询结果，去掉发群、权限和回执说明，只交回可直接回复的完整答案与依据。'
  }
  if (taskOutput(body, title).kind !== 'answer') return '当前答复仍是追问或受阻说明，请补齐结果，必要时按缺少信息或受阻状态回复。'
  if (/^(?:好[的啊]?|收到[了]?|明白[了]?|已收到|ok|没问题|正在处理|已完成|任务已完成)[。！!，,\s]*$/iu.test(body.trim()) &&
      !/(?:只回|回复|原样|照抄|翻译|转述|复述|改写|输出|逐字|测试).{0,24}(?:好|收到|明白|ok|没问题|正在处理|已完成)/iu.test(title)) {
    return '只有接单或完成声明，没有实际成果。请按原任务补交具体答案和依据。'
  }
}
