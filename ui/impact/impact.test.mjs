/** node --test ui/impact/impact.test.mjs · real Session, local demo model, in-memory Vue build. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const root=fileURLToPath(new URL('../../',import.meta.url))
const entry=`
  import { createApp, shallowRef, h } from 'vue'
  import Tasks from '/ui/components/Tasks.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const state=shallowRef()
  const command=async(action,input={})=>{
    const response=await window.dispatch(action,input)
    state.value=response.data
    return response.result
  }
  window.refresh=()=>command('state')
  window.tasks=()=>state.value.projects[0].tasks
  window.refresh().then(()=>{
    const app=createApp({render:()=>h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId), project:state.value.projects[0]
    })})
    app.provide(key,{state,me:state.value.session.accountId,command,notify:()=>{}})
    app.mount('#app')
  })
`

async function launch() {
  if(process.env.MAXFO_TEST_BROWSER)return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER,headless:true})
  const errors=[]
  for(const channel of ['chrome','msedge',undefined]){
    try{return await chromium.launch({channel,headless:true})}catch(e){errors.push(e)}
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或用 MAXFO_TEST_BROWSER 指定 Chromium')
}

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const db=new SqliteStore()
  const cloud=createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const owner=new Session(installation(join(dir.path,'editor'),'embedded'),cloud)
  let browser
  dir.defer(async()=>{
    await browser?.close()
    await owner.close()
    db.close()
  })
  const invoke=(action,input={})=>owner.call(action,{requestId:randomUUID(),...input})
  const {data}=await invoke('register',{username:'年报编辑',password:randomUUID()})
  const created=await invoke('agent.create',{name:'小森',role:'年报撰写'})
  const assigneeId=created.data.agents[0].id
  const room=await invoke('create',{kind:'project',title:'预算核对',goal:'年报与汇总一致',agentIds:[assigneeId]})
  const conversationId=room.data.activeId
  const saved=await invoke('memory.save',{scopeId:conversationId,text:'本项目预算为 500 万元'})
  const memory=saved.data.memories.find(m=>m.scopeId===conversationId)
  assert.ok(memory?.confirmed)
  await invoke('project.plan',{conversationId,steps:[
    {id:'draft',title:'年报正文',assigneeId},
    {id:'summary',title:'年度汇总',assigneeId,dependsOn:['draft']},
    {id:'opaque',title:'附件说明',assigneeId}
  ]})
  const {output}=await build({
    root,configFile:false,logLevel:'error',
    plugins:[vue(),{name:'test-impact',resolveId(id){if(id==='impact-spec')return id},load(id){if(id==='impact-spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'impact-spec',output:{inlineDynamicImports:true}}}
  })
  browser=await launch()
  const page=await browser.newPage({viewport:{width:360,height:740}})
  const errors=[],calls=[]
  page.setDefaultTimeout(8000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    : route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',async(action,input)=>{
    if(action!=='state')calls.push(action)
    try{return await owner.call(action,input)}catch(e){errors.push(action+' '+e.message);throw e}
  })
  await page.addStyleTag({content:output.find(v=>v.fileName.endsWith('.css')).source})
  await page.addScriptTag({content:output.find(v=>v.type==='chunk').code,type:'module'})
  t.after(()=>assert.deepEqual(errors,[]))
  return {page,invoke,memory,conversationId,calls,workspace:data.settings.workspace,self:data.session.accountId}
}

test('P21 · 交付前更新记忆，查章节、汇总和整稿，保留无关段并重新验收', {timeout:120000}, async t=>{
  const {page,invoke,memory,conversationId,calls,workspace,self}=await setup(t)
  const dialog=page.locator('dialog[open]')
  const button=name=>dialog.getByRole('button',{name,exact:true})
  const hit=name=>button(name).click()
  const close=()=>button('关闭').last().click()
  const refresh=()=>page.evaluate(()=>window.refresh())
  const tasks=()=>page.evaluate(()=>window.tasks())
  const select=index=>page.locator('button.task').nth(index).click()
  const waitSubmitted=index=>page.waitForFunction(async i=>{
    if(!window.tasks)return false
    await window.refresh()
    return window.tasks()[i]?.status==='submitted'
  },index,{polling:150,timeout:15000})
  const entry=dialog.locator('summary').filter({hasText:'记忆变更与重验'})
  const diff=dialog.locator('summary').filter({hasText:'修订前后对照'})
  const sources=dialog.getByRole('region',{name:'可核对的记忆版本'})
  const positions=dialog.getByRole('region',{name:'需复核的位置'})
  const upstream=dialog.getByRole('region',{name:'联查前置任务'})
  const draft=dialog.getByLabel('新版本正文')
  const body='## 第一章 背景\n沿用项目说明。\n## 第三章 成本\n'+memory.text+'。\n依据 [记忆:'+memory.id+']。\n## 汇总\n汇总见第三章。'
  const checkPreview=async budget=>{
    const preview=dialog.getByLabel('候选稿正文',{exact:true})
    const blocks=[
      ['H2','第一章 背景'],['P','沿用项目说明。'],
      ['H2','第三章 成本'],['P',budget+'。\n依据 [记忆:'+memory.id+']。'],
      ['H2','汇总'],['P','汇总见第三章。'],
    ]
    await preview.waitFor()
    assert.deepEqual(await preview.locator(':scope > *:visible').evaluateAll(nodes=>
      nodes.map(node=>[node.tagName,node.innerText])),blocks)
    assert.equal(await preview.innerText(),blocks.map(([,text])=>text).join('\n\n'))
  }
  const fits=async()=>assert.ok(await dialog.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
  const revise=async text=>{
    await hit('修订')
    await draft.fill(text)
    await hit('保存修订稿')
    await button('验收通过').waitFor()
  }
  await waitSubmitted(0)
  await select(0)
  await revise(body)
  await checkPreview(memory.text)
  await hit('验收通过')
  await button('正式交付').waitFor()
  await close()
  await waitSubmitted(1)
  await waitSubmitted(2)
  await select(2)
  await revise('附件由单独的工具输出，未记录写入位置。')
  await close()

  await invoke('memory.save',{scopeId:self,text:'与项目无关的个人习惯'})
  await refresh()
  await select(0)
  assert.equal(await entry.count(),0)
  await hit('正式交付')
  const old=(await tasks())[0]
  const current='本项目预算为 650 万元'
  const updated=await invoke('memory.save',{...memory,text:current})
  await refresh()
  assert.ok(await button('确认写入').isDisabled())
  await hit('取消')
  assert.equal(await button('正式交付').count(),0)
  await assert.rejects(invoke('project.deliver',{conversationId,taskId:old.id,version:old.version,filename:'旧稿.md'}),/记忆/)
  assert.deepEqual(readdirSync(workspace),[])
  const count=calls.length
  await entry.click()
  assert.match(await entry.innerText(),/3 条定位线索/)
  assert.match(await positions.innerText(),/第三章/)
  assert.match(await positions.innerText(),/文字线索/)
  assert.match(await positions.innerText(),/正文标注来源/)
  assert.match(await positions.innerText(),/章节引用/)
  assert.match(await sources.innerText(),/变更前 · 第 1 版 · 本项目预算为 500 万元/)
  assert.match(await sources.innerText(),/当前 · 第 2 版 · 本项目预算为 650 万元/)
  assert.doesNotMatch(await sources.innerText(),/个人习惯/)
  await fits()
  if(process.env.MAXFO_IMPACT_CAPTURE) {
    await page.screenshot({path:join(root,'.cache','impact-mobile.png'),animations:'disabled'})
    await page.setViewportSize({width:1250,height:1080})
    await page.screenshot({path:join(root,'.cache','impact-desktop.png'),animations:'disabled'})
    await page.setViewportSize({width:360,height:740})
  }
  await close()
  await select(2)
  await entry.click()
  assert.match(await entry.innerText(),/整份复核/)
  assert.equal(await positions.count(),0)
  assert.equal(await button('验收通过').count(),0)
  await close()
  await select(1)
  await entry.click()
  await upstream.getByRole('button',{name:/年报正文/}).waitFor()
  await hit('修订')
  await draft.fill('正在核对汇总，尚未提交')
  assert.equal(await upstream.getByRole('button').count(),0)
  assert.equal(await draft.inputValue(),'正在核对汇总，尚未提交')
  await hit('取消')
  await upstream.getByRole('button',{name:/年报正文/}).click()
  await dialog.getByRole('heading',{name:'年报正文'}).waitFor()
  assert.equal(calls.length,count)

  const revised=body.replace(memory.text,current)
  await revise(revised)
  assert.equal(await entry.count(),0)
  assert.equal(await button('正式交付').count(),0)
  await diff.click()
  assert.match(await dialog.getByRole('region',{name:'实际改动'}).innerText(),/第三章/)
  assert.doesNotMatch(await dialog.getByRole('region',{name:'实际改动'}).innerText(),/第一章/)
  await checkPreview(current)
  // The preview renders headings. Reopening the editor must preserve the complete Markdown source.
  await hit('修订')
  assert.equal(await draft.inputValue(),revised)
  await hit('取消')
  assert.equal((await tasks())[0].text,body)
  const downstream=(await tasks())[1]
  const report='年度汇总采用第三章的预算 650 万元。'
  await assert.rejects(invoke('project.revise',{
    conversationId,taskId:downstream.id,version:downstream.version,text:report
  }),/前置成果/)
  await fits()
  await hit('验收通过')
  await hit('正式交付')
  await dialog.getByLabel('新文件名').fill('重验后.md')
  await hit('确认写入')
  await button('单独备份').waitFor()
  assert.deepEqual(readdirSync(workspace),['重验后.md'])
  assert.equal(readFileSync(join(workspace,'重验后.md'),'utf8'),revised)
  await close()

  // A dependency warning takes precedence over the memory warning in task.reason.
  // Only the host can bind the corrected summary to the replacement document.
  await select(1)
  await entry.waitFor()
  assert.equal(await button('验收通过').count(),0)
  await revise(report)
  const latestTasks=await tasks()
  const parent=latestTasks.find(t=>t.text===revised)
  const child=latestTasks.find(t=>t.text===report)
  assert.equal(parent.status,'delivered')
  assert.equal(child.status,'submitted')
  assert.deepEqual(child.dependsOn,[parent.id])
  assert.equal(await entry.count(),0)
  await close()

  await select(2)
  await hit('修订')
  await hit('已核对，保留原文提交')
  await button('验收通过').waitFor()
  await diff.click()
  await dialog.getByText('两版正文相同').waitFor()
  const latest=updated.data.memories.find(m=>m.id===memory.id)
  await invoke('memory.delete',{id:latest.id,scopeId:conversationId,version:latest.version})
  await refresh()
  await entry.click()
  assert.match(await sources.innerText(),/已删除/)
  assert.doesNotMatch(await sources.innerText(),/预算为/)
  assert.equal(await button('验收通过').count(),0)
  await invoke('memory.save',{scopeId:conversationId,text:'新附录编号为'+'ABC'.repeat(80)})
  await refresh()
  assert.match(await sources.innerText(),/新增/)
  assert.match(await sources.innerText(),/新附录编号为ABC.*…/)
  assert.doesNotMatch(await sources.innerText(),/预算为/)
  await fits()
  assert.equal(calls.filter(s=>s==='project.deliver').length,1)
  assert.equal(readFileSync(join(workspace,'重验后.md'),'utf8'),revised)
})
