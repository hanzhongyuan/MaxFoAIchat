/** node --test ui/abandon/abandon.test.mjs · isolated embedded service, real browser and real interrupted writes. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { Workspace } from '../../src/app/workspace/index.ts'
import { openApp } from '../../src/host/main.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('P09 · 群主显式放弃新建交付、核对已放弃记录、补回已写入的回执', {timeout:240_000}, async t => {
  const temp = createUiTestDirectory(t)
  const home = join(temp.path,'account')
  const webRoot = join(temp.path,'web')
  const owner = {username:'本地交付核对',password:randomUUID()}
  let app, browser, store
  temp.defer(async () => {
    await browser?.close()
    await app?.close()
    store?.close()
  })
  for (const taskId of ['first','second','receipt']) {
    const child = spawnSync(process.execPath,[join(import.meta.dirname,'interrupted-create.mjs')],{
      windowsHide:true,encoding:'utf8',input:JSON.stringify({home,owner,taskId}),timeout:55_000,
    })
    assert.ifError(child.error)
    assert.equal(child.status,taskId==='receipt' ? 73 : 71,child.stderr)
  }
  const {conversationId,ownerId,workspace} = JSON.parse(readFileSync(join(home,'fixture.json'),'utf8'))
  assert.equal(dirname(dirname(realpathSync(workspace))),realpathSync(home))
  store = SqliteStore.forAccount(join(home,'accounts'),ownerId)
  const ws = new Workspace(store,{ownerId,projectId:conversationId})
  const intent = id => ws.pending().find(i=>i.requestId==='publish-'+id)
  const first = intent('first')
  const second = intent('second')
  assert.equal(ws.pending().length,2)
  assert.equal(ws.deliveries().length,1)
  // The workspace has a durable decision, but the application lost the receipt for it.
  ws.abandonCreate(second.candidateId,second.id,ownerId,'已核对原位置和暂存件')
  const receipt = join(workspace,'receipt.md')
  const bytes = readFileSync(receipt)
  assert.ok(bytes.length)

  await build({root:resolve(import.meta.dirname,'..'),configFile:false,plugins:[vue()],base:'./',logLevel:'error',
    build:{target:'es2023',outDir:webRoot,emptyOutDir:false}})
  app = await openApp({home,webRoot,managerReview:false})
  browser = await launch()
  const page = await browser.newPage({viewport:{width:390,height:720},locale:'zh-CN'})
  const calls = [], errors = []
  page.setDefaultTimeout(15_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route => {
    const url = new URL(route.request().url())
    if (url.origin!==app.url) {
      errors.push('意外的站外请求')
      return route.abort()
    }
    if (url.pathname==='/api') {
      const {action,input} = route.request().postDataJSON()
      if (action.startsWith('project.')) calls.push({action,input})
    }
    return route.continue()
  })
  await page.goto(app.url)
  const dialog = page.locator('dialog[open]').last()
  const button = (name,root=dialog) => root.getByRole('button',{name,exact:true})
  const hit = (name,root) => button(name,root).click()
  const open = title => page.locator('button.task').filter({hasText:title}).click()
  const close = () => button('关闭').last().click()
  const control = async action => {
    const result = await page.evaluate(async body => {
      const response = await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      const reply = await response.json()
      window.dispatchEvent(new Event('online'))
      return reply.result ?? reply.error
    },{action:'control.'+action,input:{conversationId,requestId:randomUUID()}})
    assert.equal(result.canRun,action==='resume',JSON.stringify(result))
  }
  const warning = () => dialog.getByText(/原交付已放弃，写入结果未知。原请求不能再用/).waitFor()
  const submit = '确认放弃原交付'
  await page.locator('[name=username]').fill(owner.username)
  await page.locator('[name=password]').fill(owner.password)
  await hit('登录',page)
  await page.locator('.list .item').filter({hasText:'交付核对'}).first().click()
  await hit('任务',page)
  await open('整理日报')
  await hit('核对原交付')
  await dialog.getByRole('alert').waitFor()
  assert.equal(ws.pending().length,1)
  await hit('放弃原交付')
  await dialog.getByText('原操作号 · '+first.id,{exact:true}).waitFor()
  await dialog.getByText(/first\.md · v1/).waitFor()
  assert.ok(await dialog.locator('.sheet-body').evaluate(e=>e.scrollWidth<=e.clientWidth))
  const evidence = dialog.getByLabel('核对依据')
  assert.equal(await evidence.getAttribute('maxlength'),'1000')
  await evidence.fill('   ')
  await dialog.getByRole('checkbox').check()
  assert.ok(await button(submit).isDisabled())
  await hit('取消')
  assert.equal(calls.some(c=>c.action==='project.abandonCreate'),false)
  await hit('放弃原交付')
  assert.equal(await evidence.inputValue(),'')
  // A live loss of authority must disable a previously valid confirmation, even with the form filled.
  await evidence.fill('已查看原操作')
  await dialog.getByRole('checkbox').check()
  assert.ok(await button(submit).isEnabled())
  await control('pause')
  await dialog.getByText('原操作或权限已变化，请返回详情重新核对。',{exact:true}).waitFor()
  assert.ok(await button(submit).isDisabled())
  await hit('取消')
  assert.equal(await button('放弃原交付').count(),0)
  await control('resume')
  await hit('放弃原交付')
  const note = '已检查原目录并核对原操作号，保留未知结果'
  await evidence.fill('  '+note+'  ')
  assert.ok(await button(submit).isDisabled())
  await dialog.getByRole('checkbox').check()
  await hit(submit)
  await warning()
  assert.equal(await button('放弃原交付').count(),0)
  assert.equal(await button('核对原交付').count(),0)
  assert.equal(await dialog.getByRole('alert').count(),0)
  const command = calls.at(-1)
  assert.equal(command.action,'project.abandonCreate')
  assert.ok(command.input.requestId && command.input.requestId!==first.requestId)
  assert.deepEqual(command.input,{conversationId,taskId:'first',version:'v1',operationId:first.id,
    evidence:note,confirmed:true,requestId:command.input.requestId})
  assert.equal(ws.abandonedCreate(first.id).outcome,'unknown')
  assert.equal(ws.abandonedCreate(first.id).evidence,note)
  await close()
  await page.setViewportSize({width:1280,height:820})
  await open('汇总周报')
  assert.equal(await button('放弃原交付').count(),0)
  await hit('核对原交付')
  await warning()
  await close()
  await open('编写月报')
  assert.equal(await button('放弃原交付').count(),0)
  await hit('核对原交付')
  await dialog.getByText('已交付',{exact:true}).waitFor()
  assert.equal(await dialog.getByText(/原交付已放弃/).count(),0)
  assert.deepEqual(readFileSync(receipt),bytes)
  assert.equal(existsSync(join(workspace,'first.md')),false)
  assert.equal(existsSync(join(workspace,'second.md')),false)
  assert.equal(ws.pending().length,0)
  assert.equal(ws.deliveries().length,1)
  assert.deepEqual(calls.map(c=>c.action),['project.reconcile','project.abandonCreate','project.reconcile','project.reconcile'])
  assert.deepEqual(errors,[])
})
