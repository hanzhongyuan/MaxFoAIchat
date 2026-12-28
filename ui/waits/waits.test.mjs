/** node --test ui/waits/waits.test.mjs · real task list, task details and restartable local Session. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry = `
  import { createApp, h, shallowRef } from 'vue'
  import Tasks from '/ui/components/Tasks.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const state = shallowRef()
  async function command(action,input={}) {
    const reply = await window.sessionCall(action,input)
    state.value = reply.data
    return reply.result
  }
  window.refresh = () => command('state')
  window.refresh().then(() => {
    const app = createApp({render:() => h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),
      project:state.value.projects.find(p=>p.conversationId===state.value.activeId),
    })})
    app.provide(key,{state,command,me:state.value.session.accountId,notify:()=>{}})
    app.mount('#app')
  })
`

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('P03 · 普通暂停、多项等待、会话重启、倒序确认、过期批准与断线重试', {timeout:120_000}, async t => {
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(temp.path,'objects')}})
  const home = join(temp.path,'owner')
  const owner = {username:'waitTester',password:randomUUID()}
  const start = () => new Session(installation(home,'embedded'),cloud)
  let session = start(), browser
  temp.defer(async () => {
    await browser?.close()
    await session.close()
    db.close()
  })
  const call = (action,input={}) => session.call(action,{requestId:randomUUID(),...input})
  await call('register',owner)
  const agent = await call('agent.create',{name:'小周',role:'撰稿'})
  const assigneeId = agent.data.agents[0].id
  const room = await call('create',{kind:'project',title:'月报',goal:'整理月报',agentIds:[assigneeId]})
  const conversationId = room.data.activeId
  const target = {conversationId,taskId:'draft'}
  await call('project.plan',{conversationId,steps:[
    {id:'source',title:'整理数据',assigneeId},
    {id:'draft',title:'起草月报',assigneeId,dependsOn:['source']},
  ]})
  const task = async (id='draft') => (await call('state')).data.projects
    .find(p=>p.conversationId===conversationId).tasks.find(t=>t.id===id)
  async function submitted(id) {
    const deadline = Date.now()+12_000
    while ((await task(id)).status!=='submitted' && Date.now()<deadline) await delay(60)
    assert.equal((await task(id)).status,'submitted')
  }
  await submitted('source')
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,logLevel:'error',
    plugins:[vue(),{name:'waits-test',resolveId(id){if (id==='waits-spec') return id},
      load(id){if (id==='waits-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'waits-spec',output:{inlineDynamicImports:true}}},
  })
  browser = await launch()
  const page = await browser.newPage({viewport:{width:390,height:720}})
  const calls = [], errors = []
  page.setDefaultTimeout(9_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route => {
    if (route.request().url()==='http://localhost/') {
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    }
    errors.push('unexpected browser request')
    return route.abort()
  })
  await page.goto('http://localhost/')
  let drop = false
  await page.exposeFunction('sessionCall',async (action,input) => {
    if (action.startsWith('project.')) calls.push({action,input})
    const response = await session.call(action,input)
    if (drop && action==='project.satisfy' && input.kind==='approval') {
      drop = false
      throw new Error('测试中断首次批准响应')
    }
    return response
  })
  await page.addStyleTag({content:output.find(item=>item.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(item=>item.type==='chunk').code})
  const dialog = page.locator('dialog[open]').last()
  const button = name => dialog.getByRole('button',{name,exact:true})
  const hit = name => button(name).click()
  const check = name => dialog.getByLabel(name,{exact:true}).check()
  const see = value => dialog.getByText(value,{exact:true}).waitFor()
  const refresh = () => page.evaluate(()=>window.refresh())
  const fit = async () => assert.ok(await dialog.locator('.sheet-body').evaluate(e=>e.scrollWidth<=e.clientWidth))
  const approve = () => hit('仅批准本次')

  await page.locator('button.task').filter({hasText:'起草月报'}).click()
  assert.equal(await dialog.getByRole('checkbox').count(),0)
  await hit('设置暂停条件')
  assert.ok(await button('确认暂停').isDisabled())
  await hit('取消')
  assert.equal(calls.length,0)
  await hit('暂停')
  await button('继续任务').waitFor()
  const plain = await task()
  assert.ok(plain.pauseId && !plain.waits)
  await hit('继续任务')
  await button('暂停').waitFor()
  assert.equal(calls.at(-1).input.pauseId,plain.pauseId)

  // Add a requirement to an ordinary pause. The next pause must not inherit this approval.
  await hit('暂停')
  await button('继续任务').waitFor()
  const converted = await task()
  await hit('追加暂停条件')
  await check('等待批准')
  await hit('确认追加')
  await see('还需确认 2 项')
  assert.equal((await task()).pauseId,converted.pauseId)
  assert.equal(await button('继续任务').count(),0)
  await hit('批准本次任务')
  await approve()
  await see('还需确认 1 项')
  const oldPause = calls.at(-1).input
  await hit('确认人工恢复')
  await hit('确认')
  await button('暂停').waitFor()

  await hit('设置暂停条件')
  await check('等待批准')
  await check('等待材料')
  await fit()
  await hit('确认暂停')
  await see('还需确认 3 项')
  assert.equal(await button('继续任务').count(),0)
  assert.deepEqual(calls.at(-1).input.waits,['material','approval'])
  const initial = await task()
  assert.notEqual(initial.pauseId,oldPause.pauseId)
  await call('project.satisfy',oldPause)
  await assert.rejects(call('project.satisfy',{...oldPause,requestId:randomUUID()}),/暂停记录已变化/)
  assert.deepEqual((await task()).waits,initial.waits)
  await fit()

  await session.close()
  session = start()
  await call('login',owner)
  await call('open',{conversationId})
  await refresh()
  assert.deepEqual((await task()).waits,initial.waits)
  await hit('确认人工恢复')
  await hit('确认')
  await see('还需确认 2 项')
  drop = true
  await hit('批准本次任务')
  await approve()
  await dialog.getByRole('alert').filter({hasText:'测试中断首次批准响应'}).waitFor()
  const previous = calls.at(-1).input
  await approve()
  await see('还需确认 1 项')
  assert.deepEqual(calls.at(-1).input,previous)
  assert.equal(previous.pauseId,initial.pauseId)
  assert.equal((await task()).reason,'等待材料')
  await hit('追加暂停条件')
  await check('重新等待批准')
  await hit('确认追加')
  await see('还需确认 2 项')
  assert.equal(calls.at(-1).input.pauseId,initial.pauseId)
  await call('project.satisfy',previous)
  await assert.rejects(call('project.satisfy',{...previous,requestId:randomUUID()}),/版本/)
  assert.equal((await task()).status,'paused')

  // Another view confirms and renews approval while this confirmation dialog is still open.
  await hit('批准本次任务')
  await button('仅批准本次').waitFor()
  const count = calls.length
  await call('project.satisfy',{...target,pauseId:initial.pauseId,kind:'approval',revision:previous.revision+1})
  await call('project.pause',{...target,pauseId:initial.pauseId,waits:['approval']})
  await refresh()
  await see('任务状态或权限已变化，请返回详情重新核对。')
  assert.ok(await button('仅批准本次').isDisabled())
  await hit('取消')
  assert.equal(calls.length,count)
  await call('project.accept',{conversationId,taskId:'source',version:(await task('source')).version})
  await refresh()
  await hit('确认材料齐备')
  await hit('确认')
  await see('还需确认 1 项')
  assert.equal((await task()).reason,'等待批准')
  await page.setViewportSize({width:1080,height:780})
  await hit('批准本次任务')
  await dialog.getByText(/这是最后一项条件/).waitFor()
  await approve()
  await page.locator('dialog[open]').nth(1).waitFor({state:'hidden'})
  const final = calls.at(-1).input
  assert.equal(final.revision,previous.revision+2)
  assert.notEqual(final.requestId,previous.requestId)
  await call('project.satisfy',final)
  await submitted('draft')
  const completed = await task()
  assert.ok(!completed.waits && !completed.pauseId)
  await refresh()
  await button('验收通过').waitFor()
  assert.deepEqual(errors,[])
})
