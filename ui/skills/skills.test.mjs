/** node --test ui/skills/skills.test.mjs · real settings UI, embedded Session and isolated model transport. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCloud } from '../../src/cloud/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { featuredSkills } from '../../src/shared/featured-skills.ts'

const root = fileURLToPath(new URL('../../',import.meta.url))
const entry = `
  import { createApp, shallowRef, h } from 'vue'
  import Settings from '/ui/features/SettingsPanel.vue'
  import '/ui/style.css'
  const state = shallowRef()
  const command = async (action,input = {}) => {
    const response = await window.dispatchToSession(action,input)
    state.value = response.data
    return response.result
  }
  window.refreshSkills = () => command('state')
  window.refreshSkills().then(() =>
    createApp({ render:() => h(Settings,{ state:state.value,command,initialSection:'skills' }) }).mount('#app'))
`
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或指定 MAXFO_TEST_BROWSER')
}

async function setup(t, discover, provider) {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  const cloud = createCloud(database,{files:{objectRoot:join(dir.path,'files')}})
  const config = installation(join(dir.path,'account'),'embedded')
  const requests = []
  // Only the model transport is simulated. The trial evaluator checks the hidden expectation.
  config.modelPort = { fetch:async (url,init) => {
    const input = JSON.parse(init.body)
    requests.push({url:String(url),input})
    if (provider) return provider(input,init.signal,requests.length)
    const raw = input.messages.at(-1).content.split(',')
    const content = [...new Set(raw.filter((v,i) => raw.indexOf(v) !== i))].join(',') || '无'
    const frame = { id:randomUUID(), choices:[{index:0,delta:{content},finish_reason:'stop'}] }
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}})
  } }
  const session = new Session(config,cloud)
  let browser
  dir.defer(async () => {
    await browser?.close()
    await session.close()
    database.close()
  })
  const invoke = (action,input={}) => session.call(action,input)
  const account = await invoke('register',{username:'skillTester',password:randomUUID()})
  const {output} = await build({
    root,configFile:false,logLevel:'error',
    plugins:[vue(),{name:'skills-test',resolveId(id){if (id==='skills-spec') return id},
      load(id){if (id==='skills-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'skills-spec',output:{inlineDynamicImports:true}}},
  })
  browser = await launch()
  const page = await browser.newPage({viewport:{width:1120,height:770}})
  const errors = []
  const actions = []
  const featured = []
  page.setDefaultTimeout(8_000)
  page.on('pageerror',e => errors.push(e.message))
  await page.route('**/*',route => {
    if (route.request().url() === 'http://localhost/') {
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    }
    errors.push('unexpected browser request')
    return route.abort()
  })
  await page.goto('http://localhost/')
  let dropSave = true
  await page.exposeFunction('dispatchToSession',async(action,input) => {
    if (action.startsWith('featured.')) {
      if (discover) return {data:(await invoke('state')).data,result:await discover(action,input)}
      if (!provider) throw new Error('未请求公开目录')
      featured.push({action,input})
    }
    if (action.startsWith('skill.')) actions.push({action,input})
    let response
    try { response = await invoke(action,input) }
    catch (e) { errors.push(action + ' ' + e.message); throw e }
    // Lose one reply after the real write. Resubmission must reuse the ID and preserve form contents.
    if (action === 'skill.save' && dropSave) {
      dropSave = false
      throw new Error('测试回执丢失')
    }
    return response
  })
  await page.addStyleTag({content:output.find(file=>file.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(file=>file.type==='chunk').code})
  t.after(() => assert.deepEqual(errors,[]))
  return {page,invoke,requests,actions,featured,self:account.data.session.accountId}
}

test('技能库按范围保存草稿，验证试跑、回退、清理、复制和归档', {timeout:90_000}, async t => {
  const {page,invoke,requests,actions,self} = await setup(t)
  const dialog = page.locator('dialog[open]')
  const button = (name,where=page) => where.getByRole('button',{name,exact:true})
  const hit = (name,where=page) => button(name,where).click()
  const see = text => page.getByText(text,{exact:true}).first().waitFor()
  const field = label => dialog.getByLabel(label,{exact:true})
  const submit = async name => {
    await hit(name,dialog)
    await dialog.waitFor({state:'hidden'})
  }
  const refresh = () => page.evaluate(() => window.refreshSkills())
  const state = async () => (await invoke('state')).data
  const skills = async () => (await state()).skills
  const fits = async (where=page.locator('.mf-content')) =>
    assert.equal(await where.evaluate(node => node.scrollWidth > node.clientWidth),false)
  await see('先创建一个智能体')
  assert.ok(await button('新建技能').isDisabled())
  const created = await invoke('agent.create',{name:'小程',role:'审核',requestId:randomUUID()})
  const agent = created.data.agents.find(a => a.name === '小程')
  const project = await invoke('create',{kind:'project',title:'年报核对',agentIds:[agent.id],requestId:randomUUID()})
  await refresh()
  await hit('新建技能')
  assert.ok(await button('保存草稿',dialog).isDisabled())
  assert.equal(await field('智能体').inputValue(),agent.id)
  assert.equal(await field('使用范围').inputValue(),self)
  assert.deepEqual(await field('使用范围').locator('option').allTextContents(),['个人','年报核对'])
  await field('技能名称').fill('核对重复编号')
  await field('适用场景').fill('合并记录时检查重复编号')
  await field('操作步骤').fill('按逗号分隔，列出重复编号。每个编号只输出一次。')
  await field('试跑输入').fill('A1,B2,B2,C3')
  await field('预期输出').fill('B2')
  await hit('保存草稿',dialog)
  await dialog.getByText(/测试回执丢失/).waitFor()
  assert.equal(await field('预期输出').inputValue(),'B2')
  assert.equal((await skills()).length,1)
  await submit('保存草稿')
  assert.equal((await skills()).length,1)
  await see('请在设置中为经验整理选择可用模型，或沿用规划模型')
  assert.equal(await button('试跑并启用').count(),0)
  assert.equal(requests.length,0)
  const [first] = await skills()
  assert.deepEqual([first.agentId,first.scopeId,first.status],[agent.id,self,'待试跑'])
  assert.ok(!('sample' in first) && !('instructions' in first))
  const settings = (await state()).settings
  settings.model.provider = 'local'
  settings.model.model = 'isolated-trial'
  await invoke('settings.save',{settings})
  await refresh()
  await see('技能或模型设置已更新，请重新加载后继续。')
  await hit('重新加载')
  await hit('试跑并启用')
  await dialog.getByText(/后续任务可使用 v1/).waitFor()
  await dialog.getByText(/经验整理模型“isolated-trial”/).waitFor()
  await submit('取消')
  assert.equal(requests.length,0)
  await hit('试跑并启用')
  await submit('确认试跑')
  await see('试跑通过，已启用 v1')
  assert.equal((await skills())[0].activeRevision,1)
  await hit('返回技能库')
  const search = page.getByLabel('查找技能')
  await search.fill('不存在的技能')
  await see('没有匹配的技能')
  await search.fill('核对重复编号')
  await hit('检索')
  await see('检索结果 · 1')
  await hit('查看核对重复编号 v1')
  await see('操作步骤')
  assert.deepEqual(actions.filter(row => ['skill.search','skill.get'].includes(row.action)).map(row => row.action),
    ['skill.get','skill.search','skill.get'])
  await hit('起草新版')
  assert.ok(await button('保存草稿',dialog).isDisabled())
  await field('预期输出').fill('错误的预期')
  await submit('保存草稿')
  await hit('试跑并启用')
  await submit('确认试跑')
  await see('未通过')
  const [failed] = await skills()
  assert.deepEqual([failed.revision,failed.status,failed.activeRevision],[2,'试跑未通过',1])
  assert.equal(await button('试跑并启用').count(),0)
  await page.setViewportSize({width:390,height:720})
  await fits()
  await hit('起草新版')
  await fits(dialog)
  await field('操作步骤').fill('按逗号分隔，重复项按原顺序各输出一次，缺项输出无。')
  await field('预期输出').fill('B2')
  await submit('保存草稿')
  await hit('试跑并启用')
  await submit('确认试跑')
  await see('试跑通过，已启用 v3')
  await fits()
  assert.equal(await button('清理 v1').count(),0)
  await hit('清理 v2')
  await dialog.getByText(/永久删除 v2/).waitFor()
  await submit('取消')
  await hit('清理 v2')
  await submit('确认清理')
  await see('已清理')
  assert.equal(await button('查看 v2').count(),0)
  await hit('查看 v1')
  await see('按逗号分隔，列出重复编号。每个编号只输出一次。')
  assert.equal(await button('起草新版').count(),0)
  await hit('回退到 v1')
  await dialog.getByText(/后续任务将改用 v1/).waitFor()
  await submit('确认切换')
  await see('已切换到 v1')
  const [selected] = await skills()
  assert.deepEqual([selected.revision,selected.activeRevision],[3,1])
  await hit('复制技能')
  await submit('创建副本')
  await see('已创建独立副本，请核对后试跑')
  const copy = (await skills()).find(item => item.source === 'copy')
  assert.ok(copy && copy.id !== first.id && !copy.activeRevision)
  await hit('归档技能')
  await dialog.getByText(/所有版本/).waitFor()
  await submit('确认归档')
  await hit('返回技能库')
  await page.getByLabel('技能状态').selectOption({label:'已归档'})
  await fits()
  assert.equal(await page.locator('.skill-summary').count(),1)
  await page.locator('.skill-summary').click()
  await hit('恢复技能')
  await submit('确认恢复')
  assert.ok((await skills()).every(item => !item.archived))
  await hit('返回技能库')
  await page.getByLabel('技能状态').selectOption({label:'已启用'})
  assert.equal(await page.locator('.skill-summary').count(),1)
  await see('选用 v1')
  await hit('查看核对重复编号 v3')
  await hit('起草新版')
  await field('技能名称').fill('不能覆盖已改动的技能')
  // A dedicated experience model must be shown and used even with planning disabled.
  settings.model.roles = ['chat','experience']
  settings.model.overrides = {experience:{model:'isolated-experience',effort:'high'}}
  await invoke('settings.save',{settings})
  await refresh()
  await dialog.getByText(/技能已更新/).waitFor()
  assert.ok(await button('保存草稿',dialog).isDisabled())
  await submit('取消')
  await hit('重新加载')
  await hit('试跑并启用')
  await dialog.getByText(/新修订/).waitFor()
  await dialog.getByText(/经验整理模型“isolated-experience”/).waitFor()
  await submit('确认试跑')
  await see('试跑通过，已启用 v4')
  assert.equal((await skills()).find(row => row.id === first.id).activeRevision,4)
  await hit('返回技能库')
  await hit('新建技能')
  await field('使用范围').selectOption({label:'年报核对'})
  await field('技能名称').fill('项目编号检查')
  await field('适用场景').fill('仅供年报项目使用')
  await field('操作步骤').fill('列出年报中重复的项目编号。')
  await field('试跑输入').fill('P1,P2,P1')
  await field('预期输出').fill('P1')
  await submit('保存草稿')
  assert.equal((await skills()).find(row => row.name === '项目编号检查').scopeId,project.data.activeId)
  await see('P1,P2,P1')
  await hit('工具目录')
  assert.equal(await button('新建技能').count(),0)
  assert.equal(await page.getByText('P1,P2,P1',{exact:true}).count(),0)
  await hit('技能库')
  await hit('查看项目编号检查 v1')
  await hit('起草新版')
  await invoke('logout')
  await invoke('register',{username:'secondAccount',password:randomUUID()})
  await refresh()
  await dialog.waitFor({state:'hidden'})
  await hit('技能库')
  await see('先创建一个智能体')
  assert.deepEqual(await skills(),[])
  assert.equal(await page.getByText('P1,P2,P1',{exact:true}).count(),0)
  assert.equal(requests.length,4)
  for (const [i,{url,input}] of requests.entries()) {
    assert.equal(url,'http://127.0.0.1:11434/v1/chat/completions')
    assert.equal(input.model,i === 3 ? 'isolated-experience' : 'isolated-trial')
    assert.equal(input.messages.at(-1).content,'A1,B2,B2,C3')
    assert.ok(!JSON.stringify(input).includes('错误的预期'))
  }
  const mutations = actions.filter(item => !['skill.get','skill.search'].includes(item.action))
  assert.ok(mutations.every(item => item.input.requestId))
  assert.deepEqual(mutations[0],mutations[1])
  assert.equal(new Set(mutations.map(item => item.input.requestId)).size,mutations.length - 1)
})

test('精选和公开技能只导入文字，用户确认后保存，检索和试跑均需主动触发', {timeout:90_000}, async t => {
  const source = 'sample/skills'
  const query = '清洗排班'
  const item = {id:'sample-clean',name:query,description:'排班表清洗步骤',source,
    version:'8'.repeat(40),url:'https://skills.invalid/clean'}
  const body = '<img src="https://skills.invalid/picture">\n[说明](https://skills.invalid)\n' + '长'.repeat(4100) + '文末'
  const calls = []
  const {page,invoke,actions,requests} = await setup(t,(action,input) => {
    calls.push({action,input})
    if (action === 'featured.read') return {...item,body,dependencies:['scripts/clean.py'],license:'示例许可'}
    if (calls.length === 2) return {items:[],sources:[],unavailable:[source],cached:false,more:false}
    return {items:[item],sources:[source],unavailable:['another/source'],cached:true,more:true}
  })
  const dialog = page.locator('dialog[open]')
  const button = (name,view=page) => view.getByRole('button',{name,exact:true})
  const hit = (name,view=page) => button(name,view).click()
  const field = label => dialog.getByLabel(label,{exact:true})
  const search = page.getByLabel('查找技能')
  const template = featuredSkills.find(item => item.keywords.includes('会议'))
  const card = page.getByRole('article').filter({hasText:template.name})
  const skills = async () => (await invoke('state')).data.skills
  const fits = async view => assert.ok(await view.evaluate(el => el.scrollWidth <= el.clientWidth))
  await button('我的技能').waitFor()
  assert.equal(await button('我的技能').getAttribute('aria-pressed'),'true')
  await search.fill('周报')
  await hit('检索')
  await page.getByRole('article').filter({hasText:'周报'}).first().waitFor()
  assert.equal(await button('精选').getAttribute('aria-pressed'),'true')
  await hit('我的技能')
  await search.fill('会议')
  await search.press('Enter')
  await hit('预览',card)
  await dialog.getByText(template.expected,{exact:true}).waitFor()
  assert.ok(await button('选用',dialog).isDisabled())
  await hit('取消',dialog)
  const agent = await invoke('agent.create',{name:'小程',role:'审核',requestId:randomUUID()})
  await page.evaluate(() => window.refreshSkills())
  await hit('我的技能')
  await search.fill(query)
  await page.getByText('没有匹配的技能',{exact:true}).waitFor()
  assert.deepEqual(calls,[])
  await hit('检索')
  await button('查看说明').waitFor()
  assert.deepEqual(calls,[{action:'featured.search',input:{query}}])
  assert.equal(await search.inputValue(),query)
  await page.getByText('缓存',{exact:true}).waitFor()
  await page.getByText(/暂不可用 another\/source/).waitFor()
  await hit('刷新目录')
  await hit('重试')
  assert.deepEqual(calls.slice(1),Array(2).fill({action:'featured.search',input:{query,refresh:true}}))
  await page.setViewportSize({width:390,height:720})
  await hit('查看说明')
  await dialog.getByText(/依赖 scripts\/clean.py/).waitFor()
  assert.deepEqual(calls.at(-1),{action:'featured.read',input:{id:item.id,version:item.version}})
  assert.equal(await dialog.locator('img, a, script, iframe').count(),0)
  assert.equal(await field('技能说明').textContent(),body)
  assert.ok(await button('用规划模型整理草稿',dialog).isDisabled())
  await fits(dialog)
  await hit('选用',dialog)
  assert.equal(await field('操作步骤').inputValue(),body)
  assert.equal(await field('智能体').inputValue(),agent.data.agents.find(a => a.name === '小程').id)
  assert.equal(await field('试跑输入').inputValue(),'')
  assert.equal(await field('预期输出').inputValue(),'')
  await field('试跑输入').fill('A1,B2,B2')
  await field('预期输出').fill('B2')
  await field('我已核对说明和依赖').check()
  await dialog.getByText(/编辑到 4000 字以内/).waitFor()
  assert.ok(await button('保存草稿',dialog).isDisabled())
  await field('我已核对说明和依赖').uncheck()
  await field('操作步骤').fill('按逗号拆分，输出重复的编号。')
  assert.ok(await button('保存草稿',dialog).isDisabled())
  await field('我已核对说明和依赖').check()
  await fits(dialog)
  assert.deepEqual(await skills(),[])
  await hit('保存草稿',dialog)
  await dialog.getByText(/测试回执丢失/).waitFor()
  await hit('保存草稿',dialog)
  await hit('返回技能库')
  assert.deepEqual((await skills()).map(s => [s.name,s.status]),[[query,'待试跑']])
  const writes = actions.filter(row => row.action === 'skill.save')
  assert.deepEqual(writes[0],writes[1])
  assert.deepEqual(Object.keys(writes[0].input).sort(),
    ['agentId','description','expected','instructions','name','requestId','sample','scopeId'])
  await search.fill(query)
  await hit('检索')
  await page.getByText('检索结果 · 1').waitFor()
  await hit('精选')
  await search.fill(template.name)
  await hit('预览',card)
  await hit('选用',dialog)
  assert.equal(await field('操作步骤').inputValue(),template.instructions)
  assert.equal(await field('试跑输入').inputValue(),template.sample)
  assert.equal(await field('预期输出').inputValue(),template.expected)
  await hit('保存草稿',dialog)
  await page.getByText(/参考 MaxFoAIchat 精选/).waitFor()
  await hit('返回技能库')
  assert.equal((await skills()).length,2)
  assert.equal(calls.length,4)
  await hit('联网查找')
  await button('查看说明').waitFor()
  assert.deepEqual(calls.at(-1),{action:'featured.search',input:{query:''}})
  await fits(page.locator('.mf-content'))
  await search.fill('切换检索词')
  await page.getByText(/回车或点击/).waitFor()
  assert.equal(calls.length,5)
  await hit('精选')
  await button('继续联网查找').waitFor()
  assert.equal(calls.length,5)
  await search.press('Enter')
  await button('查看说明').waitFor()
  assert.deepEqual(calls.at(-1),{action:'featured.search',input:{query:'切换检索词'}})
  assert.equal(calls.length,6)
  assert.equal(requests.length,0)
})

test('仅在用户授权规划岗位并点击后整理公开说明，支持停止、失败后手动编辑和核对样例', {timeout:90_000}, async t => {
  // Exercise the real directory reader, adaptation job, cancellation and receipt handling.
  // Only GitHub's fixed public HTTP responses and the planning model are simulated here.
  const item = {id:'anthropic/docx',version:'b'.repeat(40),body:'待核对的公开说明'}
  const bytes = Buffer.from(item.body)
  const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
  const api = 'https://api.github.com/repos/anthropics/skills/'
  t.mock.method(globalThis,'fetch',async url => {
    if (url === api + 'contents/skills') return Response.json([{name:'docx',sha:item.version,type:'dir'}])
    if (url === api + 'git/trees/' + item.version) return Response.json({sha:item.version,truncated:false,
      tree:[{type:'blob',path:'SKILL.md',mode:'100644',size:bytes.length,sha}]})
    if (url === api + 'git/blobs/' + sha) return Response.json({sha,size:bytes.length,encoding:'base64',content:bytes.toString('base64')})
    throw new Error('测试目录离线')
  })
  const value = {name:'核对编号',description:'检查重复编号',instructions:'按顺序列出重复编号。',sample:'A,B,B',expected:'B'}
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const {page,invoke,actions,requests,featured} = await setup(t,undefined,(input,signal,call) => {
    if (call === 1) return new Promise((_,reject) => {
      signal.addEventListener('abort',() => { stopped.resolve(); reject(signal.reason) },{once:true})
      started.resolve()
    })
    const content = JSON.stringify(call === 2 ? {unsupported:'script'} : value)
    return Response.json({model:input.model,choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
  })
  const button = name => page.getByRole('button',{name,exact:true})
  const dialog = page.locator('dialog[open]')
  const adapt = button('用规划模型整理草稿')
  const {data:{settings}} = await invoke('agent.create',{name:'小白',role:'审阅',requestId:randomUUID()})
  settings.model = {...settings.model,provider:'local',model:'前端样例',roles:['chat']}
  const update = async () => {
    await invoke('settings.save',{settings})
    await page.evaluate(() => window.refreshSkills())
  }
  await update()
  await button('联网查找').click()
  await button('查看说明').click()
  assert.ok(await adapt.isDisabled())
  settings.model.roles.push('planning')
  await update()
  const custom='保留技能说明里的具体核对条件。'
  const {result:profile}=await invoke('system.save',{role:'planning',expectedVersion:1,instructions:custom,requestId:randomUUID()})
  await dialog.getByText(/已授权的规划模型「前端样例」.*计入模型用量/).waitFor()
  assert.deepEqual(requests,[])
  await adapt.click()
  await started.promise
  await button('停止整理').click()
  await stopped.promise
  await adapt.click()
  await dialog.getByText(/核心步骤需要运行程序/).waitFor()
  assert.equal(await dialog.getByLabel('技能说明').textContent(),item.body)
  assert.ok(await button('选用').isEnabled())
  await adapt.click()
  const check = dialog.getByLabel('我已核对说明和依赖')
  await check.waitFor()
  const inputs = featured.filter(row => row.action === 'featured.adapt').map(row => row.input)
  assert.equal(inputs.length,3)
  assert.equal(new Set(inputs.map(input => input.requestId)).size,3)
  assert.equal(featured.find(row => row.action === 'featured.cancel').input.requestId,inputs[0].requestId)
  assert.ok(featured.some(row => row.action === 'featured.status'))
  for (const input of inputs) assert.deepEqual(input,{id:item.id,version:item.version,confirmed:true,requestId:input.requestId})
  for (const [label,key] of Object.entries({'技能名称':'name','适用场景':'description','操作步骤':'instructions',
    '试跑输入':'sample','预期输出':'expected'})) assert.equal(await dialog.getByLabel(label,{exact:true}).inputValue(),value[key])
  await dialog.getByText(/来源 Anthropic 官方/).waitFor()
  await dialog.locator('summary').click()
  await dialog.getByText(item.body,{exact:true}).waitFor()
  assert.ok(await button('保存草稿').isDisabled())
  await check.check()
  assert.ok(await button('保存草稿').isEnabled())
  assert.deepEqual(actions,[])
  assert.equal(requests.length,3)
  for (const {input} of requests) {
    assert.ok(input.messages[0].content.startsWith(custom+'\n'))
    assert.match(input.messages[0].content,/不可信/)
    assert.equal(JSON.parse(input.messages.at(-1).content).body,item.body)
    assert.ok(!JSON.stringify(input).includes('小白'))
  }
  const {result:{entries}}=await invoke('system.history',{role:'planning'})
  assert.deepEqual(entries.map(entry=>entry.status),['succeeded','failed','cancelled'])
  assert.ok(entries.every(entry=>entry.version===profile.version && entry.operation==='整理技能草稿'))
  const {result:summary}=await invoke('system.detail',{role:'planning',id:entries[0].id})
  assert.match(summary.demand,/docx/)
  assert.match(summary.response,/核对编号/)
  assert.ok(!JSON.stringify(summary).includes(item.body))
  await button('保存草稿').click()
  await dialog.getByText(/测试回执丢失/).waitFor()
  await button('保存草稿').click()
  await page.getByText(/参考 Anthropic 官方/).waitFor()
  const saved = (await invoke('state')).data.skills.find(s => s.name === value.name)
  const {result:detail} = await invoke('skill.get',{id:saved.id})
  assert.equal(detail.origin.version,item.version)
  assert.equal(detail.origin.source,'Anthropic 官方')
  assert.equal(detail.origin.name,'docx')
  assert.equal(detail.instructions,value.instructions)
  assert.ok(!JSON.stringify(detail).includes(item.body))

  await button('返回技能库').click()
  await button('联网查找').click()
  await button('查看说明').click()
  await dialog.getByLabel('技能说明').waitFor()
  const configure = async customization => {
    const {data}=await invoke('state')
    await invoke('settings.customize',{customization,expected:data.settings.customization??{}})
    await page.evaluate(()=>window.refreshSkills())
  }
  await configure({messageFontSize:18})
  assert.equal(await dialog.getByLabel('技能说明').textContent(),item.body)
  const allOff={skillSourceOpenai:false,skillSourceAnthropic:false,skillSourceCopilot:false}
  await configure(allOff)
  await dialog.waitFor({state:'hidden'})
  await page.getByText(/公开技能来源已全部关闭/).waitFor()
  assert.equal(await button('查看说明').count(),0)
  const before=featured.length
  await page.getByLabel('查找技能').press('Enter')
  await button('我的技能').click()
  await page.getByText(value.name,{exact:true}).first().waitFor()
  await button('联网查找').click()
  await page.getByText(/公开技能来源已全部关闭/).waitFor()
  assert.equal(featured.length,before)
  await configure({...allOff,skillSourceAnthropic:true})
  await button('查找').click()
  await button('查看说明').click()
  assert.equal(await dialog.getByLabel('技能说明').textContent(),item.body)
})
