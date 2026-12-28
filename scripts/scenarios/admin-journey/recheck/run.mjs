import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempDisposableSync,mkdtempSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {chromium} from 'playwright-core'
import {build} from 'vite'
import config from '../../../../vite.config.ts'
import {createCloud} from '../../../../src/cloud/index.ts'
import {installation,digest} from '../../../../src/host/config.ts'
import {listenHost,UserError} from '../../../../src/host/http.ts'
import {Session} from '../../../../src/host/session.ts'
import {SqliteStore} from '../../../../src/kernel/store/index.ts'
import {writeNew,fingerprint} from '../../../review/bridge.ts'
import {endpoint,model,makePort,timeoutMs} from '../port.mjs'
import {actor,scenarios,checkpoints,goal,note} from './scenarios.mjs'

delete process.env.MAXFO_VECTORS_FILE
const root=resolve('artifacts/admin-journey')
const folder='scripts/scenarios/admin-journey/recheck/'
const hash=f=>fingerprint(readFileSync(f))
const frozen='b69ea13131c96240c62ba6eb9259d1ecd3fdefa99e82b73686f87ab6e3328119'
assert.equal(hash(folder+'scenarios.mjs'),frozen)
const sources=['src/host/desk.ts','src/host/manager-post.ts','src/host/rooms.ts','src/host/intelligence.ts',
  'src/app/automation/manager-intent.ts','src/app/automation/index.ts','src/app/projects/review.ts','src/app/projects/index.ts',
  'ui/components/Composer.vue','ui/components/ChatWindow.vue','ui/components/TaskDetail.vue','vite.config.ts',
  folder+'run.mjs',folder+'scenarios.mjs','scripts/scenarios/admin-journey/port.mjs']
const inputs=Object.fromEntries(sources.map(f=>[f,hash(f)]))
mkdirSync(root,{recursive:true})
const dir=mkdtempSync(join(root,'integrated-'))
console.log('本轮独立目录',dir)
const save=(f,v)=>writeNew(join(dir,f),v)
const began=performance.now()
const stamp=()=>({wall:Date.now(),monotonic:Math.round(performance.now()-began)})
const start=stamp(), results=[],actions=[],errors=[],rooms={},sent={},pages={},current={},ids={},accounts={},endpoints={}
save('scenario.json',{start,node:process.version,scenarios,checkpoints,note,actor,goal,inputs})
const clean=new AsyncDisposableStack()
for(const sub of ['failure','live'])mkdirSync(join(dir,sub))
const failure=makePort(join(dir,'failure'),undefined,scenarios.blank.text,stamp)
const live=makePort(join(dir,'live'),undefined,'\u0000',stamp)
const port={timeoutMs,fetch:async(url,init)=>{
  const text=JSON.parse(init.body).messages.findLast(m=>m.role==='user').content
  return !failure.events.length&&text.includes(scenarios.blank.text)?failure.fetch(url,init):live.fetch(url,init)
}}
const button=(page,name)=>page.getByRole('button',{name,exact:true})
const hit=(page,name)=>button(page,name).click()
const allow=new Set(['login','logout','state','read','open','send','draft','history.page','project.retry'])
const team=['owner','member']
const all=Object.keys(scenarios)
const posts=page=>page.locator('article.post')
async function browserFor(tmp){
  const options={headless:true,env:{...process.env,TMP:tmp,TEMP:tmp},args:['--disable-background-networking','--disable-sync',
    '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']}
  const failures=[]
  for(const channel of ['chrome','msedge',undefined]){
    try{return await chromium.launch({...options,channel})}catch(error){failures.push(error.message)}
  }
  throw Error(failures.join('\n'))
}
async function run(){
  const tmp=clean.use(mkdtempDisposableSync(join(root,'scratch-')))
  const webRoot=join(tmp.path,'site')
  await build({...config,configFile:false,envFile:false,cacheDir:join(tmp.path,'vite'),logLevel:'error',
    build:{...config.build,outDir:webRoot,emptyOutDir:false}})
  const ui=Object.fromEntries(readdirSync(webRoot,{recursive:true,withFileTypes:true}).filter(r=>r.isFile())
    .map(r=>{const p=join(r.parentPath,r.name);return [p.slice(webRoot.length+1),hash(p)]}))
  save('build.json',ui)
  const db=new SqliteStore()
  clean.defer(()=>db.close())
  const cloud=createCloud(db,{files:{objectRoot:join(tmp.path,'objects')}})
  const setup={}
  const call=async(who,action,input={})=>(await setup[who].call(action,input)).data
  try{
    for(const who of team){
      const cfg=installation(join(tmp.path,who),'embedded')
      cfg.modelPort=port
      clean.defer(()=>cfg.master.fill(0))
      const username=(who==='owner'?'筹展人':'协展人')+randomUUID().slice(0,6),password=randomUUID()
      accounts[who]={username,password,cfg}
      setup[who]=new Session(cfg,cloud)
      const data=await call(who,'register',{username,password})
      ids[who]=data.session.accountId
      assert.ok(!data.agents.length&&!data.projects.length)
      await call(who,'settings.save',{settings:{...data.settings,notifications:false,
        model:{...data.settings.model,provider:'local',roles:['chat'],model,endpoint}}})
    }
    await call('owner','friend.request',{username:accounts.member.username})
    const request=(await call('member','state')).requests.find(r=>r.from.accountId===ids.owner)
    await call('member','friend.respond',{requestId:request.id,accept:true})
    const agent=(await call('owner','agent.create',{name:actor,role:'展签校对员',requestId:randomUUID()})).agents.find(a=>a.name===actor)
    ids.worker=agent.id
    for(const [key,{title}] of Object.entries(scenarios)){
      const state=await call('owner','create',{kind:'project',title,memberIds:[ids.member],agentIds:[agent.id],
        memoryHistory:true,goal,requestId:randomUUID()})
      const {id,ownerId,managerId,memberIds,agentIds}=state.conversations.find(c=>c.id===state.activeId)
      assert.ok(managerId&&memberIds.includes(ids.member)&&ownerId===ids.owner&&agentIds.includes(agent.id))
      rooms[key]={id,title,ownerId,memberIds,agentIds,managerId}
    }
  }finally{for(const session of Object.values(setup))await session.close()}
  const readOnly=new DatabaseSync(join(tmp.path,'owner','accounts',digest(JSON.stringify(ids.owner))+'.sqlite'),{readOnly:true})
  clean.defer(()=>readOnly.close())
  const groups=readOnly.prepare('SELECT value FROM kv WHERE bucket=? AND id=?')
  const observe=id=>{
    const {requests,tasks,events}=JSON.parse(groups.get(JSON.stringify('app.projects.groups'),JSON.stringify(id)).value)
    return {requests,events,tasks:tasks.map(({id,status,attempt,origin})=>({id,status,attempt,origin}))}
  }
  for(const who of team){
    const host=await listenHost({webRoot,open:()=>{
      const session=new Session(accounts[who].cfg,cloud)
      return {close:()=>session.close(),async call(action,input){
        if(!allow.has(action)||input.attachment||input.relayDisclosure||input.deliveryGrantId)
          throw new UserError('本轮只开放合成项目群的聊天、查看和重试')
        const reply=await session.call(action,input)
        const data=reply.data
        if(data?.session?.accountId===ids[who]){
          current[who]=data
          actions.push({...stamp(),who,action,online:data.online,room:data.activeId,
            ...(['send','project.retry'].includes(action)&&{input}),failure:failure.events.length,live:live.events.length})
        }
        return reply
      }}
    }})
    endpoints[who]=host.url
    clean.defer(()=>host.close())
  }
  clean.defer(()=>{live.close();failure.close()})
  const browser=await browserFor(tmp.path)
  clean.defer(()=>browser.close())
  for(const who of team){
    const context=await browser.newContext({serviceWorkers:'block',acceptDownloads:false,locale:'zh-CN',viewport:{width:1520,height:1010}})
    await context.route('**/*',route=>{
      const u=new URL(route.request().url())
      if(u.origin===endpoints[who]||['blob:','data:'].includes(u.protocol))return route.continue()
      errors.push('拦截外部访问')
      return route.abort()
    })
    await context.routeWebSocket('**/*',socket=>{errors.push('拦截 WebSocket');return socket.close()})
    const page=pages[who]=await context.newPage()
    page.setDefaultTimeout(22000)
    page.on('pageerror',err=>errors.push(err.name))
    page.on('response',res=>{if(!res.ok())errors.push([who,res.url().endsWith('/api')?res.request().postDataJSON().action:'asset',res.status()])})
    await page.goto(endpoints[who])
    await page.locator('[name=username]').fill(accounts[who].username)
    await page.locator('[name=password]').fill(accounts[who].password)
    await hit(page,'登录')
    await button(page,'新建').waitFor()
  }
  async function open(who,key){
    const page=pages[who]
    const {id,title}=rooms[key]
    if(current[who].activeId!==id||!await page.locator('.heading h2').filter({hasText:title}).isVisible()){
      await page.locator('button.item').filter({hasText:title}).click()
      await page.locator('.heading h2').filter({hasText:title}).waitFor()
    }
    assert.equal(current[who].activeId,id)
  }
  async function send(who,key,label,text,reply,assign=false){
    await open(who,key)
    const page=pages[who]
    if(reply){
      const row=posts(page).filter({hasText:reply}).last()
      await row.hover()
      await hit(row,'回复')
      await button(page,'取消回复').waitFor()
    }
    if(assign){
      await hit(page,'指派')
      await page.locator('.people button').filter({hasText:actor}).click()
    }
    const editor=page.getByLabel('输入消息',{exact:true})
    if(text.startsWith('@管理员 ')){
      await editor.pressSequentially('@管理员 ',{delay:35})
      await editor.pressSequentially(text.slice(5),{delay:3})
    }else await editor.fill(text)
    assert.equal(await editor.inputValue(),text)
    const [res]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action==='send'),
      hit(page,assign?'发送并派工':'发送')])
    assert.ok(res.ok())
    const {data}=await res.json()
    const m=data.messages.findLast(m=>m.mine&&m.text===text)
    assert.ok(m?.status==='sent'&&m.assigneeId===(assign?ids.worker:undefined))
    sent[label]={...stamp(),id:m.id,at:m.createdAt,who,key,replyTo:m.replyTo,assigneeId:m.assigneeId}
    await posts(page).filter({hasText:text}).last().waitFor()
    console.log('已发',label,sent[label].at)
  }
  async function snapshot(key,phase,images=[]){
    const room=rooms[key]
    const views={}
    for(const who of team){
      await open(who,key)
      const page=pages[who]
      await posts(page).filter({hasText:scenarios[key].text}).first().waitFor()
      const data=current[who]
      assert.ok(data.online&&data.activeId===room.id)
      const project=data.projects.find(p=>p.conversationId===room.id)
      views[who]={messages:data.messages,tasks:project?.tasks,screen:await posts(page).allInnerTexts(),...stamp()}
    }
    const name=key+'-'+phase
    const state={name,key,phase,room,views,diagnostic:observe(room.id),...stamp(),failure:failure.events.length,live:live.events.length}
    const result={name}
    save(name+'.json',state)
    result.json=hash(join(dir,name+'.json'))
    for(const who of images){
      const page=pages[who]
      assert.equal(await page.locator('.auth-form,input[type=password],.secret,.mf-secret').count(),0)
      const bytes=await page.screenshot({animations:'disabled'})
      writeFileSync(join(dir,name+'-'+who+'.png'),bytes,{flag:'wx'})
      result[who]=fingerprint(bytes)
    }
    results.push(result)
    console.log(name,views.owner.messages.map(m=>m.manager?'管理员':m.agentId?'AI':m.mine?'群主':'成员'),views.owner.tasks.map(t=>t.status))
    return state
  }
  const page=pages.owner
  for(const key of all){
    const c=scenarios[key]
    await send(c.by??'owner',key,key,c.text,undefined,c.assign)
    if(c.response)await send('member',key,'response',c.response,c.text)
    if(c.supplement){
      const prompt=posts(page).filter({hasText:'@群主'}).last()
      await prompt.waitFor({timeout:15000})
      await send('owner',key,'supplement',c.supplement,'@群主')
    }
    if(c.assign){
      if(!await page.locator('aside.right.wide').count())await hit(page,'任务')
      await page.locator('button.task').filter({hasText:c.text}).filter({hasText:/需处理|已暂停/}).waitFor()
      await delay(3800)
    }
    await snapshot(key,'sent',c.assign||c.supplement?['owner']:[])
    if(c.assign&&await page.locator('aside.right.wide').count())await hit(page,'任务')
  }
  const first=sent.owner.at, last=sent.supplement.at
  const until=target=>delay(Math.max(0,target-Date.now()))
  await until(first+checkpoints[0])
  for(const key of all)await snapshot(key,'before')
  await until(last+checkpoints[1])
  for(const key of all)await snapshot(key,'due',['owner',...(['member','answered','blank'].includes(key)?['member']:[])])
  await until(last+checkpoints[2])
  for(const key of all)await snapshot(key,'repeat')
  const c=scenarios.scope
  await send('owner','scope','assignment',c.assignment,c.supplement,true)
  await posts(page).filter({hasText:'候选稿已生成'}).last().waitFor({timeout:timeoutMs})
  await delay(1000)
  await snapshot('scope','assigned',['owner'])
  await open('owner','blank')
  if(!await page.locator('aside.right.wide').count())await hit(page,'任务')
  await page.locator('button.task').filter({hasText:scenarios.blank.text}).click()
  const dialog=page.locator('dialog[open]')
  await hit(dialog,'重试')
  await button(dialog,'验收通过').waitFor({timeout:timeoutMs})
  const candidate=await dialog.getByLabel('候选稿正文').innerText()
  await button(dialog,'关闭').last().click()
  await posts(page).filter({hasText:'候选稿已生成'}).last().waitFor({timeout:30000})
  await delay(1500)
  await snapshot('blank','retried',['owner','member'])
  save('trace.json',{start,end:stamp(),ids,sent,rooms,actions,errors,results,candidate,browser:browser.version(),
    changedDuringRun:sources.filter(f=>inputs[f]!==hash(f)),failure:failure.events.length,live:live.events.length})
}
try{await run()}catch(e){
  const screens={}
  for(const who of team)if(current[who])screens[who]=await pages[who]?.locator('body').innerText().catch(()=>undefined)
  save('INCOMPLETE.json',{error:e.message,actions,errors,results,screens,...stamp()})
  throw e
}finally{await clean.disposeAsync()}
console.log('已清理隔离构建和临时账号',dir)
