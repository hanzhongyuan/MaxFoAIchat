// The desktop renderer, two local hosts and the embedded collaboration service
// are unmodified. Only the model is answered through the existing file bridge.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempDisposableSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { LiveDeskBridge } from '../live-desk/bridge.ts'

const repo = resolve(import.meta.dirname,'../../..')
const base = join(repo,'artifacts','stop-private-trial')
const now = () => new Date().toISOString()
const sha = path => fingerprint(readFileSync(path))

function newBridge() {
  // LiveDeskBridge resolves 'artifacts/live-desk' relative to the current directory.
  const original = process.cwd()
  mkdirSync(base,{recursive:true})
  assert.equal(realpathSync.native(base),base)
  try {
    process.chdir(base)
    return new LiveDeskBridge()
  } finally { process.chdir(original) }
}

function view(s) {
  const { activeId, messages, conversations } = s
  const projects = s.projects.map(({conversationId,goal,goalVersion,status,tasks,events}) =>
    ({conversationId,goal,goalVersion,status,tasks,events}))
  const agents = s.agents.map(({id,name,manager,role})=>({id,name,manager,role}))
  return { username:s.session.username, accountId:s.session.accountId, activeId, messages, conversations, projects, agents }
}

async function launch(tmp) {
  const options = { headless:true, downloadsPath:tmp, args:['--disable-background-networking','--disable-sync',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] }
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({...options,channel}) }
    catch (e) { errors.push(e.message.slice(0,270)) }
  }
  throw Error(errors.join('\n'))
}

export async function run(journey) {
  const bridge = newBridge()
  const dir = bridge.outputDir
  console.log(dir)
  const scratch = mkdtempDisposableSync(join(base,'temp-'))
  const tmp = scratch.path
  assert.equal(realpathSync.native(tmp),tmp)
  const cleanup = new AsyncDisposableStack()
  cleanup.defer(async () => {
    for(let i=0; ; i++) {
      try { scratch.remove(); return }
      catch (e) {
        if (i>=10 || !['EBUSY','EPERM','ENOTEMPTY'].includes(e.code)) throw e
        await delay(400)
      }
    }
  })
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp
  delete process.env.MAXFO_VECTORS_FILE
  const trace = {started:now(),node:process.version,transport:'in-process Session.call via intercepted local page requests',
    viewport:{width:1480,height:996},source:{},
    actions:[],model:[],steps:[],errors:[]}
  const pages = {}, state = {}
  let stage = '构建应用'
  const step = name => { stage=name; console.log(name) }
  const shot = async (device,name) => {
    const page = pages[device]
    assert.ok(state[device])
    assert.equal(await page.locator('.secret,.mf-secret,input[type=password]').count(),0)
    await page.mouse.move(1,1)
    await page.evaluate(()=>document.fonts.ready)
    const path = join(dir,name+'.png')
    writeFileSync(path,await page.screenshot({animations:'disabled'}),{flag:'wx'})
    const record = {device,name,at:now(),stage,sha256:sha(path),body:await page.locator('body').innerText(),
      host:structuredClone(state[device]),model:structuredClone(trace.model)}
    trace.steps.push(record)
    writeNew(join(dir,name+'.json'),record)
    console.log(name)
    return record
  }
  try {
    for(const path of ['scripts/scenarios/stop-private-trial/harness.mjs','scripts/scenarios/stop-private-trial/run.mjs',
      'scripts/scenarios/live-desk/bridge.ts','ui/components/PrivateTasks.vue','ui/components/Tasks.vue',
      'src/app/automation/index.ts','src/host/desk.ts']) trace.source[path]=sha(join(repo,path))
    const webRoot=join(tmp,'ui')
    await build({...config,configFile:false,root:join(repo,'ui'),cacheDir:join(tmp,'cache'),logLevel:'error',
      build:{...config.build,outDir:webRoot,emptyOutDir:false}})
    trace.builtIndex = sha(join(webRoot,'index.html'))
    globalThis.fetch = async () => { trace.errors.push('host fetch'); throw Error('禁止外部请求') }
    const db = new SqliteStore()
    cleanup.defer(()=>db.close())
    const cloud = createCloud(db,{files:{objectRoot:join(tmp,'vault')}})
    const browser = await launch(tmp)
    cleanup.defer(()=>browser.close())
    trace.browser=browser.version()
    for(const device of ['A','B']) {
      const setup = installation(join(tmp,device),'embedded')
      cleanup.defer(()=>setup.master.fill(0))
      setup.modelPort={timeoutMs:bridge.timeoutMs,async fetch(url,init) {
        const item = {device,stage,issuedAt:now(),file:String(trace.model.length+1).padStart(2,'0')+'.json',
          status:'pending',transmission:new Headers(init.headers).get('X-Client-Request-Id')}
        trace.model.push(item)
        try {
          const response = await bridge.fetch(url,init)
          item.status='answered'
          return response
        } catch(e) {
          item.status=init.signal?.aborted?'aborted':'error'
          if(item.status==='error') trace.errors.push({device,stage,error:e.message})
          throw e
        } finally {
          item.finishedAt=now()
          console.log(item.file,item.status)
        }
      }}
      const app = (() => {
        const session = new Session(setup,cloud)
        return {close:()=>session.close(),async call(action,input) {
          const item = {device,stage,at:now(),action}
          if(action.startsWith('project.')) item.input=structuredClone(input)
          if(!['state','draft','read','history.page'].includes(action)) trace.actions.push(item)
          try {
            const result = await session.call(action,input)
            if(result.data.session) state[device]=view(result.data)
            item.ok=true
            return result
          } catch(e) {
            item.ok=false
            item.error=e.message
            throw e
          }
        }}
      })()
      cleanup.defer(()=>app.close())
      // No TCP listener. Fulfil only this context's renderer resources and
      // forward UI commands directly to its actual Session without test answers.
      const origin='https://'+device.toLowerCase()+'.local.invalid'
      const context = await browser.newContext({viewport:trace.viewport,locale:'zh-CN',serviceWorkers:'block'})
      await context.route('**/*',async route=>{
        const req=route.request()
        const url=new URL(req.url())
        if(['data:','blob:'].includes(url.protocol))return route.continue()
        if(url.origin===origin){
          if(req.method()==='POST'&&url.pathname==='/api'){
            const {action,input}=req.postDataJSON()
            try {return route.fulfill({json:await app.call(action,input)})}
            catch (error){return route.fulfill({status:400,json:{error:error.message}})}
          }
          if(req.method()==='GET'&&(['/', '/mark-48.png', '/mark-256.png', '/favicon.ico'].includes(url.pathname)||
            /^\/assets\/[a-zA-Z0-9_-]+\.(js|css|svg|png|woff2)$/.test(url.pathname))){
            return route.fulfill({path:join(webRoot,url.pathname==='/'?'index.html':url.pathname)})
          }
          return route.fulfill({status:404,body:''})
        }
        trace.errors.push({device,error:'external browser request'})
        return route.abort()
      })
      await context.routeWebSocket('**/*',ws=>{trace.errors.push({device,error:'websocket'});return ws.close()})
      const page=pages[device]=await context.newPage()
      page.setDefaultTimeout(22000)
      page.on('pageerror',e=>trace.errors.push({device,error:e.message}))
      await page.goto(origin+'/')
    }
    cleanup.defer(()=>bridge.close())
    await journey({...pages,dir,stage:step,shot,state,trace,bridge})
    trace.completed=true
  } catch(e) {
    console.error(stage,e)
    trace.failure={stage,error:String(e).slice(0,890)}
    for(const device of Object.keys(pages)) {
      if(state[device]?.agents.length) await shot(device,'failure-'+device).catch(()=>{})
    }
    process.exitCode=1
  } finally {
    await cleanup.disposeAsync()
    trace.finished=now()
    writeNew(join(dir,'evidence.json'),trace)
  }
}
