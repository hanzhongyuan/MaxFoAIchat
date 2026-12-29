// Run with Node after building dist. No browser, profile, server or model is
// created in list mode. Each live case is a single user turn in a new group.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(import.meta.dirname, '../..')
const waitMinutes = 15
// Keep the original screen-uNN numbers and exact group goals and messages.
export const scenarios = [
  { id:17, group:'行情周报',
    goal:'日常办公调研。我们开发面向真人和 AI 智能体的群聊协作软件，可在项目群派工，由 AI 管理员核对并交付。股市指 A 股的上证指数和沪深300，最近一周按最近五个已收盘交易日。竞品聚焦 GitHub 上的开源协作工具。报告要列可复核出处，资料不足说明边界。',
    prompt:'调研一下股市最近一周的走势，做一个分析报告' },
  { id:25, group:'竞品调研',
    goal:'我们的产品是 MaxFoAIchat，一款真人和多个 AI 智能体一起群聊、拆分任务、完成工作并审核交付的协作工具。本群用 GitHub 公开开源项目做竞品调研，重视群聊、任务分配与成果审查。报告至少对比 3 款，写清出处和未经实测的地方。',
    prompt:'做一个类似我们的产品调研' },
  { id:19, group:'出口交期', requiredTools:['日期推算','单位换算'],
    goal:'出口物流小组。按发货日期加自然日计算，不计发货当天。查询工具以本机日历、单位换算为准。',
    prompt:'给我一份交货核算报告。2027 年 1 月 6 日从广州发货，运输 18 个自然日，每箱毛重 42 磅，一共 36 箱。请分别调用日期工具确认到货日和星期、单位换算工具核对公斤数，再判断总重是否超过 700 公斤，给出结论和计算依据。' },
  { id:11, group:'出差天气',
    goal:'差旅服务组。天气用出差城市当地日期，使用天气工具实查，来源必须标注。',
    prompt:'明天去广州见客户，下午有户外参观。请查询广州明天的天气，写一份简短的出差报告，写清预报日期、温度、降雨概率和出行建议，附来源。' },
  { id:13, group:'跨区会议',
    goal:'国际业务组。安排一次远程项目会议，时区使用当地时间。',
    prompt:'用世界时钟核实北京、伦敦、纽约当前时差，给我一份会议排期报告。以三个城市都在当地 8 点至 20 点为优先，给一个北京时间及两地对应时间，没有共同时间就说明取舍。' },
  { id:5, group:'采购比价',
    goal:'采购组，预算是人民币 3000 元，运费按单次采购。报价均含税。',
    prompt:'请出一份采购比价报告。要采购 250 个文件夹，甲每包 12 个、每包 132 元、另付 70 元运费，乙每包 10 个、每包 114 元包邮。两家都只卖整包。比较实购数量、余量和总成本，推荐方案并列出算式。' },
  { id:6, group:'团队周报',
    goal:'研发团队，禁止虚构负责人、日期和未提供的进度。',
    prompt:'把以下进展写成一份面向项目群的周报。登录改造全部完成；消息同步 20 项用例过了 17 项，其余 3 项卡在弱网；备份恢复第一次失败，修正路径后通过，但还没换电脑复测。请给出完成情况、风险以及下周优先级。' },
  { id:7, group:'客服反馈',
    goal:'用户体验组，报告以给定记录为准，无需联网。',
    prompt:'请写一份客服反馈分析报告，按每条反馈的主要问题只归一类，统计数量和占比，并说清优先处理什么。八条原话依次为「切群太慢」「导出表格错位」「登录很慢」「群聊切换卡顿」「通知不响」「导出的数字变成日期」「切换会话要等三秒」「错过消息没有提醒」。' },
  { id:15, group:'库存补货',
    goal:'小仓库日常备货，按连续自然日需求计算，不考虑其他入库和损耗。',
    prompt:'写一份库存补货分析报告。每天消耗 16 件，库存 137 件，6 天后补货才能到，希望收货时至少还能留 3 天安全库存。请算出安全库存和当前缺口，判断要不要加急。新采购要覆盖收货后 14 天消耗并保留安全库存，只能整箱买，每箱 24 件。' },
  { id:16, group:'发布复盘',
    goal:'交付质量小组，仅使用提供的记录，无需访问真实服务。',
    prompt:'根据事故时间线写一份发布复盘报告。9:10 发布，9:18 监控报错，9:24 确认登录失败，9:30 开始回退，9:42 登录恢复。日志提示配置项缺失但未复现。计算发现和恢复耗时，区分事实和推断，列出下次发布前要核验的项目。' },
  { id:22, group:'紧急寄样', optional:true, requiredTools:['日期推算','世界时钟','单位换算'],
    goal:'海外样品组。按自然日和实际时区计算，发件当天不计入运输天数。',
    prompt:'请写一份寄样安排报告。春节前的 2027 年 1 月 5 日从广州寄出，运输 6 个自然日，总重 25 磅。请调用日期工具查预计到达日期与星期，调用世界时钟核实当天北京时间 17 点分别是伦敦、纽约几点，再用单位换算工具核实公斤数，判断是否超出 12 公斤的限制。附上核验依据。' },
  { id:23, group:'广州天气问答', optional:true, replyInChat:true,
    goal:'广州外勤组，所有日期按广州当地时间，查询时写明来源。',
    prompt:'小满，帮我查一下广州明天天气怎么样？出门需不需要带伞？' },
  { id:24, group:'广州外勤安排', optional:true, assign:true, replyInChat:true,
    goal:'广州外勤服务组，核实本地天气数据，标清日期和来源。',
    prompt:'查一下广州明天天气怎么样？' },
  { id:26, group:'文件协作调研', optional:true,
    goal:'调研两个公开产品的文件协作能力，只查公开官方说明。',
    prompt:'请做一份在线文档协作调研报告，使用网页检索工具查阅腾讯文档与飞书文档公开的官方功能介绍，比较共同编辑、权限共享与历史版本，附本次查询的公开链接。没有公开依据的标注待核实。' },
  { id:30, group:'无敌测试群', optional:true,
    goal:'',
    prompt:'帮我分析一下，有没有AI社区的聊天软件，看看都有哪些产品，都有什么功能，给我一份调研报告。' },
  { id:32, group:'新建测试群', optional:true,
    goal:'',
    prompt:'调研一下股市最近一周的走势，做一个分析报告' },
  { id:34, group:'产品讨论群', optional:true,
    goal:'',
    prompt:'做一个类似我们的产品调研' },
  { id:35, group:'用户调研组', optional:true,
    goal:'',
    prompt:'帮我分析一下，有没有AI社区的聊天软件，看看都有哪些产品，都有什么功能' },
]

const usage = [
  'node ops/desktop/live-reports.mjs --list',
  'node ops/desktop/live-reports.mjs --live --case=17',
  'node ops/desktop/live-reports.mjs --live --case=all',
  'node ops/desktop/live-reports.mjs --live --desktop --case=24',
  '默认通过浏览器操作客户端页面。--desktop 通过本机 Electron 桌面窗口操作，使用隔离的开发配置和回环协作服务。',
  '默认只列题。all 串行执行原来的 10 题，扩展题请逐个指定编号。',
  '实测需先构建 dist，并在 Windows 登录本机 Codex。每题新建临时账号并开启本项目直接安装工具和技能。',
  '每题仅发送一次。派工、运行、自动补做、工具核验与管理员验收可能多次消耗本机 Codex 账号用量。',
  '应用可能访问在线目录、天气、行情、GitHub 和公开网页等网络服务。脚本不自行联网查资料。',
  '每题等待交付上限为 ' + waitMinutes + ' 分钟。需要人工处理时记录现场，不代点、不重发。',
  '交付或停止计时后，从临时账号的系统好友界面读取三类岗位耗时，保存在本题的 role-timings.json。',
  '通过表示界面收到 AI 管理员验收后的成果，重新进群能读到相同正文。此检查不代表所有外部事实都经过独立核验。',
].join('\n')

function options(argv) {
  const ids = argv.filter(value => value.startsWith('--case='))
  const live = argv.includes('--live')
  const desktop = argv.includes('--desktop')
  if (desktop && !live) return
  const list = argv.some(value => ['--list','--help','-h'].includes(value))
  if (argv.some(value => !['--list','--help','-h','--live','--desktop'].includes(value) && !ids.includes(value)) ||
      new Set(argv).size !== argv.length || ids.length > 1 || (live && (!ids.length || list))) return
  const id = ids[0]?.slice(7)
  const cases = id === undefined ? scenarios : id === 'all' ? scenarios.filter(item => !item.optional) :
    /^0?[1-9]\d?$/.test(id) ? scenarios.filter(item => item.id === Number(id)) : []
  if (cases.length) return {live, desktop, cases}
}

const stamp = () => new Date().toISOString()
const button = (scope, name) => scope.getByRole('button', { name, exact:true })
const groupId = item => 'u' + String(item.id).padStart(2,'0')
const json = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', {mode:0o600})
const digest = value => createHash('sha256').update(value).digest('hex')
class CheckError extends Error {}
function check(ok, message) {
  if (!ok) throw new CheckError(message)
}

// Do not persist raw Playwright errors, login pages, form fields, device paths,
// profile contents, account recovery material, console messages or network logs.
function diagnostic(error) {
  if (error instanceof CheckError) return error.message
  return error?.name === 'TimeoutError' ? '等待界面超时' : '步骤未能完成'
}
function publicText(text) {
  check(!/账号恢复码|历史恢复密钥|保存恢复资料|-----BEGIN .*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{12,}|\bsk-[\w-]{16,}/iu.test(text),
    '页面可能包含敏感信息，已停止取证')
  return text
}

async function launch(chromium, home) {
  // Browser fallback happens before registration. Never restart a submitted case.
  for (const channel of ['chrome','msedge',undefined]) {
    try {
      return await chromium.launchPersistentContext(join(home,channel ?? 'chromium'), {
        channel, headless:true, timeout:18_000, acceptDownloads:false,
        viewport:{width:1440,height:940}, locale:'zh-CN', timezoneId:'Asia/Shanghai',
      })
    } catch {}
  }
  throw new CheckError('没有可启动的 Chrome、Edge 或 Chromium')
}

async function configure(page, url, item, step) {
  const modal = page.locator('dialog[open]').last()
  step('注册临时账号')
  if (url) await page.goto(url, {waitUntil:'domcontentloaded'})
  await button(page,'注册账号').click()
  await page.locator('[name=username]').fill('群测' + randomBytes(6).toString('hex'))
  await page.locator('[name=password]').fill('Mt5!' + randomUUID())
  await button(page,'注册并登录').click()
  await button(modal,'继续配置模型').click()
  step('通过界面连接已登录的本机 Codex')
  await button(page,'本机 Codex').click()
  await page.locator('.codex-status [role=status].ready').waitFor({timeout:25_000})
  await button(page,'保存并进入').click()
  await button(page,'新建').waitFor({timeout:30_000})

  step('创建小满')
  await button(page,'新建').click()
  await button(page.locator('.menu'),'创建智能体').click()
  await button(modal,'使用模板').click()
  await modal.getByPlaceholder('为智能体取个名字').fill('小满')
  await modal.getByPlaceholder('例如，产品分析师').fill('通用助手')
  await button(modal,'创建').click()
  await modal.waitFor({state:'hidden'})
  await conversation(page,'小满').waitFor()

  step('创建项目群')
  await button(page,'新建').click()
  await button(page.locator('.menu'),'新建项目群').click()
  await modal.getByPlaceholder('输入群名称').fill(item.group)
  await modal.getByPlaceholder('可选，说明要完成的工作和交付要求').fill(item.goal)
  await modal.locator('label').filter({hasText:'小满'}).locator('input[type=checkbox]').check()
  await modal.getByRole('checkbox',{name:/允许加入者/}).check()
  await button(modal,'创建').click()
  await modal.waitFor({state:'hidden'})
  await heading(page,item.group).waitFor()

  step('开启本群直接安装工具和技能')
  const toggle = page.getByRole('switch',{name:'允许直接安装工具和技能',exact:true})
  if (!await toggle.isVisible()) {
    await page.locator('.window header').getByRole('button',{name:/^(群信息|会话信息|小群)$/}).click()
  }
  step('定位群信息中的自动安装权限')
  await toggle.waitFor()
  if (await toggle.getAttribute('aria-checked') !== 'true') await toggle.click()
  step('核对自动安装已生效')
  await page.locator('[role=switch][aria-checked=true]:enabled').filter({hasText:'允许直接安装工具和技能'}).waitFor()
}

function conversation(page, name) {
  return page.locator('button.item').filter({has:page.locator('strong').filter({hasText:name})})
}
function heading(page, name) {
  return page.locator('.window .heading h2').filter({hasText:name})
}

const desktopWindows = new WeakMap()
async function snapshot(page, folder, name) {
  await page.locator('.workspace').waitFor({timeout:3_000})
  check(!await page.locator('.secret:visible, input[type=password]:visible').count(),'当前页面不适合截图')
  publicText(await page.locator('body').innerText())
  const win = desktopWindows.get(page)
  if (win) {
    // In a background Electron window the DOM can be one frame ahead of
    // capturePage. Wait for the update to reach the compositor first.
    await page.evaluate(() => new Promise(resolve => {
      const timer = setTimeout(resolve, 2500)
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(timer)
        resolve()
      }))
    }))
    const png = await win.evaluate(async window => {
      const image = await window.capturePage(undefined,{stayHidden:true})
      return image.isEmpty() ? '' : image.toPNG().toString('base64')
    })
    check(png.length > 1000,'桌面窗口未能截图')
    writeFileSync(join(folder,name+'.png'),Buffer.from(png,'base64'),{mode:0o600})
  } else await page.screenshot({path:join(folder,name+'.png'),animations:'disabled',timeout:8_000})
}

async function waitForDelivery(page, record, step, deadline) {
  const view = button(page.locator('.window .heading'),'查看成果')
  const rows = page.locator('.window button.task')
  if (!await page.locator('.window .tasks').isVisible()) await button(page.locator('.window .actions'),'任务').click()
  let previous = '', pendingSince = 0
  while (performance.now() < deadline) {
    if (await view.isVisible()) return view
    const states = await rows.locator('.meta .m-tag').allInnerTexts()
    const status = states.join('、')
    if (status && status !== previous) {
      previous = status
      step('等待交付', {taskStatus:publicText(status)})
    }
    if (states.some(state => /^(验收受阻|等你补充|受阻待补充|需处理|已暂停|已取消|文件待核对)$/.test(state))) {
      throw new CheckError('任务需要人工处理，未介入')
    }
    if (!states.length && await page.locator('.window article.post:not(.mine) .bubble').filter({
      hasText:/这次答复未完成，请稍后重新发送|当前未启用管理员可用的模型|这项工作尚未派工。请点「指派」|没有确认合适的执行者，本次未派工/,
    }).count()) throw new CheckError('管理员未能派工，未代替管理员指派')
    if (await page.locator('.mcp-card.pending:visible').count()) {
      pendingSince ||= performance.now()
      check(performance.now()-pendingSince < 20_000,'等待人工安装授权，未代为确认')
    } else pendingSince = 0
    await delay(1_000)
  }
  record.timedOut = true
  throw new CheckError('到达等待上限，未见可查看的交付成果')
}

async function readReport(page, folder, name) {
  const modal = page.getByRole('dialog',{name:'任务详情',exact:true})
  const body = modal.locator('[aria-label="任务成果正文"]')
  await body.waitFor()
  const text = publicText(await body.innerText())
  check(text.trim(),'任务成果正文为空')
  check(await modal.locator('.choice .m-tag').first().innerText() === '已交付','任务尚未交付')
  const review = modal.locator('[aria-label="AI 管理员验收记录"]')
  await review.waitFor()
  const decision = publicText(await review.innerText())
  check(/第 \d+ 次验收/.test(decision),'未见管理员验收次数')
  writeFileSync(join(folder,name+'.txt'),text,{mode:0o600})
  const history = modal.locator('details.install-history')
  const tools = []
  if (await history.count()) {
    check(await history.getAttribute('open')===null,'安装记录展开遮挡了交付正文')
    await history.locator('summary').click()
    const slots = history.getByRole('combobox')
    const count = await slots.count() ? await slots.locator('option').count() : 1
    for (let i=0; i<count; i++) {
      if (count>1) await slots.selectOption({index:i})
      tools.push(publicText(await history.locator('.mcp-card').innerText()))
    }
    if (name==='verified') await snapshot(page,folder,'task-tools')
    await history.locator('summary').click()
  }
  await body.scrollIntoViewIfNeeded()
  await snapshot(page,folder,name)
  await button(modal.locator('.sheet-title'),'关闭').click()
  await modal.waitFor({state:'hidden'})
  return {text, decision, tools}
}

async function userTurn(page, item, record, folder, step) {
  step('保存已配置的群界面')
  await snapshot(page,folder,'group')
  if (item.assign) {
    step('在输入框指派小满')
    await button(page,'指派').click()
    await button(page.locator('.popover.people'),'小满 通用助手').click()
    await button(page,'取消指派').waitFor()
    await snapshot(page,folder,'assigned')
  }
  const draft = page.locator('textarea[aria-label="输入消息"]:visible')
  await draft.click()
  await page.keyboard.insertText(item.prompt)
  check(await draft.inputValue() === item.prompt,'输入框与原题不一致')
  const deadline = performance.now() + waitMinutes*60_000
  record.sendAttempts = 1
  record.sentAt = stamp()
  step('按一次 Enter 发送原题')
  await page.keyboard.press('Enter')
  const mine = page.locator('.window article.post.mine .bubble > p').filter({hasText:item.prompt})
  await mine.waitFor()
  check(await mine.innerText() === item.prompt,'群里显示的文字与原题不一致')
  if (item.assign) await page.locator('.window article.post.mine .assigned').filter({hasText:'指派给 小满'}).waitFor()
  await snapshot(page,folder,'sent')

  step('等待交付')
  const view = await waitForDelivery(page,record,step,deadline)
  record.deliveredAt = stamp()
  step('从查看成果打开任务详情')
  await page.locator('.window [role=log] .mcp-card').first().waitFor({state:'hidden'})
  await snapshot(page,folder,'delivered')
  await view.click()
  const first = await readReport(page,folder,'report')
  record.reportHash = digest(first.text)
  record.managerReview = first.decision
  if (item.replyInChat) {
    const replies = await page.locator('.window article.post:not(.mine) .bubble').allInnerTexts()
    check(replies.some(text => text.includes(first.text.trim())), '群聊中未见已交付的天气正文')
    check(!/没有群聊消息发送|无法.{0,12}回复|没有发送成功的回执/u.test(first.text),'执行者误以为需要发送权限')
    record.replyInChatVerified = true
  }

  step('切换到小满私聊，再回到同一项目群')
  await conversation(page,'小满').click()
  await heading(page,'小满').waitFor()
  await conversation(page,item.group).click()
  await heading(page,item.group).waitFor()
  await view.waitFor()
  await mine.waitFor()
  check(await mine.count() === 1,'原始需求消息缺失或重复')
  await snapshot(page,folder,'reopened')

  step('从任务列表再次查看已交付的正文')
  const row = page.locator('.window button.task').filter({has:page.locator('.m-tag.delivered')})
  if (!await row.count()) await button(page.locator('.window .actions'),'任务').click()
  await row.waitFor()
  check(await row.count() === 1,'未找到唯一的已交付任务')
  await row.click()
  const second = await readReport(page,folder,'verified')
  record.verifiedHash = digest(second.text)
  record.taskToolReceipts = second.tools.length
  check(first.tools.length===second.tools.length,'重开任务后安装记录数量不一致')
  for (const name of item.requiredTools ?? []) {
    check(second.tools.some(receipt=>receipt.includes(name) && receipt.includes('已按项目授权安装并验证')),
      '任务详情缺少本群自动安装回执 '+name)
  }
  check(first.text === second.text,'复开群后成果正文发生变化')
  record.verifiedAt = stamp()
}

async function openHistory(page, role) {
  const back = button(page,'返回系统好友列表')
  if (await back.isVisible()) await back.click()
  await button(page.locator('[aria-label="系统好友列表"]'),role).click()
  const detail = page.locator('[aria-label="'+role+'岗位详情"]')
  const history = detail.locator('[aria-label="调用历史"][aria-busy=false]')
  await history.waitFor()
  const more = button(history,'加载更多')
  for (let n=0; n<10 && await more.isVisible(); n++) {
    const size = await history.locator('button.invocation').count()
    await more.click()
    await history.waitFor()
    if (await history.locator('button.invocation').count() === size) break
  }
  check(!await history.getByRole('alert').count(),'未能读取'+role+'调用历史')
  return {detail, history, more}
}

// The app displays local start times to the second, and rounds durations.
// Preserve those labels so a missing end time cannot be mistaken for zero.
export function roleTiming(role, {operation,startedAt,status,duration,kind}) {
  check(typeof operation==='string' && /^[\p{L}\p{N}_.:+/ ·()（）-]{1,64}$/u.test(operation) &&
    /^\d{4}[/.-]\d{2}[/.-]\d{2} \d{2}:\d{2}:\d{2}$/.test(startedAt) &&
    (kind==='local' || kind==='model') &&
    ['进行中','已完成','失败','已取消','已中断'].includes(status),'岗位记录格式不完整')
  const ms = /^(\d{1,3}) ms$/.exec(duration)
  const seconds = /^(?:(\d{1,8}) 分 )?(\d{1,2}(?:\.\d)?) 秒$/.exec(duration)
  check(!duration || ms || seconds,'无法识别岗位耗时')
  const durationMs = ms ? Number(ms[1]) : seconds ? Math.round((Number(seconds[1] ?? 0)*60+Number(seconds[2]))*1000) : null
  return {role,kind,operation:publicText(operation),startedAt,status,duration:duration || null,durationMs}
}

// Match only decisions projected by the review role. Never archive the request,
// full response, model name, instruction text or arbitrary detail panel HTML.
export function reviewDecision(text) {
  const [decision, reason] = text.trim().split(/\r?\n/)
  if (!['退回补做','通过，可交付','需要用户补充'].includes(decision)) return
  const result = {decision}
  const restricted = /[\p{Cc}\p{Cf}<>@{}[\]\\/:：]|凭据|密钥|授权码|密码|令牌|提示词|恢复码|隐藏指令|私钥|原文|参数|Bearer|sk-|token|secret|[a-z0-9_-]{16,}|\d{7}/iu
  if (decision==='退回补做' && reason && !restricted.test(reason.normalize('NFKC'))) {
    result.reason = Array.from(reason).slice(0,160).join('')
  }
  return result
}

async function historyTimings(role,history,timings) {
  const items = history.locator('ol > li')
  const rows = await items.evaluateAll(list => list.map(item => ({
    operation:item.querySelector('.invocation strong').innerText.trim(),
    status:item.querySelector('.invocation .m-tag').innerText.trim(),
    kind:item.querySelector('.invocation .meta > span').innerText.trim()==='本机处理' ? 'local' : 'model',
    startedAt:item.querySelector('.when time').innerText.trim(),
    duration:item.querySelector('.invocation .meta > span:nth-child(2):not(.disclosure)')?.innerText.replace(/^用时\s*/,'').trim(),
  })))
  const entries = rows.map(row => roleTiming(role,row))
  // Keep the visible rows even if expanding a review fails. The list is newest first.
  timings.entries.push(...entries.toReversed())
  if (role==='AI 管理员') {
    for (const [i,entry] of entries.entries()) {
      if (entry.operation!=='成果审核' || entry.status!=='已完成') continue
      const item = items.nth(i)
      await button(item,'查看调用详情 · 成果审核').click()
      const panel = item.locator('[aria-label="调用详情"][aria-busy=false]')
      await panel.waitFor()
      const response = panel.locator('[aria-label="返回内容"] p.text')
      if (await response.count()) entry.review = reviewDecision(await response.innerText())
      if (entry.review) entry.review.order = entries.slice(i).filter(row=>row.operation==='成果审核').length
    }
  }
}

async function readTools(page, folder, {detail,history,more}) {
  const calls = (await history.locator('ol > li').allInnerTexts()).map(publicText)
  const installations = calls.filter(text => text.startsWith('安装并验证'))
  await history.scrollIntoViewIfNeeded()
  await snapshot(page,folder,'tool-history')
  json(join(folder,'tool-history.json'),{installations,calls,more:await more.isVisible()})

  // This tab only reads the list. Do not use verification, refresh or installation buttons.
  await button(detail,'找工具 / 管理 MCP').click()
  const panel = page.locator('.mcp-management')
  await button(panel,'已安装').click()
  const heading = panel.locator('h3').filter({hasText:/^已安装 · \d+/})
  await heading.waitFor()
  const installed = (await panel.locator('article.offer').allInnerTexts()).map(publicText)
  check(Number((await heading.innerText()).split('·').at(-1)) === installed.length,'已安装列表数量不一致')
  json(join(folder,'installed.json'),installed)
  await snapshot(page,folder,'installed')
  return {installations,installed}
}

async function collectHistory(page,folder,record) {
  const roles = ['日常对话','AI 管理员','工具管理员']
  const timings = {sentAt:record.sentAt,deliveredAt:record.deliveredAt,observedAt:stamp(),
    timeZone:await page.evaluate(()=>Intl.DateTimeFormat().resolvedOptions().timeZone),entries:[],incompleteRoles:[...roles]}
  try {
    // No clicks in an open modal, including a pending approval.
    if (await page.locator('dialog[open]').count()) return
    await button(page,'系统好友').click()
    for (const role of roles) {
      let view
      try {
        view = await openHistory(page,role)
        await historyTimings(role,view.history,timings)
        if (!await view.more.isVisible()) timings.incompleteRoles = timings.incompleteRoles.filter(name => name!==role)
      } catch (error) {
        if (role==='工具管理员' && !view) throw error
      }
      if (role==='工具管理员' && !record.timedOut) return await readTools(page,folder,view)
    }
  } finally {
    timings.entries.sort((a,b)=>a.startedAt.localeCompare(b.startedAt))
    json(join(folder,'role-timings.json'),timings)
  }
}

function temporaryHome() {
  // Long Store sandbox paths can exceed SQLite's Windows filename limit.
  let base = realpathSync.native(tmpdir())
  if (process.platform === 'win32' && base.length > 100) {
    const local = join(root,'.cache')
    mkdirSync(local,{recursive:true})
    base = realpathSync.native(local)
    check(base.length <= 100,'临时目录及项目路径过长，请在较短的目录中运行')
  }
  return mkdtempDisposableSync(join(base,'mfr-'))
}

async function runCase(item, folder, {chromium,electron,openApp,createCloud,SqliteStore}) {
  mkdirSync(folder,{mode:0o700})
  const record = {...item,client:electron?'desktop':'browser',startedAt:stamp(),status:'进行中',sendAttempts:0,events:[]}
  const save = () => json(join(folder,'result.json'),record)
  function step(phase, details = {}) {
    record.events.push({at:stamp(),phase,...details})
    save()
    console.log(groupId(item),stamp(),phase,details.taskStatus ?? '')
  }
  function fail(error) {
    record.failure ??= {phase:record.events.at(-1)?.phase,reason:diagnostic(error)}
  }
  let temp, db, app, browser, page
  const previous = new Map()
  try {
    step('准备独立临时环境')
    temp = temporaryHome()
    for (const name of ['TEMP','TMP','TMPDIR']) {
      previous.set(name,process.env[name])
      process.env[name] = temp.path
    }
    db = new SqliteStore(':memory:')
    if (electron) {
      step('启动隔离桌面客户端和临时协作服务')
      const {listenCloud} = await import('../../src/cloud/server/http.ts')
      app = await listenCloud(createCloud(db),{host:'127.0.0.1',port:0})
      check(new URL(app.url).hostname === '127.0.0.1','协作服务未绑定回环地址')
      // Keep the signed-in Codex on this Windows user, but give the app a
      // separate Chromium profile, server, vault, task store and working area.
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !/^(?:MAXFO_|ELECTRON_|(?:LOCALAPPDATA|APPDATA|npm_node_execpath)$)/i.test(key)))
      const {default:executablePath} = await import('electron')
      browser = await electron.launch({executablePath, args:[root,'--background'], cwd:root, timeout:40_000,
        env:{...env, LOCALAPPDATA:temp.path, APPDATA:temp.path, MAXFO_CLOUD_URL:app.url, npm_node_execpath:process.execPath}})
      page = await browser.firstWindow({timeout:35_000})
      await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, {timeout:25_000})
      const win = await browser.browserWindow(page)
      const title = await win.evaluate(window => window.getTitle())
      check(title.endsWith(new URL(app.url).host),'客户端没有连到本次临时服务')
      desktopWindows.set(page,win)
      await win.evaluate(window => window.webContents.setBackgroundThrottling(false))
    } else {
      app = await openApp({
        home:join(temp.path,'app'), connection:createCloud(db), webRoot:join(root,'dist'),
        requireModelSetup:true, managerReview:true, vaultKey:randomBytes(32).toString('base64'),
      })
      check(new URL(app.url).hostname === '127.0.0.1','本机测试服务未绑定回环地址')
      browser = await launch(chromium,temp.path)
      page = browser.pages()[0] ?? await browser.newPage()
    }
    page.setDefaultTimeout(15_000)
    try {
      await configure(page,electron ? undefined : app.url,item,step)
    } catch (error) {
      if (await heading(page,item.group).isVisible().catch(()=>false)) {
        await snapshot(page,folder,'setup-stopped').catch(() => {})
      }
      throw error
    }
    try {
      await userTurn(page,item,record,folder,step)
    } catch (error) {
      fail(error)
      await snapshot(page,folder,'stopped').catch(() => {})
      const tasks = await page.locator('.window button.task').allInnerTexts()
      json(join(folder,'stopped.json'),tasks.map(publicText))
    }
    if (record.sendAttempts) {
      step('核对系统好友中的工具安装记录和已安装列表')
      record.tools = await collectHistory(page,folder,record)
      if (record.verifiedAt && record.tools) {
        for (const name of item.requiredTools ?? []) {
          const { installations, installed } = record.tools
          check(installations.some(row => row.startsWith('安装并验证 ' + name + '\n已完成\n')), '缺少安装成功记录 ' + name)
          check(installed.some(row => row.startsWith(name + ' ') && row.split('\n')[1] === '已启用'), '工具未启用 ' + name)
        }
      }
    }
  } catch (error) {
    fail(error)
  } finally {
    const cleanup = []
    try { await browser?.close() } catch { cleanup.push('浏览器') }
    try { await app?.close() } catch { cleanup.push('本机服务') }
    try { db?.close() } catch { cleanup.push('临时数据库') }
    for (const [name,value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    try { temp?.remove() } catch { cleanup.push('临时目录') }
    if (cleanup.length) {
      record.cleanupFailed = cleanup
      fail(new CheckError('临时环境清理未完成'))
    }
    record.finishedAt = stamp()
    record.status = !record.failure && record.verifiedAt && record.tools ? '通过' : '未通过'
    save()
  }
  return record
}

async function live(cases,desktop) {
  check(process.platform === 'win32','本机 Codex 连接需要 Windows')
  check(existsSync(join(root,'dist','index.html')),'缺少 dist，请先执行 npm run build')
  const {chromium,_electron} = await import('playwright-core')
  const {openApp} = await import('../../src/host/main.ts')
  const {createCloud} = await import('../../src/cloud/index.ts')
  const {SqliteStore} = await import('../../src/kernel/store/index.ts')
  const base = join(root,'.cache','live-reports')
  mkdirSync(base,{recursive:true,mode:0o700})
  const folder = mkdtempSync(join(base,stamp().replace(/[:.]/g,'-')+'-'))
  console.log('本次记录',folder)
  const summary = {startedAt:stamp(),planned:cases.map(groupId),results:[]}
  const save = () => json(join(folder,'summary.json'),summary)
  save()
  for (const item of cases) {
    const record = await runCase(item,join(folder,groupId(item)),{chromium,electron:desktop && _electron,openApp,createCloud,SqliteStore})
    const {id,group,startedAt,finishedAt,status,sendAttempts,failure,verifiedAt} = record
    summary.results.push({id,group,startedAt,finishedAt,status,sendAttempts,failure,verifiedAt})
    save()
    console.log(groupId(item),group,status,failure?.reason ?? '')
    if (status !== '通过') process.exitCode = 1
    if (record.cleanupFailed) break
  }
  summary.finishedAt = stamp()
  save()
  console.log('记录已保存',folder)
}

if (import.meta.main) {
  const selection = options(process.argv.slice(2))
  console.log(usage)
  if (!selection) {
    console.error('参数无效，未启动实测。请用 --list 查看编号，实测必须同时提供 --live 和一个 --case。')
    process.exitCode = 2
  } else if (!selection.live) {
    for (const item of selection.cases) {
      console.log('\n--case=' + item.id, item.optional ? '扩展题' : '原题', item.group, item.assign ? '（点击指派小满）' : '')
      console.log(item.goal || '未填写群目标')
      console.log(item.prompt)
    }
  } else {
    try { await live(selection.cases,selection.desktop) }
    catch (error) {
      console.error('实测已停止',diagnostic(error))
      process.exitCode = 1
    }
  }
}
