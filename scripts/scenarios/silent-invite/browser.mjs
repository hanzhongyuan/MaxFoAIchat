import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { listenHost } from '../../../src/host/http.ts'
import { fingerprint } from '../../review/bridge.ts'
import { grant,project,recommendation,run,until } from './fixture.mjs'

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const click=(scope,name)=>button(scope,name).click()
const modal=page=>page.getByRole('dialog').last()
const see=(scope,text)=>scope.getByText(text).first().waitFor()
const refresh=page=>page.evaluate(()=>window.dispatchEvent(new Event('online')))

await run('browser',async({owner,guest,payer,agent,newRoom,dir,tmp,trace,start,setTime,save,model,cleanup})=>{
  const webRoot=join(tmp,'web')
  trace.scenario=fingerprint(readFileSync(import.meta.filename))
  await build({...config,configFile:false,root:resolve(import.meta.dirname,'../../../ui'),cacheDir:join(tmp,'cache'),
    logLevel:'error',build:{...config.build,outDir:webRoot,emptyOutDir:false}})
  const conversationId=await newRoom('英文摘要复核')
  const browser=await chromium.launch({channel:process.env.MAXFO_TEST_BROWSER?undefined:'chrome',
    executablePath:process.env.MAXFO_TEST_BROWSER,headless:true,downloadsPath:tmp,
    args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
  trace.browser=browser.version()
  trace.ui=[]
  trace.errors=[]
  const instances=[owner,guest,payer]
  const secret=randomUUID()
  const host=await listenHost({secret,webRoot,port:0,open:()=>instances.shift().session})
  cleanup.defer(()=>host.close())
  cleanup.defer(()=>browser.close())
  const open=async device=>{
    const context=await browser.newContext({viewport:{width:1440,height:1010},locale:'zh-CN',serviceWorkers:'block'})
    await context.route('**/*',route=>{
      const req=route.request()
      if(new URL(req.url()).origin!==host.url){
        trace.errors.push({device,type:'external request blocked'})
        return route.abort()
      }
      if(req.url().endsWith('/api')){
        const {action,input}=req.postDataJSON()
        if(/^(collaboration\.|invitation\.|project\.|send$)/.test(action))trace.ui.push({device,action,input,offset:Date.now()-start})
      }
      return route.continue({headers:{...req.headers(),'x-maxfo-secret':secret}})
    })
    await context.routeWebSocket('**/*',socket=>socket.close())
    const page=await context.newPage()
    page.setDefaultTimeout(18_000)
    page.on('pageerror',err=>trace.errors.push({device,type:'page',message:err.message}))
    await page.goto(host.url)
    return page
  }
  const capture=async(page,key,extra={})=>{
    await page.mouse.move(1,1)
    await page.evaluate(()=>document.fonts.ready)
    const png=await page.screenshot({path:join(dir,key+'.png'),animations:'disabled'})
    save(key,{text:await page.locator('body').innerText(),digest:fingerprint(png),...extra})
  }
  const approve=async(page,n)=>{
    const dlg=modal(page), boxes=dlg.locator('.checks input')
    await boxes.first().waitFor()
    assert.equal(await boxes.count(),n)
    for(const box of await boxes.all()) await box.check()
    await click(dlg,'确认所选授权')
    await see(dlg,/已确认所选授权/)
  }
  const inbox=async device=>{
    const p=await open(device)
    await click(p,'AI')
    await click(p,'待我处理')
    await see(modal(p),'摘要复核-07')
    return p
  }
  const a=await open('owner')
  let b,c
  try{
    await click(a,'任务')
    await click(a,'发布计划')
    await see(modal(a),/请先在群成员中添加一个自己的智能体/)
    assert.equal(await button(modal(a),'发布计划').count(),0)
    await capture(a,'01-vacant-plan')
    await click(modal(a),'关闭')
    await click(a,'共享协作')
    const dlg=modal(a)
    await click(dlg,'发起申请')
    await dlg.getByRole('combobox',{name:'智能体',exact:true}).selectOption({value:agent.id})
    await dlg.getByLabel('协作任务编号').fill('摘要复核-07')
    await dlg.getByLabel('资料及版本').fill('周报摘要-v8')
    await dlg.getByLabel('付款方').selectOption({label:payer.username})
    assert.equal(await dlg.getByLabel('协作模型').inputValue(),model.name)
    await click(dlg,'提交申请')
    await see(dlg,'待确认')
    await click(dlg,'发布推荐')
    const consent=dlg.getByRole('checkbox',{name:/10 分钟.*五项授权.*自动邀请/})
    assert.equal(await consent.isChecked(),false)
    assert.ok(await button(dlg,'确认发布').isDisabled())
    await capture(a,'02-release-consent')
    await consent.check()
    await click(dlg,'确认发布')
    await see(dlg,'已发布推荐')
    const pending=await owner.state(), t=pending.collaborations[0]
    assert.equal(t.payerId,payer.accountId)
    assert.equal(recommendation(pending,t).dueAt,start+600_000)
    assert.ok(Object.values(t.approvals).every(x=>!x))
    await approve(a,3)
    await click(dlg,'关闭')
    await see(a.locator('.feed'),/缺人推荐.*清禾.*摘要复核-07/)
    await capture(a,'03-visible-recommendation')
    await click(a,'共享协作')
    b=await inbox('guest')
    await approve(b,1)
    await capture(b,'04-cooperation')
    c=await inbox('payer')
    await capture(c,'05-payment-pending')
    setTime(599_999)
    await refresh(a)
    const before=await owner.open(conversationId)
    assert.equal(grant(before,t.id).status,'pending')
    assert.equal(recommendation(before,t).reason,'等待群内意见')
    assert.equal(trace.operations.filter(op=>op.action==='chat.activate').length,0)
    // Unlike a forced Session.open, a renderer refresh may use the host's
    // five-second snapshot cache. The millisecond boundary is covered in run.mjs.
    setTime(606_000)
    await refresh(a)
    await see(dlg,'等待授权：付款')
    await capture(a,'06-payment-blocked')
    assert.equal(trace.requests.length,0)
    assert.equal(trace.operations.filter(op=>op.action==='chat.activate').length,0)
    assert.ok(!(await guest.state()).conversations.some(r=>r.id===conversationId))
    setTime(612_000)
    await approve(c,1)
    await refresh(a)
    await see(dlg,'已邀请入群')
    await capture(a,'07-joined')
    const active=await owner.state()
    assert.equal(grant(active,t.id).status,'active')
    assert.equal(project(active,conversationId).tasks.length,0)
    assert.equal(trace.requests.length,0)
    assert.equal(trace.operations.filter(op=>op.action==='chat.activate').length,1)
    assert.equal(trace.ui.filter(op=>op.action==='collaboration.activate').length,0)
    assert.equal(trace.ui.filter(op=>op.action==='invitation.recommend').length,1)
    assert.ok(!(await payer.state()).conversations.some(r=>r.id===conversationId))
    assert.deepEqual((await guest.state()).conversations.filter(r=>['task','project'].includes(r.kind)).map(r=>r.id),[conversationId])
    if(process.argv.includes('--dispatch')){
      await refresh(c)
      await click(modal(c),'允许本机代发一次')
      await see(modal(c),'已允许本机代发')
      await click(dlg,'关闭')
      await click(a,'指派')
      await a.locator('.people button').filter({hasText:agent.name}).click()
      const text='请校对下列英文周报。保留两处数字，只回修订后的英文句子。Last Friday, the port receive 86 pallets and process 73 of them.'
      await a.locator('.compose textarea').fill(text)
      const disclose=a.getByRole('checkbox',{name:'同意披露本次摘录和回信'})
      assert.ok(!await disclose.isChecked())
      assert.ok(await button(a,'发送并派工').isDisabled())
      await disclose.check()
      await capture(a,'08-relay')
      await click(a,'发送并派工')
      await a.locator('button.task').getByText('待验收').waitFor({timeout:600_000})
      await a.locator('button.task').click()
      const answer=await modal(a).getByLabel('候选稿正文').innerText()
      assert.equal(trace.requests.length,1)
      assert.equal(trace.requests[0].device,'payer')
      assert.equal(fingerprint(answer),model.receipts[0].digest)
      await capture(a,'09-submitted')
      await click(modal(a),'验收通过')
      const final=await until(owner.state,s=>grant(s,t.id).status==='finished')
      const task=project(final,conversationId).tasks[0]
      assert.equal(task.status,'accepted')
      assert.equal(task.text,answer)
      await capture(a,'10-accepted',{task,status:grant(final,t.id).status})
    }
    assert.deepEqual(trace.errors,[])
  }catch(error){
    for(const [index,p] of [a,b,c].entries()) if(p&&!p.isClosed()) await capture(p,'failure-'+index).catch(()=>{})
    throw error
  }
})
