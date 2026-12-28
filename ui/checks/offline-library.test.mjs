/** A real window and Session. Only the embedded collaboration link and the trial model are simulated. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { return await chromium.launch({executablePath,channel,headless:true}) }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('离线只检索本机知识、管理个人技能。群技能、试跑、联网目录及授权到期后的访问保持关闭', {timeout:90_000}, async t => {
  const dir = createUiTestDirectory(t)
  const root = resolve(import.meta.dirname,'..')
  const {output} = await build({
    root,configFile:false,logLevel:'error',plugins:[vue()],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:resolve(root,'main.ts'),output:{inlineDynamicImports:true}}},
  })
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const cloud = createCloud(db,{auth:{offlineWindowMs:60_000},files:{objectRoot:join(dir.path,'objects')}})
  let offline = false, trials = 0
  const config = installation(join(dir.path,'desk'),'embedded')
  config.modelPort = {fetch:async () => {
    trials++
    const data = {id:randomUUID(),choices:[{index:0,delta:{content:'B2'},finish_reason:'stop'}]}
    return new Response('data: '+JSON.stringify(data)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
  }}
  const host = new Session(config,{...cloud,async call(...args) {
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(...args)
  }})
  dir.defer(() => host.close())
  const call = (action,input={}) => host.call(action,{requestId:randomUUID(),...input})
  const {data:{session,settings}} = await call('register',{username:'离线技能',password:randomUUID()})
  await call('knowledge.add',{title:'培训规范',text:'周报按编号排序。'})
  const {data:agent} = await call('agent.create',{name:'小程',role:'编辑'})
  const agentId = agent.agents[0].id
  const {data:group} = await call('create',{kind:'project',title:'小组',agentIds:[agentId]})
  await call('settings.save',{settings:{...settings,model:{...settings.model,provider:'local',model:'trial'}}})
  const text = {name:'核对编号',description:'检查重复编号',instructions:'输出重复编号',sample:'A1,B2,B2',expected:'B2'}
  const {result:shared} = await call('skill.save',{...text,name:'项目规范',agentId,scopeId:group.activeId})
  const {result:{id}} = await call('skill.save',{...text,agentId,scopeId:session.accountId})
  for (const revision of [1,2]) {
    await call('skill.trial',{id,revision})
    await call('skill.save',{...text,id,revision,instructions:'检查重复编号，第'+revision+'次修订'})
  }
  assert.equal(trials,2)
  offline = true
  const {data} = await call('open',{conversationId:agent.activeId})
  assert.ok(!data.online && data.canAskOffline)
  assert.deepEqual(data.skills.map(item => item.id),[id])
  assert.equal((await call('skill.get',{id})).result.scopeId,session.accountId)
  assert.equal((await call('knowledge.search',{query:'周报'})).result[0].text,'周报按编号排序。')
  const quick = (action,input) => call(action,{...input,interactive:true})
  await assert.rejects(quick('skill.get',{id:shared.id}))
  await assert.rejects(quick('skill.archive',{id:shared.id,revision:1,archived:true}))
  await assert.rejects(quick('skill.save',{...text,agentId,scopeId:group.activeId}))
  await assert.rejects(quick('skill.trial',{id,revision:3}),/离线|重连/)
  await assert.rejects(quick('knowledge.remove',{id:data.knowledge[0].id}),/离线|重连/)

  const browser = await launch()
  dir.defer(() => browser.close())
  const page = await browser.newPage()
  const errors = [], actions = []
  page.setDefaultTimeout(8000)
  page.on('pageerror',error => errors.push(error.message))
  await page.route('**/*',async route => {
    const request = route.request()
    if (request.url()==='http://localhost/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    if (request.url()!=='http://localhost/api') return route.abort()
    const {action,input} = request.postDataJSON()
    if (action.startsWith('skill.') || action.startsWith('knowledge.') || action.startsWith('featured.')) actions.push([action,input.interactive])
    try { return route.fulfill({json:await host.call(action,input)}) }
    catch (error) { errors.push(error.message); return route.fulfill({json:{error:error.message}}) }
  })
  await page.goto('http://localhost/')
  await page.addStyleTag({content:output.find(file=>file.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(file=>file.type==='chunk').code})
  const button = name => page.getByRole('button',{name,exact:true})
  const click = name => button(name).click()
  const dialog = page.locator('dialog[open]')
  const confirm = async (name,submit) => {
    await click(name)
    await dialog.getByRole('button',{name:submit,exact:true}).click()
    await dialog.waitFor({state:'hidden'})
  }
  await click('设置')
  await click('技能库')
  assert.ok(await button('联网查找').isDisabled())
  await click('新建技能')
  assert.deepEqual(await dialog.getByLabel('使用范围').locator('option').allTextContents(),['个人'])
  await click('取消')
  const field = page.getByLabel('查找技能')
  await field.fill('不存在xxxx')
  await click('检索')
  await field.fill('核对编号')
  await click('检索')
  await page.getByText('检索结果 · 1',{exact:true}).waitFor()
  await click('查看核对编号 v3')
  assert.ok(await button('试跑并启用').isDisabled())
  await click('起草新版')
  await dialog.getByLabel('操作步骤').fill('离线修订，返回重复编号。')
  await click('保存草稿')
  await confirm('清理 v3','确认清理')
  await confirm('回退到 v1','确认切换')
  await click('查看 v1')
  await confirm('复制技能','创建副本')
  await confirm('归档技能','确认归档')
  await click('知识库')
  assert.ok(await button('添加资料').isDisabled())
  assert.ok(await button('移除').isDisabled())
  await page.getByLabel('检索知识').fill('周报')
  await click('检索')
  const hit = page.getByText('周报按编号排序。',{exact:true})
  await hit.waitFor()
  assert.deepEqual([...new Set(actions.map(([action])=>action))],[
    'skill.search','skill.get','skill.save','skill.prune','skill.rollback','skill.copy','skill.archive','knowledge.search',
  ])
  assert.ok(actions.every(([,interactive]) => interactive))
  assert.equal(trials,2)
  t.mock.timers.tick(61_000)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await hit.waitFor({state:'hidden'})
  assert.ok(await button('检索').isDisabled())
  await click('技能库')
  assert.ok(await button('新建技能').isDisabled())
  await assert.rejects(quick('skill.search',{query:'编号'}),/授权/)
  await assert.rejects(quick('skill.get',{id}),/授权/)
  await assert.rejects(quick('skill.archive',{id,revision:4,archived:true}),/授权/)
  await assert.rejects(quick('knowledge.search',{query:'周报'}),/授权/)
  offline = false
  const {data:back} = await call('open',{conversationId:agent.activeId})
  assert.ok(back.online)
  assert.equal(back.skills.find(row=>row.id===id).activeRevision,1)
  assert.equal(back.skills.find(row=>row.source==='copy').archived,true)
  assert.equal(back.skills.find(row=>row.id===shared.id).archived,false)
  assert.deepEqual(errors,[])
})
