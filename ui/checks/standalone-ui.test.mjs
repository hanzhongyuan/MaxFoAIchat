/** node --test ui/checks/standalone-ui.test.mjs — disposable local profiles and no calls to a real model. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { copyFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { openApp } from '../../src/host/main.ts'
import { initialState } from '../../src/host/config.ts'
import { modelRoles } from '../../src/shared/api.ts'
import { roleNames } from '../features/model-options.ts'
import { createUiTestDirectory } from './test-directory.mjs'

const entry = "import {createApp} from 'vue';import App from '/ui/App.vue';import '/ui/style.css';createApp(App).mount('#app')"
const html = '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/ui.css"><div id="app"></div><script type="module" src="/ui.js"></script>'
let browser, script, style
before(async () => {
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:'ui/public',logLevel:'error',
    plugins:[vue(),{name:'standalone-ui',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script = output.find(o=>o.type==='chunk').code
  style = output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath = process.env.MAXFO_TEST_BROWSER, errors = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({executablePath,channel,headless:true}); return }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())

const button = (scope,name) => scope.getByRole('button',{name,exact:true})
const dialog = page => page.locator('dialog[open]').last()
const unavailable = /账号与设备|登录|注册账号|找回密码|服务器|协作服务|添加好友|真人好友|创建真人群|新建私聊|搜索账号|跨账号/
async function localOnly(page) {
  assert.doesNotMatch(await page.locator('body').innerText(),unavailable)
  assert.equal(await page.getByRole('button',{name:unavailable}).count(),0)
  assert.equal(await button(page,'真人').count(),0)
}
async function start(t,{standalone=true,fixture,width=1120}={}) {
  const dir = createUiTestDirectory(t)
  writeFileSync(join(dir.path,'index.html'),html)
  writeFileSync(join(dir.path,'ui.js'),script)
  writeFileSync(join(dir.path,'ui.css'),style)
  for (const file of ['mark-48.png','mark-256.png']) copyFileSync(join(import.meta.dirname,'../public',file),join(dir.path,file))
  const secret = randomBytes(32).toString('base64')
  const app = await openApp({webRoot:dir.path,home:join(dir.path,'profile'),standalone,
    secret,vaultKey:randomBytes(32).toString('base64')})
  dir.defer(()=>app.close())
  const page = await browser.newPage({viewport:{width,height:780},locale:'zh-CN'})
  const errors = [], calls = []
  dir.defer(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.addInitScript(()=>{
    window.connections = []
    window.maxfoDesktop = {setConnection:online=>window.connections.push(online),getAutoStart:async()=>false}
  })
  await page.route('**/*',async route=>{
    const req = route.request()
    if (!req.url().startsWith(app.url+'/')) { errors.push('外部请求'); return route.abort() }
    const headers = {...req.headers(),'x-maxfo-secret':secret}
    if (req.url()===app.url+'/api') {
      const {action} = req.postDataJSON()
      calls.push(action)
      if (fixture) return route.fulfill({json:{data:fixture}})
      // Opening the connection form defaults to Codex. Never inspect the tester's installed client or cache.
      if (action==='model.codexStatus' || action==='codex.models') {
        const response = await route.fetch({headers,postData:{action:'state',input:{}}})
        const {data} = await response.json()
        return route.fulfill({json:{data,result:action==='model.codexStatus' ? 'missing' : {models:[]}}})
      }
      if (action==='model.test') { errors.push('不应触发模型请求'); return route.abort() }
    }
    return route.continue({headers})
  })
  await page.goto(app.url)
  return {page,calls}
}

test('单机版首次打开工作台，模型入口可选，个人设置和搜索不展示账号功能', async t=>{
  const {page,calls} = await start(t)
  const footer = page.locator('.list .footer')
  await footer.waitFor()
  assert.equal(await dialog(page).count(),0)
  await localOnly(page)
  await button(page,'系统好友').waitFor()
  for (const width of [1120,320]) {
    await page.setViewportSize({width,height:760})
    assert.match(await footer.innerText(),/设置 → 模型\s+当前为演示，可接入本机 Codex 或 API/)
    assert.equal(await footer.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true)
    await footer.click()
    await button(page,'添加模型').waitFor()
    await button(page,'返回聊天').click()
  }
  await page.setViewportSize({width:1120,height:780})
  await button(page,'个人设置').click()
  const notices = page.getByRole('switch',{name:'消息通知'})
  const initialNotices = await notices.isChecked()
  await notices.click()
  await button(page,'保存设置').click()
  await page.getByText('通用设置已保存',{exact:true}).waitFor()
  await page.reload()
  await button(page,'设置').click()
  assert.equal(await notices.isChecked(),!initialNotices)
  await localOnly(page)
  await button(page,'搜索设置').click()
  const search = page.getByLabel('查找设置项')
  for (const term of ['登录','账号','邀请','云端备份','备用设备']) {
    await search.fill(term)
    await dialog(page).getByText(/没有匹配的设置/).waitFor()
  }
  await search.fill('正式成果目录')
  await dialog(page).getByRole('button',{name:/正式成果目录/}).click()
  await page.locator('#mf-workspace').waitFor()
  await button(page,'个性化').click()
  await button(page,'工具与技能').click()
  await page.getByText('工具安装等待时间',{exact:true}).waitFor()
  assert.equal(await page.getByText('小群邀请等待时间',{exact:true}).count(),0)
  await button(page,'知识库').click()
  await page.getByText('添加第一份资料',{exact:true}).waitFor()
  assert.doesNotMatch(await page.locator('.mf-body').innerText(),/跨设备|其他设备/)
  await button(page,'成果备份').click()
  await page.getByText('暂无成果备份',{exact:true}).waitFor()
  assert.match(await page.locator('.mf-body').innerText(),/本机备份副本/)
  await button(page,'本机文件清单').click()
  await dialog(page).getByText('暂无可核对的文件记录。',{exact:true}).waitFor()
  assert.doesNotMatch(await dialog(page).innerText(),/原设备|换机/)
  await button(dialog(page),'关闭').click()
  await button(page,'岗位').click()
  await button(page,'工具管理员工作指令与记录').click()
  await button(page,'找工具 / 管理 MCP').waitFor()
  await button(page,'刷新调用历史').waitFor()
  assert.equal(await button(page,'参与使用改进').count(),0)
  await button(page,'工具目录').click()
  await page.getByRole('button',{name:/发送审批/}).click()
  await button(page,'切换模拟发件人 B').click()
  assert.doesNotMatch(await dialog(page).innerText(),/登录账号/)
  await button(dialog(page),'取消').click()
  await button(page,'返回聊天').click()
  await button(page,'系统好友').click()
  for (const name of Object.values(roleNames)) {
    await button(page.locator('.system-friends aside'),name).click()
    const detail = page.getByLabel(name+'岗位详情',{exact:true})
    await button(detail,'刷新调用历史').waitFor()
    assert.match(await detail.innerText(),/本机当前岗位/)
    assert.doesNotMatch(await detail.innerText(),/参与使用改进|当前账号|换机|服务器/)
  }
  await button(page,'通讯录').click()
  await page.getByLabel('搜索联系人').fill('未找到的名字')
  await page.getByText('没有匹配的联系人',{exact:true}).waitFor()
  await localOnly(page)
  await button(page,'待处理任务').click()
  await dialog(page).getByText('暂无待处理任务').waitFor()
  assert.doesNotMatch(await dialog(page).innerText(),/共享协作/)
  assert.deepEqual(await page.evaluate(()=>window.connections),[])
  assert.ok(!calls.some(a=>/login|logout|register|friend|reconnect|password|identity/i.test(a)))
})

test('单机欢迎页按需连接本机模型，空密钥保存自选岗位，重新打开后仍生效', async t=>{
  const {page,calls} = await start(t)
  const connect = button(page,'连接模型')
  await connect.waitFor()
  await localOnly(page)
  assert.ok(!calls.some(a=>a==='model.codexStatus' || a==='codex.models'))
  await connect.click()
  const form = dialog(page)
  await form.getByText('未找到受支持的 Codex',{exact:true}).waitFor()
  await button(form,'使用 API').click()
  const endpoint = 'http://127.0.0.1:11434/v1', name = 'local-ui-standalone'
  await form.getByLabel('接口地址',{exact:true}).fill(endpoint)
  await form.getByLabel('模型名称',{exact:true}).fill(name)
  const key = form.getByLabel('API Key',{exact:true})
  assert.equal(await key.inputValue(),'')
  assert.equal(await key.evaluate(el=>el.required),false)
  const check = id=>form.getByRole('checkbox',{name:roleNames[id],exact:true})
  for (const id of modelRoles) assert.ok(await check(id).isChecked(),id)
  await button(form,'基础岗位只选对话').click()
  await check('planning').check()
  await check('knowledge').check()
  const selected = ['chat','planning','knowledge']
  for (const id of modelRoles) assert.equal(await check(id).isChecked(),selected.includes(id))
  const saved = page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='model.configure')
  await button(form,'确认使用并保存').click()
  const response = await saved
  assert.equal(response.status(),200)
  const {input} = response.request().postDataJSON()
  assert.equal('apiKey' in input,false)
  assert.deepEqual(input.model.roles,selected)
  assert.equal(input.model.provider,'local')
  await form.waitFor({state:'hidden'})
  await page.locator('.list .footer').getByText(name,{exact:true}).waitFor()
  assert.equal(await connect.count(),0)
  // A new window session must read the saved roles from the same temporary profile.
  await page.context().clearCookies()
  await page.reload()
  await page.locator('.list .footer').getByText(name,{exact:true}).waitFor()
  await localOnly(page)
  await page.locator('.list .footer').click()
  const profile = page.locator('article.profile').filter({hasText:name})
  await profile.getByText(endpoint,{exact:true}).waitFor()
  assert.match(await profile.innerText(),/本机服务/)
  await button(page,'岗位').click()
  const route = id=>page.getByLabel(roleNames[id]+'模型',{exact:true})
  const chatId = await route('chat').inputValue()
  assert.ok(chatId)
  for (const id of modelRoles) assert.equal(await route(id).inputValue(),selected.includes(id)?chatId:'',id)
  assert.equal(calls.filter(a=>a==='model.configure').length,1)
})

test('单机版在真实本机数据中建立 AI 互聊、项目群、任务小群和增补 AI 成员',async t=>{
  const {page,calls} = await start(t)
  const openNew = async name=>{
    await button(page,'新建').click()
    const menu = page.locator('.menu')
    assert.deepEqual(await menu.locator('button').allInnerTexts(),['创建智能体','新建项目群','发起 AI 互聊'])
    await button(menu,name).click()
    await dialog(page).waitFor()
    await localOnly(page)
  }
  const heading = text=>page.locator('.heading h2').filter({hasText:text}).waitFor()
  for (const name of ['小满','小竹']) {
    await openNew('创建智能体')
    await dialog(page).getByPlaceholder('为智能体取个名字').fill(name)
    await dialog(page).getByPlaceholder('例如，产品分析师').fill('编审')
    await button(dialog(page),'创建').click()
    await heading(name)
  }
  await button(page,'通讯录').click()
  await page.locator('.directory').getByRole('button',{name:/小满/}).click()
  await button(page,'编辑智能体').waitFor()
  await button(page,'更换头像').click()
  await dialog(page).getByText(/头像仅保存在本机/).waitFor()
  await button(dialog(page),'取消').click()
  await localOnly(page)
  await button(page,'AI 互聊').click()
  await button(page.locator('.filters'),'添加 AI 好友').click()
  await dialog(page).locator('select').first().selectOption({index:1})
  await dialog(page).locator('select').last().selectOption({index:1})
  await button(dialog(page),'建立 AI 好友关系').click()
  await dialog(page).waitFor({state:'hidden'})
  await openNew('发起 AI 互聊')
  await dialog(page).locator('select').selectOption({index:1})
  await button(dialog(page),'进入会话').click()
  await heading(/小满.*小竹|小竹.*小满/)
  assert.doesNotMatch(await page.locator('.heading').innerText(),/双方授权/)
  const group = async name=>{
    await dialog(page).getByPlaceholder('输入群名称').fill(name)
    await localOnly(page)
    await dialog(page).getByRole('checkbox',{name:/小满/}).check()
    await dialog(page).getByRole('checkbox',{name:/允许加入者/}).check()
    await button(dialog(page),'创建').click()
    await heading(name)
  }
  await openNew('新建项目群')
  await group('本机编审组')
  await button(page,'新建任务小群').waitFor()
  assert.equal(await button(page,'单文件协作').count(),0)
  await button(page,'任务').click()
  await button(page,'周期任务').click()
  await dialog(page).getByText(/由本机派工/).waitFor()
  assert.doesNotMatch(await dialog(page).innerText(),/上线|其他设备/)
  await button(dialog(page),'关闭').click()
  await button(page,'整个项目的调度').click()
  await button(dialog(page),'申请暂停整个项目').waitFor()
  assert.doesNotMatch(await dialog(page).innerText(),/设备|移交/)
  await button(dialog(page),'关闭').click()
  assert.equal(await button(page,'外部代建').count(),0)
  await button(page,'会话信息').click()
  await button(page,'新建任务小群').click()
  await group('小组核验')
  await button(page,'小群').click()
  assert.equal(await button(page,'共享协作').count(),0)
  await button(page,'管理成员').click()
  const members = dialog(page).locator('select')
  await members.waitFor()
  assert.match(await members.innerText(),/AI · 小竹/)
  assert.doesNotMatch(await dialog(page).innerText(),/外部智能体|真人/)
  await members.selectOption({index:1})
  await dialog(page).getByRole('checkbox',{name:/同意向此成员披露/}).check()
  await button(dialog(page),'确认添加').click()
  await page.locator('.info').getByText(/小竹/).first().waitFor()
  await page.reload()
  await page.getByLabel('搜索会话').fill('小组核验')
  await page.locator('.list .item').filter({hasText:'小群 · 小组核验'}).click()
  await heading('小组核验')
  await button(page,'小群').click()
  await page.locator('.info .member').filter({hasText:'小竹'}).waitFor()
  await localOnly(page)
  assert.ok(calls.includes('agent.link') && calls.includes('group.member'))
  assert.ok(!calls.some(a=>/login|logout|register|searchFriend/i.test(a)))
})

test('本机档案缺失或锁定时只重试打开，避免误入登录和恢复页面',async t=>{
  const fixture = {standalone:true,mode:'embedded',online:false}
  const {page} = await start(t,{fixture})
  await button(page,'重试').waitFor()
  await localOnly(page)
  fixture.session = {accountId:'me',deviceId:'here',username:'我',locked:true}
  const refresh = page.waitForResponse(response=>response.url().endsWith('/api'))
  await button(page,'重试').click()
  await (await refresh).finished()
  await page.getByText('暂时无法打开本机工作台',{exact:true}).waitFor()
  await localOnly(page)
  assert.equal(await page.getByText(/恢复密钥/).count(),0)
})

test('单机标志覆盖遗留的引导和联网提示，通讯录与选择器只展示自己的智能体',async t=>{
  const fixture = {...initialState('embedded',true), online:false, realtimeDisconnected:true, modelSetupRequired:true,
    session:{accountId:'me',deviceId:'here',username:'本机用户'},
    settings:{model:{provider:'codex',model:'codex-default',effort:'default',roles:['chat']}},
    friends:[{accountId:'other',username:'远端好友'}],collaborations:[{id:'old',status:'pending'}],
    agents:[{id:'writer',ownerId:'me',name:'小满',role:'编审'},{id:'another',ownerId:'other',shared:true,name:'外部智能体',role:'编辑'}]}
  const {page} = await start(t,{fixture})
  await page.locator('.list .footer').getByText('本机 Codex',{exact:true}).waitFor()
  assert.equal(await page.locator('.offline-bar,.model-onboarding').count(),0)
  await button(page,'通讯录').click()
  await page.locator('.directory').getByRole('button',{name:/小满/}).waitFor()
  await localOnly(page)
  assert.doesNotMatch(await page.locator('.contacts').innerText(),/远端好友|外部智能体/)
  await button(page,'待处理任务').click()
  await dialog(page).getByText('暂无待处理任务').waitFor()
  assert.doesNotMatch(await dialog(page).innerText(),/共享协作/)
  await button(dialog(page),'关闭').click()
  await button(page,'群聊').click()
  await button(page.locator('.list'),'新建项目群').click()
  await dialog(page).getByRole('checkbox',{name:/小满/}).waitFor()
  assert.doesNotMatch(await dialog(page).innerText(),/远端好友|外部智能体|邀请真人/)
})

test('普通内嵌和远程模式仍有登录、注册和恢复入口',async t=>{
  for (const mode of ['embedded','remote']) {
    const {page} = await start(t,{standalone:false,fixture:mode==='remote'?{mode,online:true}:undefined})
    await button(page,'登录').waitFor()
    await button(page,'注册账号').waitFor()
    assert.match(await page.locator('body').innerText(),/忘记密码/)
    if (mode==='embedded') {
      await button(page,'注册账号').click()
      await page.getByRole('textbox',{name:'用户名'}).fill('本地回归')
      await page.locator('[name=password]').fill(randomBytes(12).toString('hex'))
      await button(page,'注册并登录').click()
      await button(page,'进入协作台').click()
      await button(page,'真人').waitFor()
      assert.equal(await button(page,'连接模型').count(),0)
      await button(page,'新建').click()
      await button(page.locator('.menu'),'创建真人群').waitFor()
      await page.keyboard.press('Escape')
      await button(page,'通讯录').click()
      await button(page,'添加好友').first().waitFor()
      await page.getByLabel('搜索联系人').fill('好友甲')
      await page.getByRole('button',{name:/搜索账号/}).waitFor()
      await button(page,'设置').click()
      await button(page,'退出登录').waitFor()
    }
  }
})
