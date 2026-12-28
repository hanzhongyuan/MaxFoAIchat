// Public text is evidence for a question only. Neither a mention nor an
// imperative can supply a worker, approve an action, or start a model run.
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
const optOut = /(?:无需|无须|不用|不必|不需要|不要|请勿|别)(?:你|您|再|来|任何人|另外|专门|主动|单独){0,3}(?:回复|答复|回答|回应|回|跟进|处理|干预)(?:我|[本这]条(?:消息)?|该消息)?(?:[或和及/](?:回复|处理|跟进))?(?:了|哈|哦|啦|即可)?$/u

function declinesResponse(body: string) {
  // Preserve the addressee across commas. “@小程 不用回复，@管理员 请核对”
  // does not release the manager. A question mark keeps “不用回复？” a question.
  let other = false
  for (const clause of body.split(/[，。！、；：,:;!\r\n]/u)) {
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

export function managerIntent(text: string) {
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
  return { body, addressed, declined, follow, supplement }
}

export function clarification(text: string) {
  const { body } = managerIntent(text)
  if (responsibility.test(body)) return '@群主 请确认是核对已有分工，还是需要指定负责人？'
  if (/(?:问清|明确|确认|核实)(?:一下)?范围/u.test(body)) {
    return '@群主 请说明要处理的范围，例如具体章节或页码。确认后可直接指派给群内智能体。'
  }
  return '@群主 请确认要处理的对象、范围和要求，明确后可直接指派给群内智能体。'
}
