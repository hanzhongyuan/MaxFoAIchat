import { harnessFunction } from '../../harness/parts/index.ts'
// Public text may open a manager conversation, never authorize a worker
// assignment, disclosure to a different audience, or an external action.
const pairs = new Map(Object.entries({ '“': '”', '‘': '’', '「': '」', '『': '』', '《': '》',
  '"': '"', "'": "'", '\x60': '\x60' }))

function unquoted(text: string) {
  const stack: string[] = []
  let result = ''
  const reported = /^[ \t]*(?:[>＞]|(?:原文|引用|示例|转发消息|聊天记录|[^\s@＠：:，。！？]{0,12}(?:转述|写道|说道|回复|说))[：:]).*$/gmu
  for (const c of text.replace(reported, '')) {
    if (c === stack.at(-1)) {
      stack.pop()
      continue
    }
    const close = pairs.get(c)
    if (close && (!stack.length || c !== close)) {
      stack.push(close)
      if (stack.length === 1) result += ' '
    } else if (!stack.length) result += c
  }
  return result.trim()
}

const mention = /(?:^|[\s，。！？、；：,:;!?])[@＠](?:AI[ \t]*)?管理员(?=$|[\s，。！？、；：,:;!?]|请|帮我|能否|在吗)/iu
const recipient = /(?:^|[\s，。！？、；：,:;!?])[@＠][\p{L}\p{N}_]/u
const optOutSubject = /^(?:请|也|麻烦|仅作记录|仅供参考|仅同步|[本这]条(?:消息)?|该消息|大家|各位|所有人|管理员|你们?|您|都){0,5}$/u
const optOut = /(?:无需|无须|不用|不必|不需要|不要|请勿|别)(?:你|您|再|来|任何人|另外|专门|主动|单独){0,3}(?:回复|答复|回答|回应|回|跟进|处理|干预|追问|催问|问)(?:我|[本这]条(?:消息)?|该消息)?(?:[或和及/](?:回复|处理|跟进))?(?:了|哈|哦|啦|即可)?$/u

function declinesResponse(body: string) {
  // Preserve the addressee across commas. “@小程 不用回复，@管理员 请核对”
  // does not release the manager. A question mark keeps “不用回复？” a question.
  let other = false
  // Keep a question mark on the clause it ends. A following explicit
  // “不用回复。” still applies without converting “不用回复？” into an opt-out.
  for (const clause of body.split(/[，。！、；：,:;!\r\n]|(?<=[？?])/u)) {
    if (mention.test(clause)) other = false
    else if (recipient.test(clause)) other = true
    if (other) continue
    const words = clause.replace(mention, '').replace(/\s+/gu, '')
    const found = optOut.exec(words)
    if (found && optOutSubject.test(words.slice(0, found.index))) return true
  }
  return false
}
const responsibility = /(?:由谁|谁来|谁在|谁)负责(?:人|的)?(?:呢|啊)?[？?。！!\s]*$|负责人是谁(?:呢|啊)?[？?。！!\s]*$/u
const question = /[？?]|(?:吗|么|呢)[。！!\s]*$|(?:能否|能不能|可不可以|有没有|何时|什么时候|为什么|为何|怎么|怎样|如何|哪些|哪里|哪位|多少)[^。！!；;]{0,50}$/u
const request = /(?:^|[\s，。！、；：,:;!])(?:请(?!假|客|帖)|麻烦|帮我|帮忙|需要你|能帮|先问清|把[^。！!；;]{1,80}(?:改成|改为|翻译|译成|整理|核对|分析|处理)|(?:整理|核对|分析|翻译|解释|处理|写|做)(?:一下|一份|一个)|暂停一下|停止一下)/u
const greeting = /^(?:(?:大家|你们?|您)好|早(?:上好|安)?|中午好|晚上好|嗨|哈[喽啰]|hello|hi|(?:你|您)?在(?:吗|不在)|有人吗|最近怎么样)[呀啊嘛哈~～。！？!?\s]*$/iu
const thanks = /^(?:收到|谢谢你?|好的?|明白了?|了解|知道了|嗯|ok|辛苦了|[\s，,。！!])+$/iu
// A standalone note with explicit distribution limits is not an invitation
// to start a model call. An actual request still goes through normal routing.
const restrictedNote = /(?:内部|私有|个人|私人)(?:记录|备注|备忘|底稿)|仅(?:作记录|供参考|限本群|限内部|同步)|请?勿外传|(?:不得|不能|禁止|不要|不可|别)(?:再|将其|向外|对外)?(?:交给|分享|外发|转发|外传|发送|公开|披露|泄露|上传|提交给)/u

function builtinManagerIntent(text: string) {
  const body = unquoted(text)
  const addressed = mention.test(body)
  const declined = declinesResponse(body)
  const other = !addressed && recipient.test(body)
  const silent = !body || declined || other
  const asks = responsibility.test(body) || question.test(body) || /(?:^|[\s，。！、；：,:;!])谁(?:来|能|负责)/u.test(body)
  const newRequest = /(?:^|[\s，。！、；：,:;!])(?:新问题|另一个问题|请另|另请|另外请|再问|再帮我|还请)/u.test(body)
  const follow = !silent && (addressed || asks || request.test(body) || newRequest)
  const scope = /(?:^|[\s，。！、；：,:;!])(?:请|我)?(?:只|仅|范围|对象|具体|补充|更正|我指的是|我的意思是)/u.test(body)
  const separate = newRequest || /(?:另外|还有一件|顺便)/u.test(body)
  const supplement = !!body && !other && (declined || !asks && !separate && (!follow || scope))
  // A first, standalone message may simply be a greeting or a short topic.
  // Stripping a quote must not turn its attribution into a new request.
  const canOpen = !silent && !addressed && (follow || body === text.trim() &&
    /[\p{L}\p{N}]/u.test(body) && !thanks.test(body) && !restrictedNote.test(body))
  return { body, addressed, declined, follow, supplement, canOpen, greeting: greeting.test(body) }
}

/** A candidate list is only meaningful for an original request. This filter
 * can remove options but cannot select a worker or authorize a task. */
export function mayOfferWorkers(text:string, shared:boolean) {
  const intent=managerIntent(text)
  if (intent.greeting || intent.declined || !intent.follow && !intent.canOpen ||
    shared && !intent.addressed || /\[\[/u.test(text)) return false
  const words=intent.body.replace(mention,'').replace(/\s+/gu,'')
  // 分别 is an adverb in both “分别安排” and “不要分别安排”.
  if (/(?:不要|不用|不必|无需|先别|禁止|不许|请勿|暂不|不需要|不允许|(?<![分特区个识鉴])别(?:再)?)(?:再|分别|替我|自动|着急|现在|立即|开始|真的|帮我|直接|急着|让你){0,3}(?:派|分配|安排|执行|交给|立项|启动|创建|建任务|调用|查询|去查|动手|操作|做)|仅供参考|仅作记录|只讨论|只解释|只回答|只想了解/u.test(words)) return false
  if (/(?:为什么|为何|怎么|如何|怎样|能不能|是否).{0,35}(?:派工|管理员|安排谁|分工机制|工具权限)|(?:管理员|派工|工具权限).{0,12}(?:为什么|为何|怎么|如何|怎样)/u.test(words)) return false
  return true
}

export function callsByName(body: string, name: string) {
  return !!name && body.startsWith(name) && /^(?:$|[\s，,：:、]|请|麻烦|帮我|帮忙|能否|在吗)/u.test(body.slice(name.length))
}

export function managerGuidance(text: string, agents: readonly string[]) {
  const intro = greeting.test(text.trim())
    ? '你好，我是本群管理员。直接在群里说需求就可以。需要执行时，'
    : '@群主 收到，尚未派工。'
  if (!agents.length) return intro + '请先添加执行智能体，再点「指派」选择它并发送任务要求。'
  const [name] = agents
  const worker = agents.length === 1 && /^[\p{L}\p{N}_-]{1,30}$/u.test(name) &&
    !/^(?:群主|管理员|所有人|全体成员)$/u.test(name) ? '「' + name + '」' : '一位群内智能体'
  return intro + '请点「指派」，选择' + worker + '后发送任务要求。'
}

export function clarification(text: string) {
  const { body } = managerIntent(text)
  if (responsibility.test(body)) return '@群主 请确认是核对已有分工，还是需要指定负责人？'
  if (/(?:问清|明确|确认|核实)(?:一下)?范围/u.test(body)) {
    return '@群主 请说明要处理的范围，例如具体章节或页码。确认后可直接指派给群内智能体。'
  }
  return '@群主 请确认要处理的对象、范围和要求，明确后可直接指派给群内智能体。'
}

const pending = /稍后|回头|晚点|稍等|再确认|再看看|等一下|(?:还在|正在|仍在|还要|先去)(?:核|查|确|问|找)|(?:没[有能]?|尚未|未能|还未)(?:查|找|问|核|确)|(?:查到|找到|确认|核实|核对|查清)(?:后|了)(?:再|就)?(?:告诉|回复|答复|通知|告知)/u
const uncertain = /待确认|未确认|没确认|待定|未定|不太?确定|不清楚|不知道|不明白|可能|也许|似乎|好像|应该|猜测|大概|听说/u

/** A reply link identifies the question, but only a definite answer closes it. */
export function substantiveAnswer(original: string, reply: string, members: readonly { name: string }[]) {
  const prompt = unquoted(original).replace(/\s+/gu, '')
  const body = reply.replace(/\s+/gu, '').replace(/^(?:收到|好的|明白了|知道了)[，,。]?/u, '')
  if (!/[\p{L}\p{N}]/u.test(body) || uncertain.test(body)) return false
  const clauses = body.split(/[，。！？、；,;!?]+/u).filter(Boolean)
  if (responsibility.test(prompt)) {
    // A progress update may accompany a real answer about the person in charge.
    return clauses.some(part => {
      if (pending.test(part) || /不是|不由|不负责|不归|没人|无人|谁|待核实/u.test(part)) return false
      return /^(?:是)?(?:我|本人)(?:来)?$/u.test(part) || members.some(m => part === m.name) ||
        /(?:由[\p{L}\p{N}_-]{1,30}|^[\p{L}\p{N}_-]{1,12})(?:来)?负责(?:的)?$/u.test(part) ||
        /(?:负责人|负责的)(?:是|为|[：:])[\p{L}\p{N}_-]{1,30}$/u.test(part)
    })
  }
  if (pending.test(body)) return false
  const text = body.replace(/[，。！？、；：,:;!?.]+/gu, '')
  if (/^(?:收到|已读|好的?|明白|看到了|知道了|谢谢|了解|嗯+|行|ok|同问|关注|我来?(?:看看|查查|看一下|查一下)|我也想知道)?[了啦哈哦啊的]*$/iu.test(text)) return false
  if (/(?:识别码|编号|序号)(?:是|为)?(?:什么|多少|哪个)[？?。！!]*$/u.test(prompt)) {
    return clauses.some(part => /(?:^|(?:识别码|编号|序号)(?:是|为|[：:])?)[a-z0-9][a-z0-9._/-]*$/iu.test(part))
  }
  return true
}

export function memberClarification(text: string, name?: string) {
  const { body } = managerIntent(text)
  const to = name && /^[\p{L}\p{N}_-]{1,30}$/u.test(name) && !/^(?:群主|管理员|所有人|全体成员)$/u.test(name)
    ? '@' + name + ' ' : ''
  if (responsibility.test(body)) return to + '请指出对应任务，方便核对分工。如果还没有负责人，需要群主确认。'
  if (/哪一?份|哪一?个|哪本/u.test(body)) return to + '请先不要改动材料。请群主确认具体文件、版本和处理范围。'
  if (/范围|章节|哪一?章/u.test(body)) return to + '请说明对应任务和文件版本。具体章节范围需要群主确认。'
  return to + '请补充具体对象和需要核实的问题。调整目标或分工需由有权人员确认。'
}

export const managerIntent = harnessFunction('managerIntent', builtinManagerIntent, import.meta.url)
