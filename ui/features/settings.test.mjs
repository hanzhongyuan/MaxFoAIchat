/**
 * node --test ui/features/settings.test.mjs
 * No network, prebuilt app, paid model or logged-in browser required.
 * The only test bridge is bound to an isolated page and real temporary Session.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { createCloud } from '../../src/cloud/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const entry = [
  "import { createApp, h, shallowRef } from 'vue'",
  "import Settings from '/ui/features/SettingsPanel.vue'",
  "import TaskModel from '/ui/features/TaskModel.vue'",
  "import '/ui/style.css'",
  "const state = shallowRef()",
  "const command = async (action,input={}) => {",
  "  const reply = await window.dispatchToTestSession(action,input)",
  "  state.value = reply.data",
  "  return reply.result",
  "}",
  "const selected = shallowRef()",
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
  const {script, style} = await bundle()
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
  const page = await browser.newPage({viewport:{width:1120,height:770}})
  page.setDefaultTimeout(8_000)
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    if (route.request().url() === 'http://localhost/') {
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    }
    errors.push('unexpected outbound browser request')
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatchToTestSession',async (action,input) => {
    calls.push(action)
    return session.call(action,input)
  })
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
  await page.addStyleTag({content:style})
  await page.addScriptTag({content:script,type:'module'})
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

  await pane('模型与岗位')
  await page.getByLabel('任务规划',{exact:true}).uncheck()
  await hit('保存模型设置')
  await button(dialog,'取消').click()
  assert.ok((await state()).settings.model.roles.includes('planning'))
  await hit('保存模型设置')
  await hit('确认保存')
  await close()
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
  await hit('编辑框架指令')
  const trial = dialog.getByRole('checkbox')
  assert.ok(await trial.isChecked() && await trial.isDisabled())
  await dialog.locator('textarea').fill('请按回执确认交付状态。')
  await hit('试跑并保存')
  await see('试跑通过 · 模拟回执')
  assert.ok((await state()).prompts.find(item => item.id === 'framework').version > 1)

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
  await pane('模型与岗位')
  await page.getByText('本机模型',{exact:true}).click()
  await page.getByLabel('默认模型',{exact:true}).fill('local-chat')
  await page.getByLabel('推理强度',{exact:true}).selectOption('medium')
  await page.getByLabel('本机服务地址',{exact:true}).fill('https://example.invalid/v1')
  assert.ok(await button(page,'保存模型设置').isDisabled())
  await page.getByLabel('本机服务地址',{exact:true}).fill('http://127.0.0.1:11434/v1')
  await page.locator('.mf-block').filter({hasText:'知识精读'}).getByText('单独设置').click()
  await page.getByLabel('知识精读模型',{exact:true}).fill('local-reader')
  await page.getByLabel('知识精读推理强度',{exact:true}).selectOption('high')
  assert.equal(await page.locator('.mf-content').evaluate(node => node.scrollWidth > node.clientWidth),false)
  await hit('保存模型设置')
  await dialog.getByText('local-reader',{exact:true}).waitFor()
  await hit('确认保存')
  await close()
  const config = (await state()).settings.model
  assert.equal(config.model,'local-chat')
  assert.equal(config.effort,'medium')
  assert.deepEqual(config.overrides.knowledge,{model:'local-reader',effort:'high'})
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
