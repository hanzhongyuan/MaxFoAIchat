import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import config from '../../../vite.config.ts'
import { createCloud } from '../../../src/cloud/index.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { installation } from '../../../src/host/config.ts'
import { listenHost, UserError } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { InProcessModel, localAnswers, fingerprint, writeNew } from '../../review/bridge.ts'

const repo = resolve(import.meta.dirname, '../../..')
export const archive = join(repo, 'artifacts', 'memory-browser-live')
const roles = ['extract','check','judge']
const tracked = ['send','memory.extract','memory.propose','memory.confirm','memory.save','memory.delete',
  'memory.history','project.revise','project.accept']
const allow = new Set([...tracked,'state','login','open','read','draft','history.page','records.list','skill.list'])
const now = () => new Date().toISOString()
export const sha = file => fingerprint(readFileSync(file))

async function launch(tmp) {
  const opts = { headless:true, downloadsPath:tmp, args:['--disable-background-networking','--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] }
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({...opts,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({...opts,channel}) } catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors, '需要本机 Chromium')
}

export async function run(plan, scenario) {
  mkdirSync(archive,{recursive:true})
  assert.equal(realpathSync.native(archive),archive)
  const dir = mkdtempSync(join(archive,'run-'))
  console.log('本次目录',dir)
  writeNew(join(dir,'plan.json'),plan)
  const sources = ['src/host/library.ts','src/host/extraction.ts','src/host/desk.ts','src/shared/api.ts','ui/host.ts','src/harness/memory/index.ts',
    'src/harness/memory/analysis.ts','ui/components/ChatWindow.vue','ui/components/Composer.vue',
    'ui/components/TaskDetail.vue','ui/features/MemoryPanel.vue','ui/impact/MemoryImpact.vue',
    'scripts/scenarios/memory-browser-live/harness.mjs','scripts/scenarios/memory-browser-live/run.mjs']
  const trace = { started:now(), node:process.version, plan:sha(join(dir,'plan.json')),
    files:Object.fromEntries(sources.map(f=>[f,sha(join(repo,f))])), ui:{}, actions:[], requests:[], steps:[], errors:[] }
  const stack = new AsyncDisposableStack()
  const scratch = mkdtempDisposableSync(join(archive,'private-'))
  const tmp = scratch.path
  assert.ok(realpathSync.native(tmp)===tmp && tmp.startsWith(join(archive,'private-')))
  stack.defer(async()=>{
    for (let i=0; ;i++) {
      try { scratch.remove(); return } catch(e) {
        if(i>8 || !['EBUSY','EPERM','ENOTEMPTY'].includes(e.code)) throw e
        await wait(350)
      }
    }
  })
  process.env.TMP = process.env.TEMP = process.env.TMPDIR = tmp
  delete process.env.MAXFO_VECTORS_FILE
  const pages = {}, state = {}, bridges = {}
  let stage = 'setup', scopeId
  const step = name => { stage=name; console.log('操作',name) }
  const respond = async (question,signal,commit) => {
    const prompt = question.input.messages[0].content
    const phase = prompt.includes('识别本段说话人')?'extract':prompt.includes('独立复核原段')?'check':
      prompt.includes('复核 proposed')?'compare':'chat'
    const role = ['extract','check'].includes(phase)?phase:'judge'
    const row = { stage,phase,role,at:now(),ref:question.ref,reply:question.reply }
    trace.requests.push(row)
    console.log('软件发出请求',role,phase,question.reply)
    return bridges[role](question,signal,commit)
  }
  const model = new InProcessModel(['auxiliary'],Object.assign(respond,{answerBinding:'sha256-capture-v1'}))
  const snapshot = data => ({
    accountId:data.session?.accountId, activeId:data.activeId,
    memories:data.memories.filter(m=>m.scopeId===scopeId),
    tasks:data.projects.find(p=>p.conversationId===scopeId)?.tasks.map(
      ({id,sourceMessageId,title,status,reason,text,version,impact,revisionDiff}) =>
        ({id,sourceMessageId,title,status,reason,text,version,impact,revisionDiff})) ?? [],
  })
  async function capture(who,name,extra={}) {
    const page=pages[who]
    assert.ok(state[who]?.accountId && await page.locator('.secret,.mf-secret,input[type=password]').count()===0)
    await page.mouse.move(1,1)
    const screen = await page.locator('body').innerText()
    const buttons = await page.getByRole('button').evaluateAll(nodes=>nodes.map(n=>({
      name:n.getAttribute('aria-label')||n.innerText, disabled:n.disabled })))
    const bytes=await page.screenshot({animations:'disabled'})
    writeFileSync(join(dir,name+'.png'),bytes,{flag:'wx'})
    trace.steps.push({name,who,stage,at:now(),screen,buttons,image:fingerprint(bytes),host:structuredClone(state[who]),extra})
    console.log('已取证',name)
  }
  try {
    for(const role of roles) {
      const path=join(dir,role)
      mkdirSync(path)
      bridges[role]=localAnswers(path)
    }
    const webRoot=join(tmp,'dist')
    await build({...config,configFile:false,root:join(repo,'ui'),cacheDir:join(tmp,'cache'),logLevel:'error',
      build:{...config.build,outDir:webRoot,emptyOutDir:false}})
    for(const f of readdirSync(webRoot,{recursive:true,withFileTypes:true})) {
      if(f.isFile()) trace.ui[join(f.parentPath,f.name).slice(webRoot.length+1)]=sha(join(f.parentPath,f.name))
    }
    trace.vectors=embeddingInfo()
    assert.equal(trace.vectors.kind,'builtin')
    globalThis.fetch = async()=>{trace.errors.push('host external request');throw Error('仅接受进程内模型')}
    const db=new SqliteStore()
    stack.defer(()=>db.close())
    const cloud=createCloud(db,{files:{objectRoot:join(tmp,'objects')}})
    const browser=await launch(tmp)
    trace.browser=browser.version()
    stack.defer(()=>browser.close())
    const device={}
    for(const [who,username] of Object.entries(plan.people)) {
      const settings=installation(join(tmp,who),'embedded')
      stack.defer(()=>settings.master.fill(0))
      settings.modelPort={fetch:model.fetch,timeoutMs:180000}
      const setup=new Session(settings,cloud)
      stack.defer(()=>device[who]?.ready ? undefined : setup.close())
      const password=randomUUID()
      const {data}=await setup.call('register',{username,password})
      const accountId=data.session.accountId
      await setup.call('settings.save',{settings:{...data.settings,notifications:false,model:{
        ...data.settings.model,provider:'local',roles:['chat','memory'],endpoint:model.endpoint,model:model.name}}})
      device[who]={settings,username,password,accountId,setup}
    }
    const {owner,member}=device
    await owner.setup.call('friend.request',{username:member.username})
    const request=(await member.setup.call('state',{})).data.requests.find(r=>r.from.accountId===owner.accountId)
    await member.setup.call('friend.respond',{requestId:request.id,accept:true})
    const agent=(await owner.setup.call('agent.create',{name:plan.agent,shared:true})).data.agents.find(a=>a.ownerId===owner.accountId)
    scopeId=(await owner.setup.call('create',{kind:'project',title:plan.title,memberIds:[member.accountId],
      agentIds:[agent.id]})).data.activeId
    trace.room={scopeId,owner:owner.accountId,member:member.accountId,agentId:agent.id}
    for(const item of Object.values(device)) {
      await item.setup.close()
      item.ready=true
    }
    for(const [who,{settings,username,password}] of Object.entries(device)) {
      const server=await listenHost({webRoot,open:()=>{
        const session=new Session(settings,cloud)
        return {close:()=>session.close(),async call(action,input) {
          if(!allow.has(action) || input.deliveryGrantId || input.relayDisclosure!==undefined) {
            trace.errors.push({who,action})
            throw new UserError('仅开放本次测试功能')
          }
          const start=trace.requests.length
          try {
            const response = await session.call(action,input)
            if(response.data.session) state[who]=snapshot(response.data)
            if(tracked.includes(action)) trace.actions.push({who,stage,action,input,at:now(),start,
              end:trace.requests.length,ok:true,result:action.startsWith('memory.')?response.result:undefined,host:state[who]})
            return response
          } catch (error) {
            if(tracked.includes(action)) trace.actions.push({who,stage,action,input,at:now(),start,
              end:trace.requests.length,ok:false,error:error.message})
            throw error
          }
        }}
      }})
      stack.defer(()=>server.close())
      const context=await browser.newContext({viewport:{width:1500,height:1000},locale:'zh-CN',
        serviceWorkers:'block',acceptDownloads:false})
      await context.route('**/*',route=>{
        const url=new URL(route.request().url())
        if(url.origin===server.url || ['blob:','data:'].includes(url.protocol)) return route.continue()
        trace.errors.push('external browser request')
        return route.abort()
      })
      await context.routeWebSocket('**/*',ws=>{trace.errors.push('socket');return ws.close()})
      const page=pages[who]=await context.newPage()
      page.setDefaultTimeout(18000)
      page.on('pageerror',e=>trace.errors.push({who,message:e.message}))
      page.on('requestfailed',r=>{
        if(r.url().endsWith('/api')) trace.errors.push({who,action:r.postDataJSON().action,reason:r.failure().errorText})
      })
      await page.goto(server.url)
      await page.locator('[name=username]').fill(username)
      await page.locator('[name=password]').fill(password)
      await page.getByRole('button',{name:'登录',exact:true}).click()
      await page.locator('.list .item').filter({hasText:plan.title}).first().click()
      await page.locator('.heading h2').filter({hasText:plan.title}).waitFor()
      await page.getByLabel('输入消息',{exact:true}).waitFor()
    }
    stack.defer(()=>model.close())
    await scenario({...pages,dir,state,trace,step,capture,scopeId})
    trace.complete=true
  } catch(error) {
    trace.failure={stage,error:String(error).slice(0,900)}
    console.error(stage,error)
    for (const who of Object.keys(pages)) {
      await capture(who,'failure-'+who).catch(()=>{})
      console.log(who,trace.steps.at(-1)?.screen.slice(-700))
    }
    process.exitCode=1
  } finally {
    model.close()
    for(const row of trace.requests) {
      row.transmission=model.transmissionId(row.ref)
      row.raw=model.captureHash(row.ref)
      row.digest=model.receipts.find(r=>r.ref===row.ref)?.digest
    }
    for(const role of Object.keys(bridges)) writeNew(join(dir,role,'DONE'),'完成\n')
    trace.ended=now()
    writeNew(join(dir,'evidence.json'),trace)
    await stack.disposeAsync()
    console.log('已关闭本机测试环境',dir)
  }
}
