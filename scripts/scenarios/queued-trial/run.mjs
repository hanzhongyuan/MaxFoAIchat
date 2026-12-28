import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { run } from './driver.mjs'

const title='海棠书屋月报'
const user='许澄'
const password=randomUUID()
const goal1='交中英文双语月报，并附馆藏变动表。'
const goal2='这期只交中文月报，保留馆藏变动表，取消英文版。'
const sent='丙 · 月末在馆账面数已核对。'
const keep='甲 · 馆藏变动表已核对，请在中文月报中保留。'
const drop='乙 · 英文版照常排版，请把英文摘要放在首页。'
const files=['馆藏变动.txt','英文摘要旧版.txt']
const drafts={A:'出差机草稿 · 待补东区的盘点说明。',B:'办公室草稿 · 等馆长确认统计日期。'}
const history=Array.from({length:19},(_,i)=>'盘点记录 '+String(i+1).padStart(2,'0')+' · 第'+(i+1)+'架已核对，借还记录无差异。')
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const click=(p,name)=>button(p,name).click()
const dialog=p=>p.locator('dialog[open]').last()
const editor=p=>p.getByLabel('输入消息',{exact:true})
const row=(p,text)=>dialog(p).locator('label').filter({hasText:text}).locator('input')
const until=async (predicate,description)=>{
  const start=performance.now()
  while (!await predicate()) {
    if(performance.now()-start>17_000)throw Error(description)
    await delay(125)
  }
}
async function waitState(p) {
  const result=p.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='state')
  await p.evaluate(()=>window.dispatchEvent(new Event('online')))
  const response=await result
  assert.equal(response.status(),200)
  await response.finished()
}
async function login(p,key) {
  await p.locator('[name=username]').fill(user)
  await p.locator('[name=password]').fill(password)
  await click(p,'登录')
  if (key) {
    await click(p,'前往账号与设备')
    await click(p,'输入历史恢复密钥')
    await dialog(p).locator('input[type=password]').fill(key)
    await click(dialog(p),'解锁本机历史')
    await dialog(p).waitFor({state:'hidden'})
  }
  await click(p,'群聊')
  await p.locator('.list .item').filter({hasText:title}).first().click()
  await p.locator('.heading h2').filter({hasText:title}).waitFor()
}
async function send(p,text,file) {
  if(file) {
    await p.locator('.window input[type=file]').setInputFiles({name:file,mimeType:'text/plain',buffer:Buffer.from(text)})
    await p.locator('.reference').getByText(file).waitFor()
  }
  await editor(p).fill(text)
  await click(p,file?'存入待发箱':'发送')
  await p.waitForFunction(()=>document.querySelector('textarea[aria-label="输入消息"]')?.value==='')
}
async function writeDraft(p,device,state,seq,offset) {
  await editor(p).fill(drafts[device])
  const target=p.locator('.feed article').filter({hasText:history[seq-1]})
  await target.evaluate((el,offset)=>{
    const feed=el.closest('.feed')
    feed.scrollTop+=el.getBoundingClientRect().top-feed.getBoundingClientRect().top+offset
  },offset)
  await until(()=>state[device]?.draft===drafts[device] && state[device].anchor?.seq===seq,device+' 草稿或阅读位置没有保存')
  assert.ok(Math.abs(state[device].anchor.offset-offset)<=1)
}
async function rule(p) {
  await click(p.locator('.window .actions'),'任务')
  await p.locator('.tasks .changes').click()
  await click(dialog(p),'登记变更')
  await dialog(p).getByLabel('拟议目标').fill(goal2)
  await click(dialog(p),'确认登记')
  await click(dialog(p),'裁定目标')
  await dialog(p).getByRole('radio',{name:/采用/}).check()
  await click(dialog(p),'确认裁定')
  await dialog(p).getByText('项目目标 · 第 2 版',{exact:true}).waitFor()
}

await run(async ({pages,gates,state,stage,time,restart,capture,dropReceipt,trace})=>{
  const {A,B}=pages
  const obs=trace.observations
  const received=action=>trace.events.filter(e=>e.event==='received' && e.action===action)
  const accepted=id=>trace.events.filter(e=>e.event==='accepted' && e.action==='chat.send' && e.clientId===id)
  const chosen=kind=>trace.events.filter(e=>e.event==='host' && e.action==='outbox.'+kind)
  stage('01 办公室 B 注册、建立有正式目标的项目群，写入 19 条历史消息')
  await click(B,'注册账号')
  await B.locator('[name=username]').fill(user)
  await B.locator('[name=password]').fill(password)
  await click(B,'注册并登录')
  await dialog(B).getByText('历史恢复密钥',{exact:true}).waitFor()
  const key=await dialog(B).locator('.secret code').last().textContent()
  await click(B,'进入协作台')
  await click(B,'新建')
  await click(B.locator('.menu'),'新建项目群')
  await dialog(B).getByPlaceholder('输入群名称').fill(title)
  await dialog(B).getByPlaceholder('可选，说明要完成的工作和交付要求').fill(goal1)
  await click(dialog(B),'创建')
  await B.locator('.heading h2').filter({hasText:title}).waitFor()
  for(const text of history)await send(B,text)
  assert.equal(state.B.goal,goal1)
  stage('02 出差机 A 登录同一账号并解锁，核对独立设备和同群历史')
  await login(A,key)
  await until(()=>state.A?.messages?.some(m=>m.text===history.at(-1)),'出差机缺少末条历史')
  assert.equal(state.A.account,state.B.account)
  assert.notEqual(state.A.device,state.B.device)
  assert.equal(state.A.room,state.B.room)
  await capture('B','01-original-B')
  await capture('A','02-original-A')
  stage('03 丙已提交，回执返回前双端断网，记录核对中的消息')
  dropReceipt()
  await send(A,sent)
  await Promise.all([A,B].map(p=>p.locator('.offline-bar').waitFor()))
  await click(A.locator('.list'),'待发箱')
  await row(A,sent).waitFor()
  assert.ok(await row(A,sent).isDisabled())
  const prior=state.A.outbox.find(m=>m.text===sent)
  assert.equal(prior.status,'checking')
  assert.equal(accepted(prior.id).length,1)
  await capture('A','03-unknown-A')
  await click(dialog(A),'关闭')
  stage('04 离线将甲乙及各自附件存入待发箱，双端停留不同消息，各留一条草稿')
  await send(A,keep,files[0])
  await send(A,drop,files[1])
  const first=state.A.outbox.find(m=>m.text===keep)
  const second=state.A.outbox.find(m=>m.text===drop)
  assert.equal(first.status,'pending')
  assert.equal(second.status,'pending')
  assert.notEqual(first.id,second.id)
  await Promise.all([writeDraft(A,'A',state,4,7),writeDraft(B,'B',state,10,13)])
  await capture('A','04-draft-A')
  await capture('B','05-draft-B')
  await click(A.locator('.list'),'待发箱')
  await row(A,keep).waitFor()
  assert.equal(await dialog(A).locator('input:checked').count(),0)
  await capture('A','06-offline-outbox-A')
  await row(A,drop).check()
  assert.ok(await button(dialog(A),'发送所选（1）').isDisabled())
  await capture('A','06b-offline-selected-A')
  stage('05 模拟跨日十小时，先恢复 B，群主在项目中登记并裁定第二版目标')
  await time('2026-12-28T08:30:00+08:00')
  gates.B.switch(true,'办公室先恢复')
  await waitState(B)
  await B.locator('.offline-bar').waitFor({state:'hidden'})
  await rule(B)
  await capture('B','07-decision-B')
  assert.equal(state.B.goal,goal2)
  assert.equal(state.B.version,2)
  assert.equal(state.A.online,false)
  await click(dialog(B),'关闭')
  stage('06 恢复 A，等后台同步和新的界面轮询，核对未勾选前无甲乙消息、无文件上传')
  gates.A.switch(true,'出差机恢复')
  await waitState(A)
  await A.locator('.offline-bar').waitFor({state:'hidden'})
  await until(()=>!state.A.outbox.some(m=>m.id===prior.id),'丙的既有服务端记录未补齐')
  await waitState(B)
  await waitState(A)
  const previous=await capture('A','07b-reconnected-selection-A')
  obs.retainedSelection={checked:await row(A,drop).isChecked(),
    enabled:previous.ui.buttons.some(b=>b.text.includes('发送所选（1）') && !b.disabled),
    autoSent:chosen('send').length}
  await click(dialog(A),'关闭')
  await capture('A','08-reconnected-A')
  await capture('B','09-before-selection-B')
  assert.equal(state.A.outbox.length,2)
  assert.equal(state.B.outbox.length,0)
  assert.equal(state.B.messages.filter(m=>m.text===sent).length,1)
  assert.ok(!state.B.messages.some(m=>[keep,drop].includes(m.text)))
  assert.equal(received('files.begin').length,0)
  assert.equal(accepted(first.id).length+accepted(second.id).length,0)
  assert.equal(chosen('send').length,0)
  assert.equal(trace.events.filter(e=>e.event==='simulated-timeout' && e.clientId===prior.id).length,1)
  await click(A.locator('.window .actions'),'任务')
  await A.locator('.tasks .goal').waitFor()
  await capture('A','09b-project-A')
  await click(A.locator('.list'),'待发箱')
  await row(A,keep).waitFor()
  assert.equal(await dialog(A).locator('input:checked').count(),0)
  assert.ok(await button(dialog(A),'发送所选（0）').isDisabled())
  const queued=await capture('A','10-default-A')
  obs.reconnect={A:state.A.goal??null,B:state.B.goal,versionA:state.A.version??null,
    shownInOutbox:queued.ui.dialog.includes(goal2),decisionInFeed:state.A.messages.some(m=>m.text.includes(goal2))}
  stage('07 只勾甲，确认乙留在本机，B 核对唯一原文及附件')
  await row(A,keep).check()
  assert.ok(!(await row(A,drop).isChecked()))
  await capture('A','11-only-first-A')
  await click(dialog(A),'发送所选（1）')
  await row(A,keep).waitFor({state:'hidden'})
  assert.equal(await dialog(A).locator('input:checked').count(),0)
  await capture('A','12-only-old-left-A')
  await until(()=>state.B.messages.some(m=>m.text===keep),'办公室没有看到已选消息')
  assert.deepEqual(state.A.outbox.map(m=>m.id),[second.id])
  assert.deepEqual(chosen('send').map(e=>e.id),[first.id])
  assert.equal(received('files.begin').length,1)
  assert.equal(accepted(first.id).length,1)
  assert.equal(accepted(second.id).length,0)
  await capture('B','13-received-B')
  stage('08 勾选旧版乙，先取消一次，再确认删除，复核两端原草稿和阅读位置')
  await row(A,drop).check()
  obs.staleSelection={buttonEnabled:await button(dialog(A),'发送所选（1）').isEnabled(),
    text:await dialog(A).innerText()}
  await capture('A','14-stale-selected-A')
  await click(dialog(A),'删除')
  await click(dialog(A),'取消')
  assert.equal(chosen('delete').length,0)
  await click(dialog(A),'删除')
  await capture('A','15-delete-confirm-A')
  await click(dialog(A),'确认删除')
  await dialog(A).waitFor({state:'hidden'})
  await waitState(A)
  await waitState(B)
  await capture('A','16-after-delete-A')
  await capture('B','17-after-delete-B')
  assert.deepEqual(chosen('delete').map(e=>e.id),[second.id])
  stage('09 两个宿主和浏览器上下文均重启，重新登录后核对位置、未发送草稿与消息')
  for (const d of ['A','B']) {
    const p=await restart(d)
    await login(p)
    await until(()=>state[d]?.messages?.some(m=>m.text===keep),'重启后缺少甲')
    await waitState(p)
    const frame=await capture(d,d==='A'?'18-restarted-A':'19-restarted-B')
    obs['restored'+d]={first:frame.ui.first,offset:frame.ui.offset,anchor:state[d].anchor,
      draft:frame.ui.draft,goal:state[d].goal??null,version:state[d].version??null}
    assert.equal(state[d].outbox.length,0)
    assert.equal(state[d].messages.filter(m=>m.text===sent).length,1)
    assert.equal(state[d].messages.filter(m=>m.text===keep).length,1)
    assert.equal(state[d].messages.filter(m=>m.text===drop).length,0)
  }
  stage('10 办公室下载甲并逐字节核对。确认丙没有重发，乙从未进入协作服务')
  const page=pages.B
  await page.locator('.feed .bubble p').filter({hasText:keep}).waitFor()
  await page.bringToFront()
  if(await page.locator('.latest').isVisible())await page.locator('.latest').click()
  const download=page.waitForEvent('download')
  await page.locator('.feed .file').filter({hasText:files[0]}).click()
  const receipt=await download
  assert.equal(receipt.suggestedFilename(),files[0])
  assert.deepEqual(readFileSync(await receipt.path()),Buffer.from(keep))
  obs.attachmentVerified=true
  await until(()=>state.B.unread===0 && state.A.unread===0,'办公室已读没有同步至出差机')
  await capture('B','20-verified-B')
  const remote=await capture('A','21-read-elsewhere-A')
  assert.equal(remote.ui.first,history[3])
  assert.equal(remote.ui.draft,drafts.A)
  await pages.A.bringToFront()
  await click(pages.A.locator('.window .actions'),'任务')
  if(await pages.A.locator('.latest').isVisible())await pages.A.locator('.latest').click()
  await pages.A.locator('.tasks .goal').waitFor()
  const current=await capture('A','22-decision-vs-panel-A')
  obs.display={project:current.ui.project,control:current.ui.control,
    notice:current.ui.visible.find(text=>text?.includes(goal2)),afterReadingElsewhere:remote.host.unread}
  assert.equal(accepted(prior.id).length,1)
  assert.equal(accepted(first.id).length,1)
  assert.equal(accepted(second.id).length,0)
  assert.equal(received('files.begin').length,1)
  for (const [d,seq,offset] of [['A',4,7],['B',10,13]]) {
    const saved=obs['restored'+d]
    assert.equal(saved.first,history[seq-1])
    assert.equal(saved.draft,drafts[d])
    assert.ok(Math.abs(saved.offset-offset)<=1)
  }
  console.log('已复核',JSON.stringify(obs))
})
