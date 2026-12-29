/**
 * node --test ui/features/settings.test.mjs
 * No network, prebuilt app, paid model or logged-in browser required.
 * The only test bridge is bound to an isolated page and real temporary Session.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { addLocalProfile, profile, roleEffort, roleModel, saveRoles } from '../checks/model-settings.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { createCloud } from '../../src/cloud/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { allModelRoles, modelRoles, optionalModelRoles } from '../../src/shared/api.ts'
import { inheritedModelRoles } from '../../src/shared/model-catalog.ts'
import { coreAgents } from '../../src/shared/system-agents.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const entry = [
  "import { createApp, h, shallowRef } from 'vue'",
  "import Settings from '/ui/features/SettingsPanel.vue'",
  "import { isLocalInspection } from '/ui/host.ts'",
  "import TaskModel from '/ui/features/TaskModel.vue'",
  "import '/ui/style.css'",
  "const state = shallowRef()",
  "const command = async (action,input={}) => {",
  "  const reply = await window.dispatchToTestSession(action,input)",
  "  if (!isLocalInspection(action)) state.value = reply.data",
  "  return reply.result",
  "}",
  "const selected = shallowRef()",
  "window.refreshSettings = () => command('state')",
  "window.openTask = async key => { await command('state'); selected.value = key }",
  "command('state').then(()=>createApp({render(){",
  "  if (!selected.value) return h(Settings,{state:state.value,command})",
  "  const {conversationId,taskId} = selected.value",
  "  const task = state.value.projects.find(p=>p.conversationId===conversationId).tasks.find(t=>t.id===taskId)",
  "  return h(TaskModel,{state:state.value,command,task,conversationId,onClose:()=>selected.value=undefined})",
  "}}).mount('#app'))",
].join('\n')

async function bundle() {
  const output = await build({
    root, configFile: false, logLevel: 'error',
    plugins: [vue(), {
      name: 'isolated-settings-test',
      resolveId(id) { if (id === 'settings-spec') return id },
      load(id) { if (id === 'settings-spec') return entry },
    }],
    build: {
      write: false, cssCodeSplit: false,
      rollupOptions: { input: 'settings-spec', output: { inlineDynamicImports: true } },
    },
  })
  return {
    script: output.output.find(item => item.type === 'chunk').code,
    style: output.output.find(item => item.fileName.endsWith('.css')).source,
  }
}
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) {
    return chromium.launch({ headless: true, executablePath: process.env.MAXFO_TEST_BROWSER })
  }
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch {}
  }
  throw new Error('请安装 Chrome、Edge，或用 MAXFO_TEST_BROWSER 指定 Chromium 路径')
}

const button = (scope, name) => scope.getByRole('button', {name, exact:true})
let compiled
async function settingsPage(browser, command, errors) {
  compiled ??= bundle()
  const {script, style} = await compiled
  const page = await browser.newPage({viewport:{width:1120,height:770}})
  page.setDefaultTimeout(10_000)
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    if (route.request().url() === 'http://localhost/') {
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    }
    errors.push('unexpected outbound browser request')
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatchToTestSession', command)
  await page.addStyleTag({content:style})
  await page.addScriptTag({content:script,type:'module'})
  return page
}

test('通用设置保留系统实际开机状态、重试选择目录并沿用最新个性化选项', {timeout:90_000}, async t => {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  const cloud = createCloud(database, {files:{objectRoot:join(dir.path,'files')}})
  const session = new Session(installation(join(dir.path,'account'),'embedded'), cloud)
  let browser
  dir.defer(async () => {
    await browser?.close()
    await session.close()
    database.close()
  })
  await session.call('register',{username:'settingsDesktop',password:randomUUID()})
  const errors = []
  let submitted
  browser = await launch()
  const page = await settingsPage(browser, (action,input) => {
    if (action==='settings.save') submitted=input.settings
    return session.call(action,input)
  }, errors)
  await page.evaluate(path => {
    let startup = false
    let attempts = 0
    window.maxfoDesktop = {
      getAutoStart:async()=>startup,
      setAutoStart:async value=>{
        if (!value) throw new Error('模拟系统拒绝')
        startup=value
        return startup
      },
      chooseFolder:async()=>{
        if (!attempts++) throw new Error('模拟选择器失败')
        return path
      },
    }
  },dir.path)
  await button(page.locator('nav'),'通用设置').click()
  const toggle = page.getByLabel('开机自动启动')
  await toggle.click()
  await page.getByText('已开启开机启动',{exact:true}).waitFor()
  await toggle.click()
  await page.getByText(/需要安装版 Windows/).waitFor()
  assert.ok(await toggle.isChecked())
  assert.ok(await button(page,'保存设置').isDisabled())
  const browse = button(page,'选择目录')
  const warning = page.getByText(/无法打开目录选择器/)
  await browse.click()
  await warning.waitFor()
  await browse.click()
  await warning.waitFor({state:'hidden'})
  assert.equal(await page.getByLabel('正式成果目录',{exact:true}).inputValue(),dir.path)
  await page.getByLabel('工具重试次数').fill('6')
  const personal = {messageFontSize:18}
  await session.call('settings.customize',{expected:{},customization:personal})
  await page.evaluate(()=>window.refreshSettings())
  assert.ok(await button(page,'保存设置').isEnabled())
  // Another window can save after this form's last refresh.
  const latest = {...personal,showMessageTime:false}
  await session.call('settings.customize',{expected:personal,customization:latest})
  await button(page,'保存设置').click()
  await page.getByText('通用设置已保存',{exact:true}).waitFor()
  assert.equal(Object.hasOwn(submitted,'customization'),false)
  assert.equal(submitted.retryCount,6)
  assert.deepEqual((await session.call('state',{})).data.settings.customization,latest)
  assert.deepEqual(errors,[])
})

test('提示词设置 · 离线可在可信设备编辑和恢复，授权到期后入口禁用', {timeout:90_000}, async t => {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  const cloud = createCloud(database)
  let online = true
  const session = new Session(installation(join(dir.path,'account'),'embedded'), {
    ...cloud, async call(...args) {
      if (!online) throw new Error('CLOUD_UNAVAILABLE')
      return cloud.call(...args)
    },
  })
  let browser
  dir.defer(async () => {
    await browser?.close()
    await session.close()
    database.close()
  })
  await session.call('register',{username:'offlinePrompts',password:randomUUID()})
  online = false
  await session.call('records.list',{})
  const errors = []
  let expired = false
  browser = await launch()
  const page = await settingsPage(browser, async (action,input) => {
    const response = await session.call(action,input)
    if (expired) response.data.canAskOffline = false
    return response
  }, errors)
  await button(page.locator('nav'),'提示词').click()
  await page.getByText(/当前离线，可查看和编辑本机提示词/).waitFor()
  const edit = button(page,'编辑人格与语气')
  const history = button(page,'人格与语气历史版本')
  const dialog = page.locator('dialog[open]')
  await edit.click()
  await dialog.locator('textarea').fill('先给出结论。')
  await button(dialog,'保存新版').click()
  await dialog.waitFor({state:'hidden'})
  await history.click()
  assert.equal(await dialog.getByLabel('版本正文').inputValue(),'先给出结论。')
  await dialog.getByLabel('选择提示词版本').selectOption('1')
  await button(dialog,'恢复为新版').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal((await session.call('state',{})).data.prompts.find(item=>item.id==='persona').version,3)
  expired = true
  await page.evaluate(()=>window.refreshSettings())
  await page.getByText(/本机离线授权不可用/).waitFor()
  assert.ok(await edit.isDisabled() && await history.isDisabled())
  assert.deepEqual(errors,[])
})

test('设置组件联通两台临时设备，验证历史解锁、撤销、岗位、记忆、知识、工具和筛选导出', {timeout:120_000}, async t => {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  const cloud = createCloud(database, {files:{objectRoot:join(dir.path,'files')}})
  const session = new Session(installation(join(dir.path,'account'),'embedded'), cloud)
  const other = new Session(installation(join(dir.path,'other-device'),'embedded'), cloud)
  let browser
  dir.defer(async () => {
    await browser?.close()
    await other.close()
    await session.close()
    database.close()
  })
  const owner = {username:'settingsUser', password:randomUUID()}
  await session.call('register',owner)
  await session.call('logout',{})
  const pending = await other.call('login',owner)
  assert.equal(pending.data.session.locked,true)
  const challenge = (await other.call('device.challenge',{})).result.challenge
  assert.ok(challenge)
  await session.call('login',owner)
  const created = await session.call('agent.create',{requestId:randomUUID(),name:'小程',role:'写作'})
  const actorId = created.data.agents[0].id
  const errors = []
  const calls = []
  browser = await launch()
  const page = await settingsPage(browser, (action,input) => {
    calls.push(action)
    return session.call(action,input)
  }, errors)
  // Read only the blob prepared by the UI. Do not write test data to the user's Downloads directory.
  await page.evaluate(() => {
    const original = URL.createObjectURL.bind(URL)
    const files = new Map()
    URL.createObjectURL = file => {
      const url = original(file)
      files.set(url, file)
      return url
    }
    HTMLAnchorElement.prototype.click = async function () {
      window.output = {name:this.download, body:await files.get(this.href).text()}
    }
  })
  const dialog = page.locator('dialog[open]')
  const hit = name => button(page,name).click()
  const pane = name => button(page.locator('nav'),name).click()
  const see = text => page.getByText(text,{exact:true}).first().waitFor()
  const close = () => dialog.waitFor({state:'hidden'})
  const state = async () => (await session.call('state',{})).data

  await see(owner.username)
  assert.equal((await state()).devices.find(row => row.id === pending.data.session.deviceId).canVerify,true)
  await hit('认可')
  await dialog.getByLabel('新设备核验码').fill(challenge)
  await button(dialog,'认可设备').click()
  await close()
  await see('已发送加密密钥，等待新设备完成解锁')
  assert.equal((await state()).devices.find(row => row.id === pending.data.session.deviceId).trusted,false)
  assert.equal((await state()).devices.find(row => row.id === pending.data.session.deviceId).canVerify,false)
  assert.equal(await button(page,'认可').count(),0)
  await hit('生成恢复码')
  await button(dialog,'生成账号恢复码').click()
  assert.ok((await dialog.locator('textarea').inputValue()).length >= 24)
  await hit('已保存，关闭')
  assert.equal(await page.locator('textarea').count(),0)

  await pane('通用设置')
  const offset = page.getByLabel('经验推荐参数 K', {exact:true})
  const ranking = page.locator('summary').filter({hasText:'经验推荐排序'})
  await ranking.waitFor()
  assert.ok(await offset.isHidden())
  await ranking.click()
  assert.equal(await offset.inputValue(),'2')
  await page.getByText('成功 / (成功 + 2 × 失败 + K)',{exact:false}).waitFor()
  for (const invalid of ['-1','']) {
    await offset.fill(invalid)
    assert.ok(await button(page,'保存设置').isDisabled())
    assert.equal(await offset.getAttribute('aria-invalid'),'true')
  }
  await offset.fill('0.5')
  await page.getByLabel('工具重试次数').fill('4')
  await hit('保存设置')
  await see('通用设置已保存')
  assert.equal((await state()).settings.retryCount,4)
  assert.equal((await state()).settings.recommendationOffset,0.5)

  await pane('岗位')
  await roleModel(page,'任务规划').selectOption('')
  await hit('保存岗位')
  await button(dialog,'取消').click()
  assert.ok((await state()).settings.model.roles.includes('planning'))
  await saveRoles(page)
  assert.ok(!(await state()).settings.model.roles.includes('planning'))

  await page.setViewportSize({width:320,height:720})
  await pane('通用设置')
  await ranking.click()
  assert.equal(await page.locator('.mf-content').evaluate(node => node.scrollWidth > node.clientWidth),false)
  assert.equal(await offset.inputValue(),'0.5')
  await offset.fill('0')
  await hit('保存设置')
  await see('通用设置已保存')
  assert.equal((await state()).settings.recommendationOffset,0)
  await page.getByLabel('工具重试次数').fill('5')
  await hit('恢复默认值 2')
  assert.equal(await offset.inputValue(),'2')
  assert.equal((await state()).settings.recommendationOffset,0)
  await hit('保存设置')
  await see('通用设置已保存')
  assert.equal((await state()).settings.recommendationOffset,2)
  assert.equal((await state()).settings.retryCount,5)

  await page.setViewportSize({width:1120,height:770})
  await pane('长期记忆')
  await hit('新增记忆')
  await dialog.locator('textarea').fill('月报需要说明统计口径')
  await button(dialog,'取消').click()
  assert.equal((await state()).memories.length,0)
  await hit('新增记忆')
  await dialog.locator('textarea').fill('月报单位用元')
  await hit('确认生效')
  await see('月报单位用元')
  await hit('编辑')
  await dialog.locator('textarea').fill('月报单位改为万元')
  await hit('确认生效')
  await see('月报单位改为万元')
  await hit('修订记录')
  await dialog.getByText('月报单位用元',{exact:true}).waitFor()
  await dialog.getByText('月报单位改为万元',{exact:true}).waitFor()
  await hit('完成')
  await hit('删除')
  await hit('确认删除')
  await close()
  assert.equal((await state()).memories.length,0)

  await pane('知识库')
  await hit('添加资料')
  await dialog.locator('input[type=file]').setInputFiles({
    name:'填报规范.md', mimeType:'text/markdown',buffer:Buffer.from('# 取值\n本月销售额以万元为单位。\n# 页脚\n注明日期。'),
  })
  await hit('加入知识库')
  await see('填报规范.md')
  await page.getByLabel('检索知识').fill('销售额')
  await hit('检索')
  await page.locator('.mf-text').filter({hasText:'销售额'}).first().waitFor()
  await hit('返回资料列表')
  await hit('移除')
  await hit('确认移除')
  await close()
  assert.equal((await state()).knowledge.length,0)

  await pane('提示词')
  const originalFramework = (await state()).prompts.find(item => item.id === 'framework')
  await hit('编辑框架指令')
  const trial = dialog.getByRole('checkbox')
  assert.ok(await trial.isChecked() && await trial.isDisabled())
  await dialog.locator('textarea').fill('请按回执确认交付状态。')
  await hit('试跑并保存')
  await see('试跑通过 · 模拟回执')
  assert.ok((await state()).prompts.find(item => item.id === 'framework').version > 1)
  await hit('框架指令历史版本')
  const restore = button(dialog,'试跑并恢复为新版')
  assert.ok(await restore.isDisabled())
  assert.ok(await trial.isChecked() && await trial.isDisabled())
  await dialog.getByLabel('选择提示词版本').selectOption(String(originalFramework.version))
  assert.equal(await dialog.getByLabel('版本正文').inputValue(), originalFramework.text)
  await restore.click()
  await close()
  const restoredFramework = (await state()).prompts.find(item => item.id === 'framework')
  assert.equal(restoredFramework.text, originalFramework.text)
  assert.equal(restoredFramework.version, originalFramework.version + 2)
  await hit('编辑专项提炼')
  await dialog.locator('textarea').fill('{{role}} 留意表格单位。')
  await hit('保存新版')
  await close()
  await hit('专项提炼历史版本')
  assert.equal(await dialog.getByLabel('版本正文').inputValue(), '{{role}} 留意表格单位。')
  await dialog.getByLabel('选择提示词版本').selectOption('1')
  await hit('恢复为新版')
  await close()
  assert.equal((await state()).prompts.find(item => item.id === 'special').version, 3)

  await pane('工具目录')
  assert.ok(!calls.some(name => name.startsWith('mcp.')))
  await page.locator('details summary').click()
  await hit('新增服务')
  await dialog.getByLabel('服务标识').fill('reports')
  await dialog.getByLabel('服务声明名称').fill('test-only')
  await dialog.getByLabel('本机端口').fill('1023')
  await dialog.locator('textarea').fill('list_reports\nread_reports')
  await dialog.getByRole('checkbox').first().check()
  await dialog.getByRole('checkbox').last().check()
  assert.ok(await button(dialog,'保存服务').isDisabled())
  await dialog.getByLabel('本机端口').fill('12345')
  assert.ok(!await dialog.getByRole('checkbox').last().isChecked())
  await dialog.getByRole('checkbox').last().check()
  await hit('保存服务')
  await close()
  const stored = (await session.call('mcp.list',{})).result
  assert.equal(stored[0].url,'http://127.0.0.1:12345/mcp')
  assert.deepEqual(stored[0].actors,[actorId])
  assert.deepEqual(stored[0].tools,['list_reports','read_reports'])
  assert.ok(!calls.includes('mcp.refresh'))
  await hit('移除')
  await hit('确认移除')
  await close()
  assert.deepEqual((await session.call('mcp.list',{})).result,[])

  await pane('工作记录')
  await page.getByLabel('筛选工作记录').fill('保存记忆')
  await hit('导出 CSV')
  await page.waitForFunction(() => window.output !== undefined)
  const csv = await page.evaluate(() => window.output)
  assert.match(csv.name,/\.csv$/)
  assert.match(csv.body,/保存记忆/)
  assert.doesNotMatch(csv.body,/改为万元|填报规范|删除记忆/)

  // Prepare a paused step using the demo provider. Never run work against the local endpoint.
  const chat = await session.call('create',{kind:'project',title:'月报',goal:'整理月报',agentIds:[actorId],requestId:randomUUID()})
  const conversationId = chat.data.activeId
  await session.call('project.plan',{conversationId,requestId:randomUUID(),steps:[
    {id:'first',title:'整理报告',assigneeId:actorId},
    {id:'second',title:'核对报告',assigneeId:actorId,dependsOn:['first']},
  ]})
  const tasks = async () => (await state()).projects.find(p => p.conversationId === conversationId).tasks
  const deadline = Date.now()+10_000
  while ((await tasks())[0].status !== 'submitted' && Date.now()<deadline) await delay(45)
  assert.equal((await tasks())[0].status,'submitted')
  const key = {conversationId,taskId:'second'}
  await session.call('project.pause',{...key,requestId:randomUUID()})
  assert.equal((await tasks())[1].status,'paused')

  const first = (await tasks())[0]
  const target = {conversationId,taskId:first.id,version:first.version}
  await session.call('project.accept',{...target,requestId:randomUUID()})
  await session.call('project.deliver',{...target,filename:'月报.md',backup:true,requestId:randomUUID()})
  await pane('成果备份')
  await see('月报.md')
  await hit('下载副本')
  await page.waitForFunction(() => window.output?.name === '月报.md')
  assert.equal(await page.evaluate(() => window.output.body),first.text)

  await page.setViewportSize({width:390,height:720})
  await pane('模型')
  await hit('添加模型')
  await button(dialog,'本机服务').click()
  await dialog.getByLabel('模型名称',{exact:true}).fill('local-chat')
  await dialog.getByRole('combobox',{name:'默认推理强度',exact:true}).selectOption('medium')
  await dialog.getByLabel('接口地址',{exact:true}).fill('https://example.invalid/v1')
  assert.ok(await button(dialog,'保存模型').isDisabled())
  await dialog.getByLabel('接口地址',{exact:true}).fill('http://127.0.0.1:11434/v1')
  assert.equal(await dialog.evaluate(node => node.scrollWidth > node.clientWidth),false)
  await button(dialog,'保存模型').click()
  await close()
  await addLocalProfile(page,'http://127.0.0.1:11435/v1','local-reader')
  assert.equal((await state()).settings.model.provider,'demo')
  assert.equal(await page.locator('.mf-content').evaluate(node => node.scrollWidth > node.clientWidth),false)
  await pane('岗位')
  await roleModel(page,'日常对话').selectOption({label:'local-chat'})
  await roleModel(page,'知识精读').selectOption({label:'local-reader'})
  await roleEffort(page,'知识精读').selectOption('high')
  assert.equal(await page.locator('.mf-content').evaluate(node => node.scrollWidth > node.clientWidth),false)
  await hit('保存岗位')
  await dialog.getByText(/local-reader/).first().waitFor()
  await hit('确认保存')
  await close()
  const config = (await state()).settings.model
  assert.equal(config.model,'local-chat')
  assert.equal(config.effort,'medium')
  assert.deepEqual(config.overrides.knowledge,{model:'local-reader',effort:'high'})
  assert.equal(config.routes.knowledge.endpoint,'http://127.0.0.1:11435/v1')
  await page.evaluate(key => window.openTask(key),key)
  await page.getByLabel('任务模型',{exact:true}).fill('local-review')
  await page.getByLabel('任务推理强度',{exact:true}).selectOption('low')
  assert.ok(await button(page,'仅修改当前任务').isDisabled())
  await page.getByRole('checkbox').last().check()
  await hit('仅修改当前任务')
  await see(owner.username)
  assert.equal((await tasks())[0].modelOverride,undefined)
  assert.equal((await tasks())[1].status,'paused')
  assert.deepEqual((await tasks())[1].modelOverride,{model:'local-review',effort:'low'})
  assert.deepEqual((await state()).settings.model,config)
  await page.evaluate(key => window.openTask(key),key)
  await page.getByRole('checkbox').first().check()
  await page.getByRole('checkbox').last().check()
  await hit('仅修改当前任务')
  await see(owner.username)
  assert.equal((await tasks())[1].modelOverride,undefined)
  assert.equal((await tasks())[1].status,'paused')
  assert.equal((await other.call('state',{})).data.session.locked,false)
  await pane('账号与设备')
  await hit('撤销')
  await button(dialog,'撤销设备').click()
  await close()
  assert.equal((await state()).devices.find(row => row.id === pending.data.session.deviceId).revoked,true)
  await hit('退出登录')
  await button(dialog,'退出登录').click()
  await page.locator('.mf-settings').waitFor({state:'hidden'})
  assert.equal((await state()).session,undefined)
  assert.deepEqual(errors,[])
})

test('云端账号 · 两个模型共用接口，分岗、编辑、通用设置与重登均保留各自凭据', {timeout:90_000}, async t => {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  dir.defer(() => database.close())
  const config = installation(dir.path,'remote',randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  const owner = {username:'岗位测试',password:randomUUID()}
  const endpoint = 'https://models.example.invalid/account/v1'
  const keys = [randomUUID(),randomUUID()]
  const source = '我喜欢简洁的月报'
  const errors = [], calls = []
  config.modelPort = {fetch: async (url,init) => {
    const {model,reasoning_effort} = JSON.parse(init.body)
    const key = keys.findIndex(k => new Headers(init.headers).get('authorization')==='Bearer '+k)
    calls.push([String(url),key,model,reasoning_effort])
    const content = model==='writer' ? '收到' :
      JSON.stringify({claims:[{quote:source,topic:'月报',kind:'preference'}]})
    return Response.json({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
  }}
  const session = new Session(config,createCloud(database))
  dir.defer(() => session.close())
  async function call(action,input={}) {
    const response = await session.call(action,input)
    assert.ok(!keys.some(key => JSON.stringify(response).includes(key)), '模型密钥不应进入返回状态')
    return response
  }
  await call('register',owner)
  await call('model.configure',{model:{provider:'api',model:'writer',endpoint,effort:'medium',roles:['chat']},apiKey:keys[0]})
  const browser = await launch()
  dir.defer(() => browser.close())
  const page = await settingsPage(browser,call,errors)
  const dialog = page.locator('dialog[open]')
  const hit = name => button(page,name).click()
  const close = () => dialog.waitFor({state:'hidden'})
  const field = label => dialog.getByLabel(label,{exact:true})
  await hit('模型')
  await profile(page,'writer').waitFor()
  assert.ok(await button(profile(page,'writer'),'删除').isDisabled())
  await hit('添加模型')
  await field('显示名称').fill('归纳助手')
  await field('模型名称').fill('reader')
  await field('接口地址').fill(endpoint)
  await field('API Key').fill(keys[1])
  await field('接口地址').fill('https://other.example.invalid/v1')
  assert.ok(!(await field('API Key').inputValue()))
  assert.ok(await button(dialog,'保存模型').isDisabled())
  await field('接口地址').fill(endpoint)
  await field('API Key').fill(keys[1])
  await hit('保存模型')
  await close()
  const reader = profile(page,'归纳助手')
  await reader.getByText('暂未分配',{exact:true}).waitFor()
  assert.deepEqual((await call('state')).data.settings.model.roles,['chat'])
  await hit('分配岗位')
  await hit('全部使用对话模型')
  assert.ok(await roleModel(page,'任务审查').inputValue())
  await hit('还原')
  assert.equal(await roleModel(page,'任务审查').inputValue(),'')
  await roleModel(page,'记忆分析').selectOption({label:'归纳助手'})
  await roleEffort(page,'记忆分析').selectOption('high')
  await saveRoles(page)
  await hit('管理模型')
  assert.ok(await button(reader,'删除').isDisabled())
  await button(reader,'编辑').click()
  assert.ok(!(await field('API Key').inputValue()))
  await field('模型名称').fill('reader-v2')
  await hit('保存模型')
  await dialog.getByText(/记忆分析/).first().waitFor()
  assert.equal((await call('state')).data.settings.model.overrides.memory.model,'reader')
  await hit('确认保存')
  await close()
  await addLocalProfile(page,'http://localhost:11435/v1','临时备用')
  const temporary = profile(page,'临时备用')
  await button(temporary,'删除').click()
  await hit('确认删除')
  await close()
  assert.equal(await temporary.count(),0)
  const catalog = (await call('state')).data.modelCatalog
  assert.equal(catalog.profiles.length,2)
  await hit('通用设置')
  await page.getByLabel('工具重试次数').fill('4')
  await hit('保存设置')
  await page.getByText('通用设置已保存').waitFor()
  assert.deepEqual((await call('state')).data.modelCatalog,catalog)
  await page.close()
  assert.deepEqual(errors,[])
  assert.deepEqual(calls,[])
  await call('logout')
  const {data} = await call('login',owner)
  assert.ok(!data.modelSetupRequired)
  assert.deepEqual(data.modelCatalog,catalog)
  const {data:{activeId:conversationId}} = await call('agent.create',{requestId:randomUUID(),name:'小程',role:'写作'})
  await call('send',{conversationId,requestId:randomUUID(),text:source})
  const deadline = Date.now()+10_000
  let messages
  do {
    await delay(35)
    messages = (await call('state')).data.messages
  } while (!messages.some(m=>m.agentId && m.text==='收到') && Date.now()<deadline)
  assert.ok(messages.some(m=>m.agentId && m.text==='收到'))
  await call('memory.extract',{conversationId,scopeId:data.session.accountId,messageId:messages.find(m=>m.text===source).id})
  const path = endpoint+'/chat/completions'
  assert.deepEqual(calls,[[path,0,'writer','medium'],[path,1,'reader-v2','high'],[path,1,'reader-v2','high']])
})

test('系统好友按需展示指令，管理员、经验整理和工具管理员可单独选模型、调强度和恢复继承', {timeout:90_000}, async t => {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  const session = new Session(installation(join(dir.path,'roles'),'embedded'),createCloud(database))
  let browser
  dir.defer(async () => { await browser?.close(); await session.close(); database.close() })
  const owner = {username:'角色配置测试', password:randomUUID()}
  const call = (action,input={}) => session.call(action,input)
  const catalog = async () => (await call('state')).data.modelCatalog
  await call('register',owner)
  await call('model.configure',{model:{provider:'local',endpoint:'http://127.0.0.1:11434/v1',model:'writer',effort:'medium',
    roles:[...modelRoles],overrides:{planning:{model:'planner',effort:'high'},memory:{model:'writer',effort:'low'}}}})
  const previous = (await catalog()).assignments
  const errors = [], history = []
  browser = await launch()
  const page = await settingsPage(browser, (action,input) => {
    if (action === 'system.history') history.push(input.role)
    return call(action,input)
  }, errors)
  const hit = name => button(page,name).click()
  const manager = coreAgents.manager.name, experience = coreAgents.experience.name, tools = coreAgents.tools.name
  const selected = picker => picker.locator('option:checked').innerText()
  await hit('模型')
  await profile(page,'writer').getByText(tools,{exact:true}).waitFor()
  await addLocalProfile(page,'http://localhost:11435/v1','独立模型')
  await addLocalProfile(page,'http://localhost:11436/v1','工具专用')
  await hit('分配岗位')
  assert.equal(await page.getByRole('combobox').count(),allModelRoles.length*2)
  for (const id of allModelRoles) {
    const name = coreAgents[id].name
    await button(page,name+'工作指令与记录').waitFor()
    await roleModel(page,name).waitFor()
    await roleEffort(page,name).waitFor()
  }
  assert.deepEqual(history,[])
  assert.match(await selected(roleModel(page,manager)),/沿用日常对话.*writer/)
  assert.match(await selected(roleModel(page,tools)),/沿用日常对话.*writer/)
  assert.match(await selected(roleEffort(page,tools)),/中/)
  assert.match(await selected(roleModel(page,experience)),/沿用任务规划.*planner/)
  assert.match(await selected(roleEffort(page,experience)),/高/)
  await roleEffort(page,manager).selectOption('high')
  assert.equal(await roleModel(page,manager).inputValue(),previous.chat.profileId)
  assert.equal(await roleEffort(page,'日常对话').inputValue(),'')
  await roleModel(page,experience).selectOption({label:'独立模型'})
  await roleEffort(page,experience).selectOption('low')
  await hit(manager+'工作指令与记录')
  await hit('编辑工作指令')
  const dialog = page.locator('dialog[open]')
  const instruction = '答复进度时先说明待办，再给出已确认的交付记录。'
  await dialog.getByLabel('工作指令',{exact:true}).fill(instruction)
  await button(dialog,'保存指令').click()
  await page.getByText(instruction,{exact:true}).waitFor()
  assert.deepEqual(history,['manager'])
  assert.equal(await roleEffort(page,manager).inputValue(),'high')
  assert.equal(await roleEffort(page,experience).inputValue(),'low')
  assert.deepEqual((await catalog()).assignments,previous)
  await page.setViewportSize({width:320,height:720})
  assert.ok(await page.locator('.mf-content').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await page.setViewportSize({width:1120,height:770})
  await hit(manager+'工作指令与记录')
  await hit('保存岗位')
  assert.equal(await dialog.locator('.mf-row').count(),allModelRoles.length)
  await button(dialog,'确认保存').click()
  await dialog.waitFor({state:'hidden'})
  const applied = await catalog()
  const direct = applied.profiles.find(p=>p.name==='独立模型')
  const finder = applied.profiles.find(p=>p.name==='工具专用')
  assert.deepEqual(applied.assignments,{...previous,manager:{profileId:previous.chat.profileId,effort:'high'},
    experience:{profileId:direct.id,effort:'low'}})
  await roleModel(page,tools).selectOption(finder.id)
  await roleEffort(page,tools).selectOption('medium')
  await hit(tools+'工作指令与记录')
  await button(page,'找工具 / 管理 MCP').waitFor()
  await hit('编辑工作指令')
  const toolInstruction = '优先查找已经授权的工具，推荐新增工具前先列出所需权限。'
  await dialog.getByLabel('工作指令',{exact:true}).fill(toolInstruction)
  await button(dialog,'保存指令').click()
  await page.getByText(toolInstruction,{exact:true}).waitFor()
  assert.deepEqual(history,['manager','tools'])
  await hit(tools+'工作指令与记录')
  await saveRoles(page)
  assert.deepEqual((await catalog()).assignments,{...applied.assignments,tools:{profileId:finder.id,effort:'medium'}})
  await hit('基础岗位使用对话模型')
  assert.equal(await roleModel(page,experience).inputValue(),direct.id)
  assert.equal(await roleEffort(page,manager).inputValue(),'high')
  assert.equal(await roleModel(page,tools).inputValue(),finder.id)
  assert.equal(await roleEffort(page,tools).inputValue(),'medium')
  await hit('还原')
  await hit('管理模型')
  const used = profile(page,'独立模型')
  await used.getByText(experience,{exact:true}).waitFor()
  assert.ok(await button(used,'删除').isDisabled())
  const toolProfile = profile(page,'工具专用')
  await toolProfile.getByText(tools,{exact:true}).waitFor()
  assert.ok(await button(toolProfile,'删除').isDisabled())
  await hit('分配岗位')
  for (const id of optionalModelRoles) await roleModel(page,coreAgents[id].name).selectOption('')
  await hit('保存岗位')
  for (const id of optionalModelRoles) {
    const row = dialog.locator('.mf-row').filter({has:page.getByText(coreAgents[id].name,{exact:true})})
    await row.getByText('沿用'+coreAgents[inheritedModelRoles[id]].name,{exact:true}).waitFor()
  }
  await button(dialog,'确认保存').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual((await catalog()).assignments,previous)
  await roleModel(page,'任务规划').selectOption('')
  assert.match(await selected(roleModel(page,experience)),/未启用/)
  assert.ok(await roleEffort(page,experience).isDisabled())
  await roleModel(page,experience).selectOption(direct.id)
  await roleModel(page,tools).selectOption(finder.id)
  await roleEffort(page,tools).selectOption('low')
  await saveRoles(page)
  await page.close()
  await call('logout')
  await call('login',owner)
  const restored = (await catalog()).assignments
  assert.equal(restored.experience.profileId,direct.id)
  assert.deepEqual(restored.tools,{profileId:finder.id,effort:'low'})
  assert.equal(restored.manager,undefined)
  assert.equal(restored.planning,undefined)
  assert.equal((await call('system.history',{role:'manager'})).result.profile.instructions,instruction)
  assert.equal((await call('system.history',{role:'tools'})).result.profile.instructions,toolInstruction)
  assert.deepEqual(errors,[])
})
