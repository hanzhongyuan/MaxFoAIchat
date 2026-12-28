/** Actual Vue app, two isolated local Sessions and an embedded cloud. No external network. */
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

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const click=(scope,name)=>button(scope,name).click()
const dialog=page=>page.locator('dialog[open]').last()
const desktop={width:1320,height:820}
const phone={width:320,height:670}
async function launch(){
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const failures=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try {return await chromium.launch({executablePath,channel,headless:true})}
    catch(e){failures.push(e)}
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}
async function refresh(page){
  const next=page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='state')
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await next
}
async function inbox(page){
  await click(page,'AI')
  await click(page,'待我处理')
  await dialog(page).getByRole('button',{name:/共享协作/}).click()
}
async function fits(sheet){
  assert.ok(await sheet.locator('.sheet-body').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'窄屏必须可完整核对')
}
async function fixture(t){
  const dir=createUiTestDirectory(t)
  const {output}=await build({root:resolve(import.meta.dirname,'..'),configFile:false,base:'./',
    plugins:[vue()],logLevel:'error',build:{write:false,target:'es2023'}})
  const assets=new Map(output.map(file=>['/'+file.fileName,file]))
  const db=new SqliteStore()
  dir.defer(()=>db.close())
  const cloud=createCloud(db,{files:{objectRoot:join(dir.path,'files')}})
  const browser=await launch()
  const errors=[]
  async function account(username,viewport){
    const config=installation(join(dir.path,username),'embedded')
    dir.defer(()=>config.master.fill(0))
    const session=new Session(config,cloud)
    dir.defer(()=>session.close())
    const call=async(action,input={})=>(await session.call(action,input)).data
    const {session:identity}=await call('register',{username,password:randomUUID()})
    const page=await browser.newPage({viewport,locale:'zh-CN',timezoneId:'Asia/Shanghai',offline:true})
    page.setDefaultTimeout(12_000)
    page.on('pageerror',e=>errors.push(e.message))
    const calls=[]
    let hold
    const interrupt=action=>{
      const deferred=Promise.withResolvers()
      hold={action,...deferred}
      return ()=>deferred.resolve()
    }
    await page.route('**/*',async route=>{
      const req=route.request()
      const url=new URL(req.url())
      if(url.origin!=='http://localhost'){errors.push(url.origin);return route.abort()}
      if(url.pathname==='/api' && req.method()==='POST'){
        const {action,input}=req.postDataJSON()
        if(action.startsWith('collaboration.') || action.startsWith('invitation.'))calls.push({action,input})
        if(hold?.action===action){
          const current=hold
          hold=undefined
          await current.promise
          return route.fulfill({status:400,json:{error:'连接中断，请重试'}})
        }
        try {return route.fulfill({json:await session.call(action,input)})}
        catch(e){
          if(action!=='collaboration.startTask')errors.push(action+' '+e.message)
          return route.fulfill({status:400,json:{error:e.message}})
        }
      }
      const asset=assets.get(url.pathname==='/'?'/index.html':url.pathname)
      if(!asset)return route.fulfill({status:404})
      if(asset.type==='chunk')return route.fulfill({contentType:'text/javascript',body:asset.code})
      return route.fulfill({contentType:asset.fileName.endsWith('.css')?'text/css':'text/html',body:asset.source})
    })
    return {page,call,identity,calls,interrupt}
  }
  const owner=await account('主编',desktop), guest=await account('外部译者',phone)
  dir.defer(()=>browser.close())
  const {requests}=await owner.call('friend.request',{username:guest.identity.username})
  await guest.call('friend.respond',{requestId:requests[0].id,accept:true})
  const card=async(who,shared,role)=>(await who.call('agent.create',{name:'小程',role,shared,requestId:randomUUID()}))
  await card(owner,true,'内部成员')
  await card(guest,false,'未共享')
  await card(guest,true,'复核')
  const first=await card(guest,true,'翻译')
  const agent=first.agents.find(a=>a.role==='翻译')
  const project=await owner.call('create',{kind:'project',title:'内部年报',requestId:randomUUID()})
  const parent=project.conversations.find(c=>c.id===project.activeId)
  await Promise.all([owner.page.goto('http://localhost/'),guest.page.goto('http://localhost/')])
  return {owner,guest,agent,parent,errors}
}

test('T63 · 真人群主逐项申请，外部主人可拒绝、确认协作并代建新小群，撤销和普通邀请分开', {timeout:180_000}, async t=>{
  const {owner,guest,agent,parent,errors}=await fixture(t)
  const a=owner.page,b=guest.page,form=dialog(a),panel=dialog(b)
  const submit=button(form,'提交代建申请')
  const controls=form.getByRole('checkbox')
  async function fill(title){
    await click(a,'外部代建')
    const select=form.getByRole('combobox')
    const names=await select.locator('option').allTextContents()
    assert.equal(names.length,3)
    assert.match(names.join(' '),/小程@外部译者/)
    assert.ok(names.some(text=>text.includes(agent.id.slice(-8))))
    await select.click()
    await a.keyboard.press('Escape')
    await select.selectOption(agent.id)
    for(const [label,value] of [['任务名称（新小群名）',title],['任务编号','英文-01'],['资料及版本','前言-v1'],
      ['协作模型','协商模型'],['截止时间','2099-05-06T10:00']]){
      const input=form.getByLabel(label,{exact:true})
      await input.click()
      await input.fill(value)
    }
    assert.equal(await controls.count(),5)
    assert.match(await form.innerText(),/我（主编）承担「协商模型」的调用费用/)
  }
  async function authorize(){
    for(const check of await controls.all()){
      assert.ok(await submit.isDisabled())
      await check.click()
    }
    assert.ok(await submit.isEnabled())
  }
  async function send(){
    await submit.click()
    await form.waitFor({state:'hidden'})
    const row=(await guest.call('state')).collaborations.find(g=>g.status==='pending')
    assert.equal(row.approvals.cooperate,false)
    assert.equal(row.payerId,owner.identity.accountId)
    assert.equal(row.duration,'once')
    assert.equal(row.agentId,agent.id)
    return row
  }
  const update=async text=>owner.call('send',{conversationId:parent.id,text,requestId:randomUUID()})
  await a.locator('.list .item').filter({hasText:parent.title}).click()
  await click(a,'任务')
  const bar=a.locator('.tasks .bar')
  await button(bar,'发布计划').waitFor()
  for(const width of [1440,1200,desktop.width]){
    await a.setViewportSize({...desktop,width})
    const layout=await bar.evaluate(row=>Array.from(row.querySelectorAll(':scope > button'),item=>{
      const text=document.createRange()
      text.selectNodeContents(item.lastChild)
      return [item.textContent.trim(),text.getClientRects().length,item.scrollWidth<=item.clientWidth+1]
    }))
    assert.deepEqual(layout,['发布计划','外部代建','周期任务'].map(name=>[name,1,true]),'任务栏按钮文字应完整横排 '+width)
    assert.ok(await bar.evaluate(row=>row.scrollWidth<=row.clientWidth+1),'任务栏按钮不能挤出面板')
  }
  await click(a,'外部代建')
  await click(form,'取消')
  await fill('第一次核对')
  await authorize()
  await a.setViewportSize(phone)
  await a.waitForFunction(()=>document.querySelector('.workspace.show-detail'))
  await fits(form)
  assert.equal(await form.getByLabel('任务名称（新小群名）').inputValue(),'第一次核对')
  assert.equal(await form.getByRole('checkbox',{checked:true}).count(),5)
  await form.getByLabel('资料及版本').fill('前言-v2')
  assert.equal(await form.locator(':checked[type=checkbox]').count(),0)
  await authorize()
  await update('项目内部修订，不得出现在新群')
  await refresh(a)
  await form.getByText(/重新核对并勾选/).waitFor()
  assert.equal(await form.locator(':checked[type=checkbox]').count(),0)
  await authorize()
  assert.equal(await form.getByText(/重新核对并勾选/).count(),0)
  const release=owner.interrupt('collaboration.requestCreator')
  await submit.click()
  await button(form,'正在提交…').waitFor()
  assert.ok(await button(form,'取消').isDisabled() && await button(form,'关闭').isDisabled())
  assert.equal(await form.locator('input:enabled,select:enabled').count(),0)
  release()
  await form.getByText('连接中断，请重试').waitFor()
  const stale=await send()
  assert.deepEqual(owner.calls[0],owner.calls[1])
  const req=owner.calls[0].input
  assert.ok(req.requestId && req.expectedLastSeq>0)
  assert.equal(req.revision,parent.revision)
  for(const field of ['creatorConfirmed','invite','memoryHistory','materials','payment'])assert.equal(req[field],true)
  await a.setViewportSize(desktop)
  await update('重新修改项目计划')
  await refresh(b)
  await inbox(b)
  await panel.getByText(/第一次核对/).first().waitFor()
  await fits(panel)
  const pending=await guest.call('state')
  assert.ok(!pending.conversations.some(c=>c.id===stale.conversationId || c.id===parent.id))
  assert.doesNotMatch(await panel.innerText(),/内部年报|项目内部修订|发布推荐|邀请加入小群|确认所选授权|自动邀请/)
  for(const term of ['前言-v2','协商模型','付款方 主编','英文-01',agent.id.slice(-8)])assert.ok((await panel.innerText()).includes(term))
  const start=button(panel,'确认代建并开群')
  async function agree(){
    const checks=panel.getByRole('checkbox')
    assert.equal(await checks.count(),2)
    assert.ok(await start.isDisabled())
    await checks.last().click()
    assert.ok(await start.isDisabled())
    await checks.first().click()
    assert.ok(await start.isEnabled())
  }
  await agree()
  await start.click()
  await panel.getByRole('alert').waitFor()
  assert.match(await panel.getByRole('alert').innerText(),/变化|刷新/)
  assert.ok(!(await guest.call('state')).conversations.some(c=>c.id===stale.conversationId))
  await click(panel,'拒绝代建')
  assert.ok(await start.isDisabled())
  await click(panel,'取消')
  await click(panel,'拒绝代建')
  await click(panel,'确认拒绝')
  await panel.getByText('已拒绝代建申请').waitFor()
  await click(panel,'关闭')
  await refresh(a)
  await fill('撤回的申请')
  await authorize()
  const withdrawn=await send()
  await inbox(a)
  assert.equal(await form.getByRole('checkbox').count(),0)
  assert.doesNotMatch(await form.innerText(),/发布推荐|邀请加入小群|确认所选授权|自动邀请/)
  await click(form,'撤销申请')
  await click(form,'确认撤销')
  await form.getByText('已撤销代建申请').waitFor()
  await click(form,'关闭')
  assert.ok(!(await guest.call('state')).collaborations.some(g=>g.id===withdrawn.id && g.status==='pending'))

  await click(a,'群聊')
  await a.locator('.list .item').filter({hasText:parent.title}).click()
  await click(a,'任务')
  await fill('英文版核对')
  await authorize()
  const active=await send()
  await inbox(a)
  await click(form,'撤销申请')
  await button(form,'确认撤销').waitFor()
  await refresh(b)
  await inbox(b)
  await panel.getByText(/英文版核对/).first().waitFor()
  await agree()
  const reconnect=guest.interrupt('collaboration.startTask')
  await start.click()
  await button(panel,'正在建群…').waitFor()
  assert.ok(await button(panel,'拒绝代建').isDisabled())
  reconnect()
  await panel.getByRole('alert').filter({hasText:'连接中断，请重试'}).waitFor()
  await start.click()
  await panel.getByText('协作中',{exact:true}).waitFor()
  const [attempt,retry]=guest.calls.slice(-2)
  assert.deepEqual(attempt,retry)
  assert.ok(retry.input.requestId)
  assert.deepEqual(retry.input,{id:active.id,requestId:retry.input.requestId,creatorAgentId:agent.id,
    cooperate:true,creatorConfirmed:true})
  assert.deepEqual(guest.calls.map(c=>c.action),['collaboration.startTask','collaboration.revoke','collaboration.startTask','collaboration.startTask'])
  assert.deepEqual(owner.calls.map(c=>c.action),['collaboration.requestCreator','collaboration.requestCreator',
    'collaboration.requestCreator','collaboration.revoke','collaboration.requestCreator'])
  await click(panel,'进入任务小群')
  await b.locator('.heading h2').filter({hasText:'英文版核对'}).waitFor()
  const ready=await guest.call('state')
  const tasks=ready.conversations.filter(c=>c.kind==='task')
  assert.equal(tasks.length,1)
  const room=tasks[0]
  assert.equal(room.id,active.conversationId)
  assert.equal(room.ownerId,owner.identity.accountId)
  assert.equal(room.creatorAgentId,agent.id)
  assert.equal(room.asAgentId,agent.id)
  assert.ok(room.managerId && room.managerId!==agent.id && room.managerId!==parent.managerId)
  assert.deepEqual(new Set(room.agentIds),new Set([room.managerId,agent.id]))
  assert.equal(room.lastSeq,0)
  assert.ok(!ready.conversations.some(c=>c.id===parent.id))
  await refresh(a)
  await form.getByText('本机代发未启用').waitFor()
  assert.equal(await button(form,'确认撤销').count(),0,'待批确认不得转为已生效协作的撤销')
  assert.ok(await button(form,'撤销协作').isVisible())
  await click(form,'进入任务小群')
  await a.locator('.heading h2').filter({hasText:'英文版核对'}).waitFor()
  await click(a,'任务')
  assert.equal(await button(a,'外部代建').count(),0)
  await click(a,'共享协作')
  await click(form,'撤销协作')
  await click(form,'确认撤销')
  await form.getByText('协作授权已撤销').waitFor()
  assert.ok(!(await guest.call('state')).conversations.some(c=>c.id===room.id))
  assert.deepEqual(errors,[])
})
