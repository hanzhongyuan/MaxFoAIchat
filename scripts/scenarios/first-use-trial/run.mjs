// From the repository root, with Node 24 and the installed dependencies:
// node scripts/scenarios/first-use-trial/run.mjs
// Mirrors ui/checks/browser.test.mjs. Its private harness fixes dist and .cache,
// so use the same host and browser with fresh directories under artifacts here.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { openApp } from '../../../src/host/main.ts'

const root = resolve(import.meta.dirname, '../../..')
const archive = join(root, 'artifacts', 'first-use-trial')
await mkdir(archive, { recursive: true })
assert.equal(await realpath(archive), archive)
// Preserve the first run, including its waiting screenshot and timing evidence.
const output = await mkdtemp(join(archive, 'replay-'))
export { output }
assert.equal(await realpath(output), output)
const tmp = await mkdtemp(join(output, 't-'))
const home = join(tmp, 'home')
const webRoot = join(tmp, 'ui')
const shots = join(output, 'screens')
const readDoc = name => readFile(join(root, name), 'utf8').then(text => text.replaceAll('\r\n', '\n'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const btn = (scope, name) => scope.getByRole('button', { name, exact: true })
const click = (scope, name) => btn(scope, name).click()
const visible = locator => locator.waitFor({ state: 'visible' })
const present = (scope, text) => visible(scope.getByText(text, { exact:true }))
// Simulate one complete paste in the empty composer without accessing the OS clipboard.
async function paste(editor, text) {
  await editor.evaluate((field, value) => {
    if (field.value) throw new Error('输入框应为空')
    field.focus()
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain',value)
    const options = { bubbles:true, cancelable:true }
    if (!field.dispatchEvent(new ClipboardEvent('paste',{...options,clipboardData}))) return
    const change = { ...options, inputType:'insertFromPaste', data:value }
    if (!field.dispatchEvent(new InputEvent('beforeinput',change))) return
    field.setRangeText(value,0,0,'end')
    field.dispatchEvent(new InputEvent('input',change))
  }, text)
  assert.equal(await editor.inputValue(),text)
}
const evidence = { started: new Date().toISOString(), node: process.version, steps: [], blocked: [], errors: [] }
let app, browser, page, stage = '构建'
const step = name => { stage = name; console.log(name) }
const record = (name, result) => evidence.steps.push({ name, result })
async function shot(name) {
  assert.equal(await page.locator('.secret, .mf-secret, input[type=password]:not(:placeholder-shown)').count(), 0)
  await page.mouse.move(1, 1)
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: join(shots, name + '.png'), animations: 'disabled' })
}
async function launch() {
  const args = ['--disable-background-networking', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  const opts = { headless: true, args, downloadsPath: tmp }
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ ...opts, executablePath: process.env.MAXFO_TEST_BROWSER })
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ ...opts, channel }) }
    catch (error) { errors.push(error.message.slice(0, 240)) }
  }
  throw new Error(errors.join('\n'))
}

async function run() {
  const guide = await readDoc('docs/quickstart.md')
  const readme = await readDoc('README.md')
  const request = guide.match(/^> (请写一份活动简报。.*)$/mu)?.[1]
  const report = guide.match(/`{3}markdown\n([\s\S]+?)\n`{3}/u)?.[1]
  assert.ok(request && report, '快速入门样例已变，需重新核对流程')
  assert.match(readme, /6 个日常岗位和 5 个项目审查岗位/u)
  assert.ok(report.includes('未到 ' + (12-9) + ' 人') && report.includes('到场率为 ' + (9/12*100) + '%'))
  evidence.docs = { readmeSha256:sha(readme), quickstartSha256:sha(guide) }
  evidence.hostSourceSha256 = sha(await readFile(join(root,'ui','host.ts')))
  await mkdir(shots, { recursive: true })
  assert.equal(await realpath(shots), shots)
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp
  await build({ ...config, root:join(root,'ui'), configFile:false, cacheDir:join(tmp,'cache'),
    build:{ ...config.build, outDir:webRoot, emptyOutDir:false }, logLevel:'error' })
  assert.equal(sha(await readFile(join(root,'ui','host.ts'))),evidence.hostSourceSha256)
  evidence.buildIndexSha256 = sha(await readFile(join(webRoot,'index.html')))
  globalThis.fetch = async () => { evidence.blocked.push('host fetch'); throw new Error('本次限内嵌演示') }
  app = await openApp({ home, webRoot, port:0 })
  assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/u)
  step('本机启动')
  browser = await launch()
  evidence.browser = browser.version()
  evidence.viewport = { width:1380, height:840 }
  const context = await browser.newContext({ viewport:evidence.viewport, locale:'zh-CN', serviceWorkers:'block', acceptDownloads:true })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === app.url || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
    evidence.blocked.push('browser request')
    return route.abort()
  })
  await context.routeWebSocket('**/*', socket => { evidence.blocked.push('WebSocket'); return socket.close() })
  page = await context.newPage()
  page.setDefaultTimeout(26_000)
  const refreshes = []
  let registered
  page.on('response', r => {
    if (!r.url().endsWith('/api')) return
    const action = r.request().postDataJSON().action
    if (action === 'state') refreshes.push(Date.now())
    if (action === 'register' && r.ok()) registered = Date.now()
  })
  page.on('pageerror', e => evidence.errors.push(e.name))
  page.on('response', r => { if (!r.ok() && r.url().endsWith('/api')) evidence.errors.push(r.status()) })
  const dialog = page.locator('dialog[open]').last()
  const editor = page.getByLabel('输入消息', { exact:true })
  const card = page.locator('button.task').filter({ hasText:request })
  const preview = dialog.getByLabel('候选稿正文')
  async function checkReport() {
    const [heading, body] = report.split('\n\n')
    assert.equal(await preview.getByRole('heading',{level:1}).innerText(),heading.slice(2))
    assert.equal(await preview.locator('p').innerText(),body)
  }
  const projectLine = page.locator('.window .heading .line')
  const checkSummary = async (pending,latest) => {
    await present(projectLine,'待处理 ' + pending)
    await present(projectLine,'进行中 0')
    await present(projectLine,'最新交付 ' + latest)
  }
  const username = '简报试用员'
  const password = randomUUID()
  const file = '活动简报.md'
  const group = '简报练习'
  const selectNew = async title => {
    await click(page, '新建')
    await click(page.locator('.menu'), title)
    await visible(dialog)
  }
  const opened = Date.now()
  await page.goto(app.url)
  await present(page,'本机协作服务')
  await shot('01-login')
  step('注册')
  await click(page,'注册账号')
  await shot('02-register')
  await page.getByRole('textbox',{name:'用户名'}).fill(username)
  await page.locator('[name=password]').fill(password)
  await click(page,'注册并登录')
  await present(dialog,'账号恢复码')
  await present(dialog,'历史恢复密钥')
  assert.equal(await dialog.locator('.secret code').count(),2)
  await click(dialog,'进入协作台')
  await present(page,'欢迎使用 MaxFoAIchat')
  await shot('03-welcome')
  record(stage,'已核对本机服务和两项恢复提示，未留存密码或恢复信息。')

  step('岗位模板')
  await selectNew('创建智能体')
  const template = dialog.getByRole('combobox',{name:/岗位模板/u})
  const labels = await template.locator('option').allTextContents()
  assert.equal(labels.length,12)
  assert.equal(labels[0],'自定义')
  assert.equal(await template.inputValue(),'')
  await template.selectOption({ label:'小满 · 通用助手' })
  await present(dialog,'离线演示模型')
  assert.equal(await dialog.getByRole('checkbox',{name:'允许真人好友查看名片'}).isChecked(),false)
  await shot('04-agent')
  await click(dialog,'创建')
  await present(page.locator('.heading h2'),'小满')
  record(stage,labels)

  step('补充检查 · 私聊字数统计')
  const sample = '活动简报'
  await editor.fill('统计字数：' + sample)
  const sent = Date.now()
  await click(page,'发送')
  const answer = '【本机统计】共 ' + Array.from(sample).length + ' 个字符，1 行，UTF-8 占 ' + Buffer.byteLength(sample) + ' 字节。'
  const reply = page.locator('article:not(.mine)').getByText(answer, {exact:true})
  const pending = await reply.waitFor({timeout:4500}).then(()=>false,()=>true)
  if (pending) await shot('05-pending')
  else await rm(join(shots,'05-pending.png'),{force:true})
  await visible(reply)
  const replyMs = Date.now()-sent
  await shot('05-count')
  assert.ok(registered && registered < sent)
  record(stage,{sample,answer,replyMs,pendingAt4500ms:pending,refreshMsFromOpen:refreshes.map(time=>time-opened),
    registerToSendMs:sent-registered,firstStateAfterRegisterMs:refreshes.find(time=>time>registered)-registered})
  console.log('首条回复可见',replyMs,'ms')

  step('新建项目群')
  await click(page,'群聊')
  await selectNew('新建项目群')
  await dialog.getByLabel('群名称').fill(group)
  await dialog.getByRole('checkbox',{name:/小满/u}).check()
  assert.ok(await btn(dialog,'创建').isDisabled())
  await dialog.getByRole('checkbox',{name:/允许加入者/u}).check()
  await shot('06-project')
  await click(dialog,'创建')
  await present(page.locator('.heading h2'),group)
  await visible(btn(page,'指派'))
  await present(page.locator('.info'),'AI 管理员')
  await checkSummary(0,'暂无')
  await shot('07-group')
  record(stage,'仅选择小满，勾选群记忆说明后建群。')
  step('点名派工')
  await paste(editor,'@小满 ' + request)
  await visible(btn(page,'发送'))
  assert.equal(await btn(page,'发送并派工').count(),0)
  await shot('08-mention')
  await editor.fill('')
  await click(page,'指派')
  await page.locator('.popover.people').getByRole('button',{name:/小满/u}).click()
  await paste(editor,request)
  await visible(btn(page,'发送并派工'))
  await shot('09-assign')
  const dispatched = Date.now()
  await click(page,'发送并派工')
  await click(page,'任务')
  await present(card,'待验收')
  await checkSummary(1,'暂无')
  assert.equal(await page.locator('button.task').count(),1)
  const taskMs = Date.now()-dispatched
  await shot('10-task')
  await card.click()
  await visible(preview)
  const candidate = await preview.textContent()
  assert.ok(candidate.includes('本地演示候选稿') && candidate.includes(request))
  await shot('11-candidate')
  record(stage,{request,candidate,taskMs})

  step('修订和验收')
  await click(dialog,'修订')
  await dialog.getByLabel('新版本正文').fill(report)
  assert.equal(await dialog.getByRole('checkbox',{name:/原做法有误/u}).isChecked(),false)
  await shot('12-revise')
  await click(dialog,'保存修订稿')
  await visible(preview)
  await checkReport()
  await click(dialog,'验收通过')
  await present(dialog,'已验收')
  await shot('13-accepted')
  await click(dialog,'正式交付')
  const folder = (await dialog.getByText(/^写入目录 · /u).innerText()).slice('写入目录 · '.length)
  assert.ok(resolve(folder).startsWith(home + sep))
  assert.equal(await realpath(folder),folder)
  assert.deepEqual(await readdir(folder),[])
  record(stage,'验收后正式成果目录为空。')
  step('正式交付')
  const initialName = await dialog.getByLabel('新文件名').inputValue()
  await shot('14-before-rename')
  await dialog.getByLabel('新文件名').fill(file)
  assert.equal(await dialog.getByRole('checkbox',{name:/同时单独备份/u}).isChecked(),false)
  await shot('14-confirm')
  await click(dialog,'确认写入')
  await present(dialog,'已交付')
  const bytes = await readFile(join(folder,file))
  assert.deepEqual(bytes,Buffer.from(report))
  await shot('15-delivered')
  await writeFile(join(output,file),bytes)
  await dialog.getByText('关闭',{exact:true}).click()
  await checkSummary(0,file)
  if (await btn(page,'关闭提示').isVisible()) await click(page,'关闭提示')
  await shot('15-summary')
  record(stage,{initialName,file,bytes:bytes.length,sha256:sha(bytes)})

  step('退出后重新登录找回')
  await click(page,'设置')
  await click(page,'通用设置')
  assert.equal(await page.getByLabel('正式成果目录',{exact:true}).inputValue(),folder)
  await shot('16-folder')
  await click(page,'成果备份')
  await present(page,'暂无成果备份')
  await click(page.getByRole('navigation',{name:'设置分类'}),'账号与设备')
  await click(page,'退出登录')
  await click(dialog,'退出登录')
  await visible(btn(page,'登录'))
  await page.locator('[name=username]').fill(username)
  await page.locator('[name=password]').fill(password)
  await click(page,'登录')
  await click(page,'群聊')
  await page.locator('.list .item').filter({hasText:group}).click()
  await present(page.locator('.heading h2'),group)
  await click(page,'任务')
  await present(card,'已交付')
  await card.click()
  await visible(dialog.getByText(/^正式文件 · .*活动简报\.md$/u))
  await checkReport()
  await shot('17-reopen')
  record(stage,'通用设置目录与写入目录一致，未备份时列表为空，重新登录能找回正式文件名及正文。')

  step('单独备份和下载')
  await click(dialog,'单独备份')
  await click(dialog,'确认备份')
  await present(dialog,'备份已核验')
  await shot('18-backed-up')
  await dialog.getByText('关闭',{exact:true}).click()
  await click(page,'设置')
  await click(page,'成果备份')
  await visible(btn(page,'下载副本'))
  await shot('19-download')
  const [download] = await Promise.all([page.waitForEvent('download'),click(page,'下载副本')])
  assert.equal(download.suggestedFilename(),file)
  const copy = await readFile(await download.path())
  assert.deepEqual(copy,bytes)
  assert.deepEqual(await readFile(join(folder,file)),bytes)
  record(stage,{file,bytes:copy.length,sha256:sha(copy)})

  step('补充检查 · 通过发布计划做本机统计')
  await click(page,'群聊')
  await page.locator('.list .item').filter({hasText:group}).click()
  await present(page.locator('.heading h2'),group)
  await click(page,'任务')
  await click(page,'发布计划')
  const title = '统计字数：' + sample
  await dialog.getByLabel('任务 1 的工作要求').fill(title)
  await shot('20-plan')
  await click(dialog,'发布计划')
  const stats = page.locator('button.task').filter({hasText:title})
  await present(stats,'待验收')
  await present(card,'已交付')
  await checkSummary(1,file)
  await shot('21-plan-tasks')
  await stats.click()
  await visible(preview)
  assert.equal(await preview.textContent(),answer)
  await shot('22-plan-count')
  record(stage,{title,answer})
  assert.deepEqual(evidence.blocked,[])
  assert.deepEqual(evidence.errors,[])
}
try {
  await run()
  await rm(join(shots,'failure.png'),{force:true})
  evidence.status = 'passed'
} catch (error) {
  evidence.status = 'failed'
  evidence.stoppedAt = stage
  if (page && !['注册','本机启动'].includes(stage)) await shot('failure').catch(()=>{})
  console.error(error)
  process.exitCode = 1
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      await app?.close()
    } finally {
      assert.equal(dirname(tmp),output)
      assert.equal(await realpath(tmp),tmp)
      await rm(tmp,{recursive:true,maxRetries:5,retryDelay:250})
      evidence.finished = new Date().toISOString()
      await writeFile(join(output,'checks.json'),JSON.stringify(evidence,null,2) + '\n')
      console.log(evidence.status, output)
    }
  }
}
