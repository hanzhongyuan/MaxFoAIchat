/** node --test ui/schedules/schedules.test.mjs · in-memory build + temporary embedded Session. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry=`
  import {createApp,h,shallowRef} from 'vue'
  import Tasks from '/ui/components/Tasks.vue'
  import {key} from '/ui/desk.ts'
  import '/ui/style.css'
  const state=shallowRef()
  const command=async(action,input={})=>{
    const {data,result}=await window.dispatch(action,input)
    state.value=data
    return result
  }
  window.show=data=>{state.value=data}
  window.refresh=()=>command('state')
  window.project=()=>state.value.projects.find(p=>p.conversationId===state.value.activeId)
  window.refresh().then(()=>{
    const app=createApp({render:()=>h(Tasks,{key:state.value.activeId,project:window.project(),
      chat:state.value.conversations.find(c=>c.id===state.value.activeId)})})
    app.provide(key,{state,me:state.value.session.accountId,command,notify:()=>{}})
    app.mount('#app')
  })
`
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors=[]
  for (const channel of ['chrome','msedge',undefined]) {
    try {return await chromium.launch({channel,headless:true})} catch (error) {errors.push(error)}
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

test('U187 / P20 · 周期任务重试、暂停、恢复、停止及大小群一并结项', {timeout:120000}, async t=>{
  const dir = createUiTestDirectory(t)
  const db=new SqliteStore()
  const cloud=createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const owner=new Session(installation(join(dir.path,'owner'),'embedded'),cloud)
  let browser
  dir.defer(async()=>{await browser?.close();await owner.close();db.close()})
  const invoke=(action,input)=>owner.call(action,{requestId:randomUUID(),...input})
  await invoke('register',{username:'组长',password:randomUUID()})
  const agent=(await invoke('agent.create',{name:'小青',role:'文案'})).data.agents[0]
  const createGroup=async(title,parentId)=>(await invoke('create',{kind:parentId?'task':'project',title,
    parentId,goal:'交付月报',agentIds:[agent.id]})).data.activeId
  const root=await createGroup('年报项目')
  const child=await createGroup('资料小组',root)
  const {output}=await build({
    root:fileURLToPath(new URL('../../',import.meta.url)),configFile:false,logLevel:'error',
    plugins:[vue(),{name:'schedule-test',resolveId(id){if(id==='spec')return id},load(id){if(id==='spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'spec',output:{inlineDynamicImports:true}}}
  })
  browser=await launch()
  const page=await browser.newPage({viewport:{width:320,height:640},timezoneId:'Asia/Shanghai'})
  const calls=[],errors=[]
  let loseReply=true
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(8000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',async(action,input)=>{
    // Tests never submit a due date. Missed periods below use an isolated view only.
    if(action==='schedule.create') assert.ok(input.firstAt>Date.now())
    if(action!=='state') calls.push({action,input})
    const reply=await owner.call(action,input)
    if(action==='schedule.create' && loseReply){loseReply=false;throw new Error('模拟回执丢失')}
    return reply
  })
  await page.addStyleTag({content:output.find(o=>o.fileName.endsWith('.css')).source})
  await page.addScriptTag({content:output.find(o=>o.type==='chunk').code,type:'module'})
  const dialog=page.locator('dialog[open]')
  const button=(name,scope=dialog)=>scope.getByRole('button',{name,exact:true})
  const hit=(name,scope)=>button(name,scope).click()
  const see=text=>dialog.getByText(text).first().waitFor()
  const closed=()=>dialog.waitFor({state:'hidden'})
  const fit=async()=>assert.ok(await dialog.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
  const rows=()=>page.evaluate(()=>window.project().schedules)
  const show=data=>page.evaluate(d=>window.show(d),data)
  const refresh=()=>page.evaluate(()=>window.refresh())
  const date=dialog.getByLabel('首次派工时间')
  const prepare=async (title,cadence)=>{
    await hit('新建周期任务')
    assert.ok(await button('确认创建').isDisabled())
    await dialog.getByLabel('每期工作要求').fill(title)
    assert.equal(await dialog.getByLabel('执行者').locator('option').count(),1)
    await dialog.getByLabel('重复周期').selectOption(cadence)
    await date.fill('2099-01-31T08:30')
  }

  await hit('周期任务',page)
  await see(/默认补做所有缺期/)
  await prepare('汇总进度','monthly')
  await see(/当月改在最后一天/)
  await date.fill('2020-02-29T08:30')
  assert.ok(await button('确认创建').isDisabled())
  await dialog.getByRole('checkbox').check()
  assert.ok(await button('确认创建').isEnabled())
  await date.fill('2020-03-01T08:30')
  assert.ok(await button('确认创建').isDisabled())
  await date.fill('2099-01-31T08:30')
  await fit()
  await hit('确认创建')
  await see(/模拟回执丢失/)
  await hit('确认创建')
  await see('已启用')
  assert.equal((await rows()).length,1)
  assert.deepEqual(calls[0],calls[1])
  assert.deepEqual(calls[0].input,{conversationId:child,requestId:calls[0].input.requestId,
    title:'汇总进度',assigneeId:agent.id,cadence:'monthly',timeZone:'Asia/Shanghai',firstAt:Date.parse('2099-01-31T00:30Z')})
  await hit('暂停')
  await see('已暂停')
  assert.equal((await rows())[0].status,'paused')
  const {data}=await owner.call('state',{})
  const projected=data.projects.find(p=>p.conversationId===child)
  Object.assign(projected.schedules[0],{firstAt:Date.parse('2020-01-31T08:30Z'),nextAt:Date.parse('2020-02-29T08:30Z'),
    timeZone:'America/New_York',issued:1})
  await show(data)
  await see(/恢复后补做起点.*03:30/)
  await button('恢复并补做').waitFor()
  await fit()
  const room=data.conversations.find(c=>c.id===child)
  const agents=room.agentIds
  room.agentIds=agents.filter(id=>id!==agent.id)
  await show(data)
  await see(/恢复前请核对执行者/)
  assert.ok(await button('恢复并补做').isDisabled())
  assert.ok(await button('停止').isEnabled())
  await hit('新建周期任务')
  await see(/管理员不能执行周期任务/)
  assert.equal(await button('确认创建').count(),0)
  await hit('返回列表')
  room.agentIds=agents
  data.online=false
  await show(data)
  await see(/当前离线/)
  for(const name of ['新建周期任务','恢复并补做','停止']) assert.equal(await button(name).count(),0)
  data.online=true
  Object.assign(projected.schedules[0],{status:'active',reason:'项目目标待裁定，暂缓派工'})
  projected.control.canRun=false
  await show(data)
  await see('项目目标待裁定，暂缓派工')
  for(const name of ['新建周期任务','暂停','停止']) assert.equal(await button(name).count(),0)
  await refresh()
  await hit('恢复')
  await see('已启用')
  await hit('停止')
  await hit('取消')
  assert.equal((await rows())[0].status,'active')
  await hit('停止')
  await hit('确认停止')
  await see('已停止')
  assert.equal((await rows())[0].status,'stopped')
  assert.equal(await button('恢复').count(),0)
  // This device stays on Shanghai time. Change the first dispatch's clock
  // independently, including both sides of a repeated hour, then round-trip it.
  await prepare('纽约复核','daily')
  const zone=dialog.getByRole('combobox',{name:'派工时区'})
  const submit=button('确认创建')
  const prior=calls.length
  assert.equal(await zone.inputValue(),'Asia/Shanghai')
  await dialog.locator('label').filter({hasText:'派工时区'}).click()
  assert.ok(await zone.evaluate(el=>el===document.activeElement))
  await zone.click()
  await zone.fill('Moon/Invalid')
  await see(/有效的 IANA 时区/)
  assert.ok(await submit.isDisabled())
  await zone.fill('New York')
  await dialog.getByRole('option',{name:'America/New_York',exact:true}).click()
  assert.equal(await zone.inputValue(),'America/New_York')
  await see(/对应本机时间.*21:30/)
  await date.fill('2020-02-29T08:30')
  await dialog.getByRole('checkbox').check()
  await hit('使用本机时区')
  assert.equal(await zone.inputValue(),'Asia/Shanghai')
  assert.ok(!await dialog.getByRole('checkbox').isChecked())
  await zone.fill('New_York')
  await zone.press('ArrowDown')
  await zone.press('Enter')
  assert.equal(await zone.inputValue(),'America/New_York')
  await dialog.locator('label').filter({hasText:'首次派工时间'}).click({position:{x:5,y:7}})
  await date.fill('2099-03-08T02:30')
  await see(/跳过了该时刻/)
  assert.ok(await submit.isDisabled())
  await date.fill('2099-11-01T01:30')
  await see(/该时刻出现两次/)
  assert.ok(await submit.isDisabled())
  const early=dialog.getByRole('radio',{name:/较早一次.*UTC-04:00/})
  const late=dialog.getByRole('radio',{name:/较晚一次.*UTC-05:00/})
  await dialog.locator('label').filter({hasText:'较晚一次'}).click({position:{x:38,y:9}})
  assert.ok(await late.isChecked())
  await early.check()
  await see(/对应本机时间.*13:30/)
  await late.check()
  await see(/对应本机时间.*14:30/)
  await fit()
  await date.fill('2099-11-01T01:31')
  assert.ok(await submit.isDisabled())
  assert.ok(!await late.isChecked())
  await date.fill('2099-11-01T01:30')
  await late.check()
  assert.equal(calls.length,prior)
  await submit.click()
  const newYork=dialog.locator('article').filter({hasText:'纽约复核'})
  await newYork.getByText(/首次 .*01:30（America\/New_York）/).waitFor()
  assert.match(await newYork.innerText(),/UTC-05:00/)
  const created=(await rows()).find(row=>row.title==='纽约复核')
  assert.equal(calls.at(-1).input.timeZone,'America/New_York')
  assert.equal(calls.at(-1).input.firstAt,Date.parse('2099-11-01T06:30Z'))
  assert.equal(created.firstAt,calls.at(-1).input.firstAt)
  assert.equal(created.nextAt,created.firstAt)
  await fit()
  await hit('停止',newYork)
  await hit('确认停止',newYork)
  await newYork.getByText('已停止').waitFor()
  await prepare('核对进度','weekly')
  assert.equal(await zone.inputValue(),'Asia/Shanghai')
  await hit('确认创建')
  await see('已启用')
  await hit('暂停')
  await see('已暂停')
  await hit('关闭')
  await closed()
  await invoke('open',{conversationId:root})
  await refresh()
  await hit('周期任务',page)
  await prepare('核对进度','daily')
  await hit('确认创建')
  await see('已启用')
  await prepare('核对进度','daily')
  await date.fill('2099-01-31T16:15')
  await hit('确认创建')
  await dialog.getByText(/16:15/).waitFor()
  await hit('关闭')
  await closed()
  await hit('项目结项',page)
  await button('确认结项').waitFor()
  const closing=await dialog.innerText()
  assert.match(closing,/周期任务 · 年报项目 · 小青\s+日报 · 核对进度/)
  assert.match(closing,/周期任务 · 资料小组 · 小青\s+周报 · 核对进度/)
  assert.equal(closing.match(/日报 · 核对进度/g)?.length,2)
  assert.match(closing,/首次 · .*16:15（Asia\/Shanghai）/)
  assert.match(closing,/首次 · .*08:30（Asia\/Shanghai）/)
  assert.equal(await dialog.getByText(/汇总进度/).count(),0)
  await fit()
  await hit('确认结项')
  await closed()
  assert.deepEqual(calls.at(-1).input.checklist.map(i=>i.groupId).sort(),[child,root,root].sort())
  const final=(await owner.call('state',{})).data
  assert.ok(final.projects.every(p=>p.status==='closed' && !p.tasks.length && p.schedules.every(r=>r.status==='stopped')))
  assert.deepEqual(readdirSync(final.settings.workspace),[])
  await hit('周期任务',page)
  await see(/项目已结项/)
  assert.equal(await button('新建周期任务').count(),0)
  await hit('关闭')
  final.conversations.find(c=>c.id===root).asAgentId=agent.id
  await show(final)
  assert.equal(await button('周期任务',page).count(),0)
  assert.deepEqual(errors,[])
})
