// Run explicitly with --live-codex. Uses the existing Windows user's signed-in
// Codex CLI and the selected example task, never an existing MaxFoAIchat profile.
// Every write, including enabling automatic installation for the test group,
// is a normal click. No command injection or fake host / model responses.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import { scenarios } from './live-reports.mjs'

const root=resolve(import.meta.dirname,'../..')
const flags=process.argv.slice(2)
const quick=flags.includes('--quick')
const saveFile=flags.includes('--save')
const filter=flags.find(s=>/^--case=\d+$/.test(s))
const item=scenarios.find(s=>s.id===Number(filter?.slice(7)??24))
const args=flags.filter(s=>s!=='--quick'&&s!=='--save'&&s!==filter)
if(!item||process.platform!=='win32'||args[0]!=='--live-codex'||args.length>2)
  throw Error('显式调用 node ops/desktop/standalone-live.mjs --live-codex [Windows目录] [--case=24] [--quick] [--save]。会使用本机 Codex 额度和指定任务的工具。')
const packaged=args[1]&&resolve(args[1])
if(packaged){
  const meta=JSON.parse(readFileSync(join(packaged,'resources','app','package.json'),'utf8'))
  assert.equal(meta.maxfoStandalone,true)
  assert.equal(meta.maxfoCloudUrl,undefined)
}
const executablePath=packaged?join(packaged,'MaxFoAIchat.exe'):join(root,'node_modules','electron','dist','electron.exe')
const work=join(root,'.cache')
mkdirSync(work,{recursive:true})
const folder=mkdtempSync(join(work,'standalone-run-'))
const home=mkdtempDisposableSync(join(work,'s-'))
const workspace=join(home.path,'正式成果')
const filename='单机验收.md'
const env=Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:MAXFO_|ELECTRON_|(?:LOCALAPPDATA|APPDATA|npm_node_execpath)$)/i.test(key)))
const {group,prompt}=item
const profileName='本机 Codex · 验证'
const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const title=(page,name)=>page.locator('.window .heading h2').filter({hasText:name})
const hash=text=>createHash('sha256').update(text).digest('hex')
const log=(...items)=>console.log(new Date().toISOString(),...items)
const errors=[]
const info={packaged:!!packaged,scenario:item.id,quick,launch:[]}
let app,page,win
const dialog=name=>page.getByRole('dialog',{name,exact:true})
const close=async name=>{await button(dialog(name).locator('.sheet-title'),'关闭').click();await dialog(name).waitFor({state:'hidden'})}
async function shot(name){
  assert.equal(await page.locator('.secret:visible,input[type=password]:visible').count(),0)
  await delay(300)
  await page.evaluate(()=>new Promise(resolve=>{
    const timer=setTimeout(resolve,2000)
    requestAnimationFrame(()=>requestAnimationFrame(()=>{clearTimeout(timer);resolve()}))
  }))
  const png=await win.evaluate(async w=>(await w.capturePage(undefined,{stayHidden:true})).toPNG().toString('base64'))
  assert.ok(png.length>1000)
  writeFileSync(join(folder,name+'.png'),Buffer.from(png,'base64'),{mode:0o600})
}
async function start(){
  const t=performance.now()
  app=await electron.launch({executablePath,cwd:dirname(executablePath),
    args:[...(packaged?[]:[root]),'--background','--disable-error-dialogs','--disable-background-networking',
      '--user-data-dir='+join(home.path,'chromium')],timeout:40_000,
    env:{...env,LOCALAPPDATA:home.path,APPDATA:home.path,npm_node_execpath:process.execPath}})
  page=await app.firstWindow({timeout:35_000})
  page.setDefaultTimeout(16_000)
  page.on('pageerror',e=>errors.push(e.name))
  page.on('request',request=>{
    if(/^https?:/.test(request.url())&&new URL(request.url()).hostname!=='127.0.0.1')errors.push('external renderer request')
  })
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//)
  win=await app.browserWindow(page)
  await win.evaluate(w=>w.webContents.setBackgroundThrottling(false))
  assert.match(await win.evaluate(w=>w.getTitle()),/单机版/)
  await button(page,'新建').waitFor({timeout:30_000})
  assert.equal(await page.locator('input[type=password],.model-onboarding,dialog[open]').count(),0)
  info.launch.push(Math.round(performance.now()-t))
  log('直接打开工作台',info.launch.at(-1),'ms')
}
async function configure(){
  await shot('welcome')
  if(quick){
    await button(page,'连接模型').click()
    const setup=dialog('连接模型')
    await setup.locator('.codex-status [role=status].ready').waitFor({timeout:30_000})
    info.modelChoices=await setup.locator('datalist option').count()
    await shot('model')
    await button(setup,'确认使用并保存').click()
    await setup.waitFor({state:'hidden'})
    await page.locator('.list .footer').getByText('本机 Codex',{exact:true}).waitFor()
    log('首页连接 Codex，默认强度，基础岗位已确认')
    return
  }
  await button(page,'设置').click()
  await button(page.locator('nav[aria-label="设置分类"]'),'模型').click()
  await button(page,'添加模型').click()
  await button(page,'本机 Codex').click()
  await page.locator('.codex-status [role=status].ready').waitFor({timeout:30_000})
  await page.locator('#model-profile input[placeholder*="选填"]').fill(profileName)
  await shot('model')
  info.modelChoices=await page.locator('#model-profile datalist option').count()
  await button(page,'保存模型').click()
  await page.locator('#model-profile').waitFor({state:'hidden'})
  await button(page,'分配岗位').click()
  await page.getByLabel('日常对话模型',{exact:true}).selectOption({label:profileName})
  await page.getByRole('button',{name:/^(全部|基础岗位)使用对话模型$/}).click()
  await button(page,'保存岗位').click()
  await button(page,'确认保存').click()
  await button(page,'确认保存').waitFor({state:'hidden'})
  await button(page,'保存岗位').and(page.locator(':disabled')).waitFor()
  await button(page,'返回聊天').click()
  log('通过界面连接本机 Codex 并分配岗位，选择数',info.modelChoices)
}
async function prepare(){
  if (saveFile) {
    mkdirSync(workspace)
    await button(page,'设置').click()
    await button(page.locator('nav[aria-label="设置分类"]'),'通用设置').click()
    await page.locator('#mf-workspace').fill(workspace)
    await button(page,'保存设置').click()
    await page.getByText('通用设置已保存',{exact:true}).waitFor()
    await button(page,'返回聊天').click()
  }
  const modal=page.locator('dialog[open]').last()
  await button(page,'新建').click()
  await button(page.locator('.menu'),'创建智能体').click()
  await button(modal,'使用模板').click()
  await modal.getByPlaceholder('为智能体取个名字').fill('小满')
  await modal.getByPlaceholder('例如，产品分析师').fill('通用助手')
  await button(modal,'创建').click()
  await modal.waitFor({state:'hidden'})
  await page.locator('button.item strong').filter({hasText:'小满'}).waitFor()
  await button(page,'新建').click()
  await button(page.locator('.menu'),'新建项目群').click()
  await modal.getByPlaceholder('输入群名称').fill(group)
  await modal.getByPlaceholder('可选，说明要完成的工作和交付要求').fill(item.goal)
  await modal.locator('label').filter({hasText:'小满'}).locator('input[type=checkbox]').check()
  await modal.getByRole('checkbox',{name:/允许加入者/}).check()
  await button(modal,'创建').click()
  await modal.waitFor({state:'hidden'})
  await title(page,group).waitFor()
  const toggle=page.getByRole('switch',{name:'允许直接安装工具和技能',exact:true})
  if(!await toggle.isVisible()) await page.locator('.window header').getByRole('button',{name:/^(群信息|会话信息|小群)$/}).click()
  if(await toggle.getAttribute('aria-checked')!=='true')await toggle.click()
  await page.locator('[role=switch][aria-checked=true]:enabled').filter({hasText:'允许直接安装工具和技能'}).waitFor()
  log('已创建小满和测试群，仅本群开启自动安装')
}
async function exercise(){
  if(item.assign){
    await button(page,'指派').click()
    await button(page.locator('.popover.people'),'小满 通用助手').click()
  }else log('不点名，由本群管理员理解和派工')
  const editor=page.locator('textarea[aria-label="输入消息"]:visible')
  await editor.click()
  await page.keyboard.insertText(prompt)
  assert.equal(await editor.inputValue(),prompt)
  const t=performance.now()
  await page.keyboard.press('Enter')
  await page.locator('.window article.post.mine .bubble > p').filter({hasText:prompt}).waitFor()
  info.echoMs=Math.round(performance.now()-t)
  log('群里按一次回车，输入回显',info.echoMs,'ms')
  if(!await page.locator('.window .tasks').isVisible())await button(page.locator('.window .actions'),'任务').click()
  const row=page.locator('.window button.task')
  await row.waitFor({timeout:item.assign?45_000:320_000})
  await row.click()
  await button(dialog('任务详情'),'执行流程').click()
  const view=dialog('执行流程')
  await button(view,'全部展开').click()
  const steps=view.locator('[data-flow-id]')
  let count=0
  const deadline=performance.now()+18*60_000
  while(performance.now()<deadline){
    const status=await view.locator('.title .m-tag').innerText()
    const next=await steps.count()
    if(next!==count){
      count=next
      log('执行步骤',count,status,await view.locator('.summary').innerText().then(t=>t.replaceAll('\n',' ')),
        await view.locator('.jump strong').textContent({timeout:500}).catch(()=>''))
      if(count>=4&&!info.observedLive){info.observedLive=true;await shot('working')}
    }
    if(status==='已交付' && !await view.locator('.step.running').count())break
    if(/受阻|等你补充|需处理|已暂停|已取消|待处理|待核对/.test(status))throw Error('未自动完成，保留现场状态 '+status)
    await delay(1000)
  }
  info.elapsedMs=Math.round(performance.now()-t)
  assert.equal(await view.locator('.title .m-tag').innerText(),'已交付')
  await button(view,'刷新本机记录').click()
  await delay(600)
  await button(view,'全部展开').click()
  info.flow=await steps.allInnerTexts()
  info.totals=await view.locator('.summary').innerText()
  assert.ok(await view.locator('.step.review').count()>0)
  info.delivery=await view.locator('.step.delivery.succeeded .line').allInnerTexts()
  assert.ok(await view.locator('.step.model').count()>0)
  if(item.id===24)assert.ok(await view.locator('.step.network').count()>0)
  if(item.requiredTools || item.id===24)assert.ok(await view.locator('.step.tool').count()>0)
  await button(view,'全部收起').click()
  assert.ok(await steps.count()<info.flow.length)
  await button(view,'全部展开').click()
  await shot('expanded')
  const verdicts=view.locator('.step.model .line').filter({hasText:'成果审核'})
  for(let i=0;i<await verdicts.count();i++){
    await verdicts.nth(i).click()
    await view.locator('.inspector .copy').last().waitFor()
    ;(info.reviews??=[]).push((await view.locator('.inspector .copy').last().innerText()).slice(0,1200))
  }
  await close('执行流程')
  await close('任务详情')
  log('管理员自动审核交付',info.elapsedMs,'ms')
}
async function verify(restart){
  if(restart){
    if(!await title(page,group).isVisible())await page.locator('button.item').filter({hasText:group}).click()
    await title(page,group).waitFor()
  }
  await page.locator('.window article.post.mine .bubble > p').filter({hasText:prompt}).waitFor()
  assert.equal(await page.locator('.window article.post.mine .bubble > p').filter({hasText:prompt}).count(),1)
  await button(page.locator('.window .heading'),'查看成果').click()
  const task=dialog('任务详情')
  const text=(await task.locator('[aria-label="任务成果正文"]').innerText()).trim()
  assert.ok(text.length>25 && !text.includes('本地演示候选稿'))
  if(item.id===24){
    assert.match(text,/广州/)
    assert.match(text,/℃|°C|摄氏度|度/)
  }
  if(item.id===6){
    assert.match(text,/17|85%/)
    assert.match(text,/弱网/)
    assert.match(text,/换机|换电脑|其他设备|跨设备/)
  }
  if(item.id===5)for(const value of ['2842','2850','252'])assert.ok(text.replaceAll(',','').includes(value))
  if(item.replyInChat)assert.ok((await page.locator('.window article.post:not(.mine) .bubble').allInnerTexts()).some(t=>t.includes(text)))
  assert.match(await task.locator('[aria-label="AI 管理员验收记录"]').innerText(),/第 \d+ 次验收/)
  if(restart)assert.equal(hash(text),info.reportHash)
  else{info.reportHash=hash(text);await shot('delivered');writeFileSync(join(folder,'report.txt'),text,{mode:0o600})}
  // Saving a copy is a user action after automatic delivery. Never touch the
  // real workspace. Check both the physical file and the committed milestone.
  if(saveFile){
    if(!restart){
      assert.deepEqual(readdirSync(workspace),[])
      await button(task,'另存到工作区').click()
      const save=page.locator('dialog[open]').last()
      await save.getByLabel('新文件名').fill(filename)
      assert.ok((await save.innerText()).includes(workspace))
      await button(save,'确认写入').click()
    }
    await task.getByText('工作区文件 · '+filename,{exact:false}).waitFor()
    assert.deepEqual(readdirSync(workspace),[filename])
    const markdown=readFileSync(join(workspace,filename),'utf8')
    assert.ok(markdown.length>25)
    if(item.id===6){
      assert.match(markdown,/弱网/)
      assert.match(markdown,/17|85%/)
    }
    if(restart)assert.equal(hash(markdown),info.savedHash)
    else{info.savedHash=hash(markdown);await shot('saved')}
  }
  await button(task,'执行流程').click()
  const view=dialog('执行流程')
  await view.locator('.guide .jump').click()
  await view.locator('.inspector .copy').last().waitFor()
  assert.equal(await view.locator('.inspector .copy').count(),2)
  await shot(restart?'restart-receipt':'receipt')
  await view.locator('[data-flow-id][aria-pressed=true]').click()
  await view.locator('.tree').evaluate(el=>el.scrollTop=0)
  if(!restart)await shot('flow')
  await button(view,'全部展开').click()
  const records=await view.locator('[data-flow-id]').allInnerTexts()
  if(saveFile)assert.equal(records.filter(s=>s.includes('已保存到工作区')).length,1)
  if(restart)assert.deepEqual(records,info.flow)
  else info.flow=records
  await close('执行流程')
  await close('任务详情')
  log(restart?'重启复核通过':'群聊、正式成果、验收回执及流程核对通过',records.length)
}
log('测试输出',folder)
try{
  await start()
  await configure()
  await prepare()
  await exercise()
  await verify(false)
  await app.close()
  app=undefined
  await start()
  await verify(true)
  assert.deepEqual(errors,[])
  assert.ok(info.delivery.some(v=>v.includes('成果已交付到任务详情')),'流程图缺少任务详情交付记录')
  if(item.replyInChat)assert.ok(info.delivery.some(v=>v.includes('答复发送到群聊')),'流程图缺少已回群记录')
  info.passed=true
}catch(e){
  await shot('stopped').catch(()=>{})
  if(page&&!page.isClosed())info.stepsAtFailure=await page.locator('[data-flow-id]').allInnerTexts().catch(()=>[])
  throw e
}finally{
  writeFileSync(join(folder,'result.json'),JSON.stringify(info,null,2))
  try{await app?.close()}finally{home.remove()}
}
