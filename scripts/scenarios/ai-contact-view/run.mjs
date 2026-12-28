// Windows, Node 24. Use --in-process for a browser without loopback access. No fabricated responses.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { installation } from '../../../src/host/config.ts'
import { listenHost } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { createCloud } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const repo=resolve(import.meta.dirname,'../../..')
const inProcess=process.argv.includes('--in-process')
const root=join(repo,'artifacts','ai-contact-view')
mkdirSync(root,{recursive:true})
assert.equal(realpathSync.native(root),root)
const output=mkdtempSync(join(root,'run-'))
const scratch=mkdtempDisposableSync(join(root,'private-'))
const tmp=scratch.path
assert.ok(tmp.startsWith(join(root,'private-')) && realpathSync.native(tmp)===tmp)
process.env.TMPDIR=process.env.TMP=process.env.TEMP=tmp
delete process.env.MAXFO_VECTORS_FILE
const cleanup=new AsyncDisposableStack()
cleanup.defer(async()=>{
  for (let i=0;;i++) {
    try { scratch.remove(); return } catch (error) {
      if (i>=8 || !['EPERM','EBUSY','ENOTEMPTY'].includes(error.code)) throw error
      await new Promise(r=>setTimeout(r,400))
    }
  }
})
const stamp=()=>new Date().toISOString()
const hash=b=>createHash('sha256').update(b).digest('hex')
const relevantFiles=['view.ts','style.css','components/MemberLabel.vue','components/CreateSheet.vue','components/Contacts.vue','components/ConversationList.vue','components/ChatWindow.vue','components/RoomInfo.vue','components/ForwardSheet.vue','../src/cloud/chat/contacts.ts','../src/cloud/chat/types.ts','../src/shared/api.ts']
const fingerprints=()=>Object.fromEntries(relevantFiles.map(file=>[file,hash(readFileSync(join(repo,'ui',file)))]))
const trace={started:stamp(),driver:hash(readFileSync(import.meta.filename)),node:process.version,viewport:{width:1420,height:900},
  method:inProcess?'浏览器真实操作，Playwright 在进程内把请求交给三个真实 Session，共用内存 SQLite 云。未经过 HTTP 监听器。':
    '浏览器真实操作，独立 Vite 构建和三个本机宿主，共用内存 SQLite 云。无页面或接口数据注入。',sources:fingerprints(),events:[],shots:[],failures:[]}
const states={}, pages={}
let stage='准备'
const step=name=>{stage=name;console.log(name)}
console.log(output)
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const dialog=p=>p.locator('dialog[open]').last()
const shown=loc=>loc.waitFor({state:'visible'})
const gone=loc=>loc.waitFor({state:'hidden'})
const nav=(p,name)=>button(p.getByRole('navigation'),name).click()
const entry=(p,name)=>p.locator('.directory .line').filter({has:p.locator('[title="'+name+'"],b:text-is("'+name+'")')})
async function status(p,name,expected) {
  await shown(entry(p,name).getByText(expected,{exact:true}))
  await entry(p,name).click()
  await shown(p.locator('.hero').getByText(expected,{exact:true}))
  assert.equal(await button(p,'发消息').isEnabled(),expected==='可私聊')
}
const poll=async p=>{
  const result=p.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action==='state')
  await p.evaluate(()=>window.dispatchEvent(new Event('online')))
  await result
}
async function launch(){
  const options={headless:true,downloadsPath:tmp,args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']}
  if(process.env.MAXFO_TEST_BROWSER) return chromium.launch({...options,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors=[]
  for(const channel of ['chrome','msedge',undefined]){
    try{return await chromium.launch({...options,channel})}catch(err){errors.push(err)}
  }
  throw new AggregateError(errors,'未找到本机浏览器')
}
async function shot(key,file){
  const p=pages[key]
  assert.equal(await p.locator('.secret,.mf-secret,input[type=password]').count(),0)
  await p.mouse.move(1,1)
  await p.evaluate(()=>document.fonts.ready)
  const png=await p.screenshot({animations:'disabled'})
  writeFileSync(join(output,file+'.png'),png,{flag:'wx'})
  const labels=await p.locator('.directory .line .member-label,.card .link .member-label,.list .item strong,.heading h2,.info .member .m-grow,article strong,.audience').evaluateAll(items=>items.map(el=>{
    const label=el.textContent.trim(), box=el.getBoundingClientRect()
    const parts=[...el.querySelectorAll('.owner,.tag')].map(part=>{
      const r=part.getBoundingClientRect()
      return {text:part.textContent,width:part.clientWidth,content:part.scrollWidth,
        visible:r.width>0 && r.height>0 && r.left>=box.left-0.5 && r.right<=box.right+0.5 && r.right<=innerWidth && r.top>=box.top-0.5 && r.bottom<=box.bottom+0.5 && part.scrollWidth<=part.clientWidth}
    })
    return {label,width:el.clientWidth,content:el.scrollWidth,parts,title:el.title||el.closest('[title]')?.title||null,
      area:el.closest('.directory')?'contacts':el.closest('.list')?'rooms':el.closest('.heading')?'heading':el.closest('.info')?'participants':el.closest('dialog')?'forward':'other'}
  }))
  const directory=await p.locator('.directory .line:has(.member-label)').evaluateAll(rows=>rows.map(row=>({
    name:row.querySelector('.member-label').textContent,status:row.querySelector('small')?.innerText
  })))
  trace.shots.push({key,file,stage,at:stamp(),sha256:hash(png),labels,directory,viewport:p.viewportSize(),
    card:await p.locator('.hero h2').textContent({timeout:100}).catch(()=>undefined),
    text:await p.locator('body').innerText(),state:structuredClone(states[key])})
  console.log(file)
  return trace.shots.at(-1)
}
async function install(key,browser,cloud,webRoot){
  const setup=installation(join(tmp,key),'embedded')
  cleanup.defer(()=>setup.master.fill(0))
  function open(){
    const session=new Session(setup,cloud)
    return {close:()=>session.close(),async call(action,input){
      const keep=!['state','draft','read','history.page','register','login'].includes(action)
      const event={key,stage,action,at:stamp()}
      if(['agent.link','agent.grant','agent.respond','agent.revoke','create'].includes(action)){
        const {kind,agentIds,memberIds,fromAgentId,toAgentId,mode,allow,agentId,accept,id}=input
        event.selection={kind,agentIds,memberIds,fromAgentId,toAgentId,mode,allow,agentId,accept,id}
      }
      try{
        const response=await session.call(action,input)
        const d=response.data
        if(d?.session) states[key]={accountId:d.session.accountId,username:d.session.username,friends:d.friends,
          agents:d.agents,links:d.links,activeId:d.activeId,rooms:d.conversations.map(({id,kind,agentIds,memberIds,ownerId,title})=>({id,kind,agentIds,memberIds,ownerId,title}))}
        if(keep) trace.events.push({...event,ok:true})
        return response
      }catch(e){if(keep)trace.events.push({...event,ok:false,error:e.message});throw e}
    }}
  }
  const app=inProcess ? {url:'https://member-choice.invalid',...open()} : await listenHost({port:0,webRoot,open})
  cleanup.defer(()=>app.close())
  if(!inProcess)assert.match(app.url,/^http:\/\/127\.0\.0\.1:\d+$/)
  const c=await browser.newContext({viewport:trace.viewport,locale:'zh-CN',serviceWorkers:'block'})
  await c.route('**/*',async r=>{
    const url=new URL(r.request().url())
    if(!inProcess && (url.origin===app.url || ['data:','blob:'].includes(url.protocol)))return r.continue()
    if(inProcess && url.origin===app.url){
      if(url.pathname==='/api' && r.request().method()==='POST'){
        const {action,input}=r.request().postDataJSON()
        try { return r.fulfill({json:await app.call(action,input)}) }
        catch(error){return r.fulfill({status:400,json:{error:error.message}})}
      }
      if(r.request().method()==='GET' && /^\/(?:assets\/[a-zA-Z0-9_-]+\.(?:js|css)|mark\.svg)?$/.test(url.pathname))
        return r.fulfill({path:join(webRoot,url.pathname==='/'?'index.html':url.pathname)})
    }
    trace.failures.push({key,type:'non-local HTTP'})
    return r.abort()
  })
  await c.routeWebSocket('**/*',ws=>{trace.failures.push({key,type:'websocket'});return ws.close()})
  const p=pages[key]=await c.newPage()
  p.setDefaultTimeout(26000)
  p.on('pageerror',e=>trace.failures.push({key,type:'page',message:e.message}))
  await p.goto(app.url)
  return p
}
async function register(p,name){
  await button(p,'注册账号').click()
  await p.locator('[name=username]').fill(name)
  await p.locator('[name=password]').fill(randomUUID())
  await button(p,'注册并登录').click()
  await button(p,'进入协作台').click()
  await shown(p.getByRole('navigation',{name:'主要功能'}))
}
async function createBot(p,name,shared=true){
  await nav(p,'通讯录')
  await button(p.locator('.contacts aside'),'创建智能体').click()
  await dialog(p).getByPlaceholder('为智能体取个名字').fill(name)
  await dialog(p).getByPlaceholder('例如，产品分析师').fill('校对员')
  await dialog(p).getByRole('checkbox',{name:'允许真人好友查看名片'}).setChecked(shared)
  await button(dialog(p),'创建').click()
  await gone(dialog(p))
  await shown(p.locator('.heading h2').filter({hasText:name}))
}
async function befriend(a,b,who){
  await nav(a,'通讯录')
  await nav(b,'通讯录')
  await button(a.locator('.contacts aside'),'添加好友').click()
  await dialog(a).getByPlaceholder('输入完整账号').fill(who)
  await button(dialog(a),'搜索').click()
  await button(dialog(a),'发送申请').click()
  await gone(dialog(a))
  await poll(b)
  await button(b,'接受').click()
  await shown(entry(b,'许言'))
  await poll(a)
  await shown(entry(a,who))
}
async function grant(b,name,allow=true){
  await nav(b,'通讯录')
  await entry(b,name).click()
  await button(b,'管理授权').click()
  await dialog(b).getByLabel('选择好友').selectOption({label:'许言'})
  await dialog(b).getByLabel('权限').selectOption('chat')
  await button(dialog(b),allow?'同意授权':'撤销所选权限').click()
  await shown(dialog(b).getByRole('status'))
  await button(dialog(b),'关闭').click()
}
async function chat(a,name){
  await nav(a,'通讯录')
  await entry(a,name).click()
  await button(a,'发消息').click()
  await shown(a.locator('.heading h2').filter({hasText:name}))
  assert.equal(await a.locator('.heading h2').textContent(),name)
}
async function journey(a,b,c){
  step('三个真实本地账号和同名智能体')
  await Promise.all([[a,'许言'],[b,'陈悦'],[c,'林舟']].map(async([p,name])=>{await register(p,name);await createBot(p,'晓衡')}))
  await createBot(c,'保密助手',false)
  step('真人好友与开放名片')
  await befriend(a,b,'陈悦')
  await befriend(a,c,'林舟')
  await entry(a,'晓衡').click()
  const before=await shot('A','01-directory')
  assert.equal(states.A.friends.length,2)
  assert.equal(states.A.links.length,0)
  assert.equal(states.A.agents.some(bot=>bot.name==='保密助手'),false)
  for(const name of ['真人好友 · 2','我的智能体 · 1','好友的智能体 · 2','暂无可查看的 AI 好友关系'])assert.ok(before.text.includes(name),name)
  assert.deepEqual(before.directory.map(row=>row.name).sort(),['晓衡','晓衡@陈悦','晓衡@林舟'].sort())
  step('名片可见但未授权的私聊')
  await status(a,'晓衡@林舟','私聊未授权')
  assert.equal(trace.events.some(t=>t.key==='A'&&t.action==='create'),false)
  await shot('A','02-denied')
  step('仅给陈悦的同名 AI 授予真人对话权限')
  await grant(b,'晓衡')
  await poll(a)
  await status(a,'晓衡@陈悦','可私聊')
  await shot('A','03-granted')
  await chat(a,'晓衡@陈悦')
  await button(a,'会话信息').click()
  await shown(a.locator('.info .member').filter({hasText:'晓衡@陈悦'}))
  await shot('A','04-chat')
  step('自己的 AI 单独向林舟的 AI 申请互聊')
  await nav(a,'通讯录')
  await entry(a,'晓衡').click()
  await button(a.locator('.contacts aside'),'添加 AI 好友').click()
  await dialog(a).getByLabel('我的智能体').selectOption({label:'晓衡 · 校对员'})
  const to=dialog(a).getByLabel('对方智能体')
  trace.linkOptions=await to.locator('option').allTextContents()
  await to.selectOption(await to.locator('option').filter({hasText:'晓衡@林舟'}).getAttribute('value'))
  await shot('A','05-request')
  await button(dialog(a),'发送申请').click()
  await gone(dialog(a))
  await shot('A','06-pending')
  assert.equal(await a.locator('.card .link').count(),0)
  await poll(c)
  await entry(c,'好友申请').click()
  await shown(button(c,'同意'))
  await shot('C','07-approve')
  await button(c,'同意').click()
  await gone(button(c,'同意'))
  await poll(a)
  await shown(a.locator('.card .link').filter({hasText:'晓衡@林舟'}))
  await shown(entry(a,'晓衡@林舟').getByText('私聊未授权'))
  const after=await shot('A','08-accepted')
  assert.equal(after.state.links.filter(l=>l.status==='accepted').length,1)
  assert.equal(await a.locator('.card .link').count(),1)
  assert.equal(await a.locator('.card .link').filter({hasText:'陈悦'}).count(),0)
  // chat.create orders the pair by generated agent ID, not by who made the request.
  const {fromAgentId,toAgentId}=after.state.links.find(l=>l.status==='accepted')
  const pairTitle=[fromAgentId,toAgentId].sort().map(id=>id===fromAgentId?'晓衡':'晓衡@林舟').join(' ⇄ ')
  await button(a,'查看互聊').click()
  await shown(a.locator('.heading h2').filter({hasText:pairTitle}))
  await button(a,'会话信息').click()
  await shown(a.locator('.info .member').filter({hasText:'晓衡@林舟'}))
  await shot('A','09-mutual-chat')
  step('检索后缀和同名会话')
  await nav(a,'通讯录')
  await a.getByLabel('搜索联系人').fill('@陈悦')
  await shown(entry(a,'晓衡@陈悦'))
  assert.equal(await entry(a,'晓衡@林舟').count(),0)
  await shot('A','10-search-contact')
  await nav(a,'最近')
  await a.getByLabel('搜索会话').fill('晓衡')
  await shown(a.locator('.list .item strong').filter({hasText:'晓衡@林舟'}))
  assert.equal(await a.locator('.list .item').count(),3)
  await shot('A','11-search-all')
  await a.getByLabel('搜索会话').fill('@陈悦')
  assert.equal(await a.locator('.list .item').count(),1)
  await a.locator('.list .item').click()
  await shown(a.locator('.heading h2').filter({hasText:'晓衡@陈悦'}))
  await shot('A','12-search-room')
  step('陈悦建项目群并邀请许言与自己的智能体')
  await nav(b,'最近')
  await button(b,'新建').click()
  await button(b.locator('.menu'),'新建项目群').click()
  await dialog(b).getByPlaceholder('输入群名称').fill('周报校对')
  for(const name of ['许言','晓衡'])await dialog(b).locator('label').filter({hasText:name}).locator('input').check()
  await dialog(b).getByRole('checkbox',{name:/允许加入者/}).check()
  await button(dialog(b),'创建').click()
  await gone(dialog(b))
  await poll(a)
  await nav(a,'群聊')
  await a.locator('.list .item').filter({hasText:'周报校对'}).click()
  await shown(a.locator('.info .member').filter({hasText:'晓衡@陈悦'}))
  await shot('A','13-group-members')
  step('真人消息的转发目标与接收成员预览，取消发送')
  await chat(a,'陈悦')
  const msg='周报校对时间改为周三。'
  await a.getByLabel('输入消息').fill(msg)
  await button(a,'发送').click()
  const post=a.locator('article.mine').filter({hasText:msg})
  await post.hover()
  await button(post,'转发摘要').click()
  const targets=dialog(a).getByLabel('转发到')
  trace.targets=await targets.locator('option').allTextContents()
  for(const label of ['晓衡@陈悦','周报校对']){
    const option=targets.locator('option').filter({hasText:label})
    await targets.selectOption(await option.getAttribute('value'))
    await shown(dialog(a).locator('.audience').filter({hasText:'晓衡@陈悦'}))
    await shot('A',label==='周报校对'?'15-forward-group':'14-forward-bot')
  }
  await button(dialog(a),'取消').click()
  assert.equal(trace.events.filter(t=>t.action==='forward').length,0)
  step('检查较长的同名智能体在列表中的实际可见宽度')
  const long='公司年度财务报告中英文校对与数据比对专员'
  await Promise.all([createBot(b,long),createBot(c,long)])
  await nav(a,'通讯录')
  await poll(a)
  await a.getByLabel('搜索联系人').fill(long)
  await shown(entry(a,long+'@陈悦'))
  await shown(entry(a,long+'@林舟'))
  await entry(a,long+'@林舟').click()
  await shot('A','16-long-names')
  await a.setViewportSize({width:960,height:760})
  await shot('A','25-compact-directory')
  await a.setViewportSize(trace.viewport)
  step('另给林舟的同名 AI 授权，确认两个外部会话均可分别打开')
  await grant(c,'晓衡')
  await poll(a)
  await a.getByLabel('搜索联系人').fill('')
  await chat(a,'晓衡@林舟')
  await nav(a,'AI')
  await a.getByLabel('搜索会话').fill('晓衡')
  await shot('A','17-two-owners')
  assert.deepEqual((await a.locator('.list .item strong').allTextContents()).sort(),['晓衡','晓衡@陈悦','晓衡@林舟'].sort())
  step('撤销林舟授权但保留 AI 互聊')
  await grant(c,'晓衡',false)
  await poll(a)
  await nav(a,'通讯录')
  await status(a,'晓衡@林舟','私聊未授权')
  await shot('A','32-revoked-card')
  await entry(a,'林舟').click()
  await shown(a.locator('.card .line').filter({hasText:'晓衡@林舟'}).getByText('私聊未授权'))
  await shot('A','33-shared-cards')
  await entry(a,'晓衡').click()
  await shown(a.locator('.card .link').filter({hasText:'晓衡@林舟'}))
  const revoked=await shot('A','18-revoked')
  const target=revoked.state.agents.find(bot=>bot.ownerName==='林舟'&&bot.name==='晓衡')
  assert.ok(target)
  assert.equal(revoked.state.rooms.some(r=>r.kind==='ai'&&r.agentIds.includes(target.id)),false)
  assert.ok(revoked.state.rooms.some(r=>r.kind==='agent'&&r.agentIds.includes(target.id)))
  await button(a,'查看互聊').click()
  await shown(a.locator('.heading h2').filter({hasText:pairTitle}))
  await shot('A','34-mutual-after-revoke')
  step('同名长名称进入会话、参与者和转发预览')
  await Promise.all([grant(b,long),grant(c,long)])
  await poll(a)
  await chat(a,long+'@陈悦')
  await chat(a,long+'@林舟')
  await nav(a,'AI')
  await a.getByLabel('搜索会话').fill(long)
  assert.equal(await a.locator('.list .item').count(),2)
  await button(a,'会话信息').click()
  await shown(a.locator('.info .member').filter({hasText:long+'@林舟'}))
  await shot('A','19-long-rooms')
  await a.setViewportSize({width:960,height:760})
  await shot('A','26-compact-rooms')
  await a.setViewportSize(trace.viewport)
  await a.getByLabel('搜索会话').fill('@陈悦')
  await a.locator('.list .item').filter({hasText:long+'@陈悦'}).click()
  await shown(a.locator('.heading h2').filter({hasText:long+'@陈悦'}))
  await shot('A','20-long-search')
  await nav(a,'真人')
  await a.locator('.list .item').filter({hasText:'陈悦'}).click()
  await post.hover()
  await button(post,'转发摘要').click()
  const extendedTargets=dialog(a).getByLabel('转发到')
  for (const owner of ['陈悦','林舟']) {
    const option=extendedTargets.locator('option').filter({hasText:long+'@'+owner})
    await extendedTargets.selectOption(await option.getAttribute('value'))
    await shown(dialog(a).locator('.audience').filter({hasText:long+'@'+owner}))
    await shot('A',owner==='陈悦'?'21-forward-first':'22-forward-second')
  }
  await button(dialog(a),'取消').click()
  step('一个主人用相同名称和岗位创建两个不同的智能体')
  await createBot(b,'晓衡')
  await poll(a)
  await nav(a,'通讯录')
  await a.getByLabel('搜索联系人').fill('晓衡@陈悦')
  const duplicate=a.locator('.directory .line').filter({hasText:'晓衡@陈悦'})
  await shown(duplicate.nth(1))
  assert.equal(await duplicate.count(),2)
  await duplicate.nth(0).click()
  await shot('A','23-same-owner')
  await duplicate.nth(1).click()
  await shot('A','24-same-owner')
  await a.setViewportSize({width:960,height:760})
  await shot('A','35-compact-twins')
  await a.setViewportSize(trace.viewport)
  await button(a.locator('.contacts aside'),'添加 AI 好友').click()
  await dialog(a).getByLabel('我的智能体').selectOption({label:'晓衡 · 校对员'})
  const duplicateOptions=dialog(a).getByLabel('对方智能体').locator('option').filter({hasText:'晓衡@陈悦'})
  await duplicateOptions.nth(1).waitFor({state:'attached'})
  trace.sameOwnerOptions=await duplicateOptions.evaluateAll(options=>options.map(o=>({text:o.textContent,id:o.value})))
  const twins=states.A.agents.filter(bot=>bot.ownerName==='陈悦' && bot.name==='晓衡')
  assert.equal(twins.length,2)
  assert.equal(new Set(trace.sameOwnerOptions.map(o=>o.text)).size,2)
  const label=bot=>'晓衡@陈悦（'+(twins.some(other=>other.id!==bot.id && other.id.endsWith(bot.id.slice(-8)))?bot.id:bot.id.slice(-8))+'）'
  for(const bot of twins){
    assert.equal(trace.sameOwnerOptions.find(o=>o.id===bot.id).text,label(bot)+' · 校对员')
    await dialog(a).getByLabel('对方智能体').selectOption(bot.id)
    await shown(dialog(a).locator('p').filter({hasText:label(bot)}))
  }
  await shot('A','27-pair-confirmation')
  await button(dialog(a),'取消').click()
  const permitted=twins.find(bot=>bot.canChat),other=twins.find(bot=>!bot.canChat)
  assert.ok(permitted && other)
  await status(a,label(other),'私聊未授权')
  await status(a,label(permitted),'可私聊')
  await a.getByLabel('搜索联系人').fill(permitted.id.slice(-8))
  assert.equal(await a.locator('.directory .member-label').count(),1)
  await shot('A','28-filtered-twin')
  await chat(a,label(permitted))
  await shot('A','29-twin-chat')
  assert.equal(states.A.rooms.find(r=>r.id===states.A.activeId).agentIds[0],permitted.id)
  await nav(b,'通讯录')
  const ownLabel=label(other).replace('@陈悦','')
  await entry(b,ownLabel).click()
  await button(b,'管理授权').click()
  await shown(dialog(b).locator('p').filter({hasText:ownLabel}))
  await shot('B','30-owner-confirmation')
  await button(dialog(b),'关闭').click()
  await nav(a,'真人')
  await a.locator('.list .item').filter({hasText:'陈悦'}).click()
  await post.hover()
  await button(post,'转发摘要').click()
  const targetOption=dialog(a).getByLabel('转发到').locator('option').filter({hasText:label(permitted)})
  const targetId=await targetOption.getAttribute('value')
  assert.equal(states.A.rooms.find(r=>r.id===targetId).agentIds[0],permitted.id)
  await dialog(a).getByLabel('转发到').selectOption(targetId)
  await shown(dialog(a).locator('.audience').filter({hasText:label(permitted)}))
  await shot('A','31-twin-forward')
  await button(dialog(a),'取消').click()
  assert.equal(trace.events.filter(t=>t.action==='agent.grant').length,5)
  assert.equal(trace.events.filter(t=>t.action==='agent.link').length,1)
  assert.equal(trace.events.filter(t=>t.action==='forward').length,0)
  assert.deepEqual(trace.failures,[])
}
try {
  const webRoot=join(tmp,'ui')
  await build({...config,configFile:false,root:join(repo,'ui'),cacheDir:join(tmp,'vite'),logLevel:'error',
    build:{...config.build,outDir:webRoot,emptyOutDir:false}})
  assert.deepEqual(trace.sources,fingerprints(),'构建中界面源文件发生变化，请重新运行')
  globalThis.fetch=async()=>{trace.failures.push('unexpected fetch'); throw Error('测试不允许外部请求')}
  const db=new SqliteStore()
  cleanup.defer(()=>db.close())
  const cloud=createCloud(db,{files:{objectRoot:join(tmp,'objects')}})
  const browser=await launch()
  cleanup.defer(()=>browser.close())
  trace.browser=browser.version()
  for(const key of ['A','B','C'])await install(key,browser,cloud,webRoot)
  cleanup.defer(()=>Promise.all(Object.values(pages).map(p=>p.context().close())))
  await journey(pages.A,pages.B,pages.C)
  trace.done=true
}catch(e){
  console.error(stage,e)
  trace.failure={stage,message:String(e).slice(0,500)}
  if(states.A?.agents.length)for(const key of Object.keys(pages)){
    if(!states[key]?.agents.length)continue
    try{const snap=await shot(key,'failure-'+key);console.log(key,snap.text.slice(-540))}catch{}
  }
  process.exitCode=1
}finally{
  trace.ended=stamp()
  writeFileSync(join(output,'evidence.json'),JSON.stringify(trace,null,2),{flag:'wx'})
  await cleanup.disposeAsync()
}
