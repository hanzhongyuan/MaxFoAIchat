/** node --test ui/skills/skills.test.mjs · real settings UI, embedded Session and isolated model transport. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const database = new SqliteStore()
  const cloud = createCloud(database,{files:{objectRoot:join(dir.path,'files')}})
  const config = installation(join(dir.path,'account'),'embedded')
  const requests = []
  // Inject just the local planning model. The real trial evaluator compares its answer with the hidden expectation.
  config.modelPort = { fetch:async (url,init) => {
    const input = JSON.parse(init.body)
    requests.push({url:String(url),input})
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
  return {page,invoke,requests,actions,self:account.data.session.accountId}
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
  await see('请在设置中启用本机规划模型')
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
  await dialog.getByText(/本机规划模型“isolated-trial”/).waitFor()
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
  settings.model.model = 'fresh-planner'
  await invoke('settings.save',{settings})
  await refresh()
  await dialog.getByText(/技能已更新/).waitFor()
  assert.ok(await button('保存草稿',dialog).isDisabled())
  await submit('取消')
  await hit('重新加载')
  await hit('试跑并启用')
  await dialog.getByText(/新修订/).waitFor()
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
    assert.equal(input.model,i === 3 ? 'fresh-planner' : 'isolated-trial')
    assert.equal(input.messages.at(-1).content,'A1,B2,B2,C3')
    assert.ok(!JSON.stringify(input).includes('错误的预期'))
  }
  const mutations = actions.filter(item => !['skill.get','skill.search'].includes(item.action))
  assert.ok(mutations.every(item => item.input.requestId))
  assert.deepEqual(mutations[0],mutations[1])
  assert.equal(new Set(mutations.map(item => item.input.requestId)).size,mutations.length - 1)
})
