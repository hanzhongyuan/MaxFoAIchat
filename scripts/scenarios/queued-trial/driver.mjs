import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { createCloud, listenCloud } from '../../../src/cloud/index.ts'
import { openApp } from '../../../src/host/main.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const repo = resolve(import.meta.dirname, '../../..')
const originalClock = Date.now
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const folder = (...parts) => {
  const path = join(...parts)
  mkdirSync(path,{recursive:true})
  assert.equal(realpathSync.native(path),path)
  return path
}
// Cut both HTTP and WebSocket traffic at the socket level. No replacement
// chat data, fabricated receipts, or forced renderer "offline" flags.
async function gate(device, url, log) {
  const port = Number(new URL(url).port)
  const pairs = new Set()
  let online = true, rejected = 0
  const server = createServer(local => {
    if (!online) { rejected++; local.destroy(); return }
    const cloud = connect(port,'127.0.0.1')
    function closePair() {
      local.destroy()
      cloud.destroy()
      pairs.delete(closePair)
    }
    pairs.add(closePair)
    for (const s of [local,cloud]) { s.on('error',closePair); s.on('close',closePair) }
    local.pipe(cloud).pipe(local)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {
    url: 'http://127.0.0.1:'+server.address().port,
    switch(next, reason) {
      log('network',{device,online:next,reason,open:pairs.size,rejected})
      online = next
      if (!online) for (const stop of [...pairs]) stop()
    },
    close() {
      online=false
      for (const stop of [...pairs]) stop()
      return new Promise(done=>server.close(done))
    }
  }
}

async function launch(tmp) {
  const base = { headless:true, downloadsPath:tmp, args:[
    '--disable-background-networking','--disable-sync','--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ] }
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({...base,executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try {return await chromium.launch({...base,channel})} catch(error) {failures.push(error)}
  }
  throw new AggregateError(failures,'本机 Chrome 或 Edge 不可用')
}

function projection(s) {
  const p = s.projects.find(item=>item.conversationId===s.activeId)
  const c = s.conversations.find(item=>item.id===s.activeId)
  return {online:s.online,device:s.session.deviceId,account:s.session.accountId,
    room:c?.id,title:c?.title,unread:c?.unread,draft:c?.draft,scroll:c?.scroll,anchor:c?.anchor,
    goal:p?.goal,version:p?.goalVersion,control:p?.control?.label,tasks:p?.tasks?.length,
    outbox:s.outbox.map(({id,status,text,attachment,audienceChanged,assigneeId,createdAt})=>({
      id,status,text,attachment:attachment?.name,file:attachment?.id,audienceChanged,assigneeId,createdAt})),
    messages:s.messages.map(({id,seq,text,status,attachment,createdAt,agentId})=>({
      id,seq,text,status,attachment:attachment?.name,file:attachment?.id,createdAt,agentId}))}
}

export async function run(scenario) {
  const base = folder(repo,'.cache','queued-trial')
  const tmp = mkdtempSync(join(base,'run-'))
  const dir = folder(tmp,'evidence')
  console.log('证据目录',dir)
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp
  delete process.env.MAXFO_VECTORS_FILE
  const trace = {realStart:new Date().toISOString(),node:process.version,scenario:'P14 / P16 / P28',
    simulation:'同机双安装目录与浏览器上下文。模拟跨日和首次回执查询超时，实际切断回环 TCP 连接。仅普通项目群消息，无需模型代答。',
    viewport:{width:1430,height:890},drivers:{},events:[],steps:[],errors:[],observations:{}}
  const cleanup = new AsyncDisposableStack()
  const pages = {}, hosts = {}, gates = {}, state = {}, vault = {}, contexts = {}
  const log = (event,details={})=>trace.events.push({event,stage:trace.stage,at:Date.now(),...details})
  const stage = value=>{trace.stage=value; console.log(value); log('stage')}
  const capture = async (device,name) => {
    const page = pages[device]
    assert.ok(state[device]?.room)
    assert.equal(await page.locator('input[type=password],.secret,.mf-secret').count(),0)
    await page.mouse.move(2,2)
    await page.evaluate(()=>document.fonts.ready)
    const ui = await page.evaluate(()=>{
      const feed = document.querySelector('.feed')?.getBoundingClientRect()
      const rows = [...document.querySelectorAll('.feed article')].filter(row=>{
        const rect = row.getBoundingClientRect()
        return rect.bottom>feed.top && rect.top<feed.bottom
      })
      const boxes = [...document.querySelectorAll('dialog[open] label:has(input[type=checkbox])')]
      const buttons = [...document.querySelectorAll('dialog[open] button')]
      return {first:rows[0]?.querySelector('.bubble p')?.innerText,
        visible:rows.map(row=>row.querySelector('.bubble p')?.innerText),
        project:document.querySelector('.tasks .goal')?.innerText,
        control:document.querySelector('.tasks .control .m-muted')?.innerText,
        offset:rows.length?Math.round(feed.top-rows[0].getBoundingClientRect().top):undefined,
        draft:document.querySelector('textarea[aria-label="输入消息"]')?.value,
        dialog:document.querySelector('dialog[open]')?.innerText,
        boxes:boxes.map(label=>({text:label.innerText,checked:label.querySelector('input').checked,
          disabled:label.querySelector('input').disabled})),
        buttons:buttons.map(node=>({text:node.innerText,disabled:node.disabled})),
        offline:!!document.querySelector('.offline-bar')}
    })
    const png = await page.screenshot({animations:'disabled'})
    writeFileSync(join(dir,name+'.png'),png,{flag:'wx'})
    trace.steps.push({device,name,stage:trace.stage,at:Date.now(),sha256:digest(png),ui,host:state[device]})
    log('snapshot',{device,name})
    return trace.steps.at(-1)
  }
  let shift = 0
  const time = async date => {
    shift = Date.parse(date)-originalClock()
    Date.now = ()=>originalClock()+shift
    await Promise.all(Object.values(pages).map(page=>page.clock.setFixedTime(new Date(Date.now()))))
    log('clock',{simulated:date})
  }
  let loseNext = false, timeoutReceipt
  const dropReceipt = ()=>{loseNext=true}
  try {
    for(const name of ['driver.mjs','run.mjs'])trace.drivers[name]=digest(readFileSync(join(import.meta.dirname,name)))
    const webRoot = join(tmp,'ui')
    await build({...config,configFile:false,root:join(repo,'ui'),cacheDir:join(tmp,'vite-cache'),logLevel:'error',
      build:{...config.build,outDir:webRoot,emptyOutDir:false}})
    trace.ui = digest(readFileSync(join(webRoot,'index.html')))
    const db = new SqliteStore(join(tmp,'cloud.sqlite'))
    cleanup.defer(()=>db.close())
    const cloud = createCloud(db,{files:{objectRoot:join(tmp,'vault')}})
    const service = await listenCloud({...cloud,async call(action,input,token) {
      const record = ['chat.send','chat.receipt','files.begin','files.complete'].includes(action)
      const entry = {action,clientId:input.clientId,file:input.id,files:input.attachmentIds}
      if(record)log('received',entry)
      if (action==='chat.receipt' && timeoutReceipt && input.clientId===timeoutReceipt) {
        timeoutReceipt=undefined
        log('simulated-timeout',entry)
        throw Error('CLOUD_TIMEOUT')
      }
      const result = await cloud.call(action,input,token)
      if(record)log('accepted',{...entry,seq:result?.seq,id:result?.id})
      if (loseNext && action==='chat.send' && !input.agentId) {
        loseNext=false
        timeoutReceipt=input.clientId
        gates.A.switch(false,'丙已写入协作服务，回执抵达设备前断开')
        gates.B.switch(false,'同时断开调度机')
      }
      return result
    }},{port:0})
    cleanup.defer(()=>service.close())
    const nativeFetch = globalThis.fetch
    globalThis.fetch = (url,init)=>{
      const address = new URL(String(url))
      if(!Object.values(gates).some(g=>g.url===address.origin) || address.pathname!=='/api/cloud') {
        trace.errors.push('阻止非本轮协作服务的 HTTP 请求')
        throw Error('仅允许本轮回环连接')
      }
      return nativeFetch(url,init)
    }
    cleanup.defer(()=>{globalThis.fetch=nativeFetch})
    const browser = await launch(tmp)
    cleanup.defer(()=>browser.close())
    trace.browser=browser.version()
    const start = async device=>{
      if(!gates[device]) {
        gates[device] = await gate(device,service.url,log)
        cleanup.defer(()=>gates[device].close())
        vault[device]=randomBytes(32).toString('base64')
      }
      const host = hosts[device] = await openApp({home:join(tmp,device),port:0,webRoot,
        cloudUrl:gates[device].url,vaultKey:vault[device]})
      cleanup.defer(()=>host.close())
      const context = contexts[device] = await browser.newContext({viewport:trace.viewport,locale:'zh-CN',
        timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
      cleanup.defer(()=>context.close())
      await context.route('**/*',route=>{
        const url = new URL(route.request().url())
        if(url.origin===host.url || ['blob:','data:'].includes(url.protocol))return route.continue()
        trace.errors.push('阻止浏览器访问非本轮页面')
        return route.abort()
      })
      await context.routeWebSocket('**/*',ws=>{trace.errors.push('页面发起额外 WebSocket');return ws.close()})
      const page = pages[device] = await context.newPage()
      page.setDefaultTimeout(16_000)
      page.on('pageerror',error=>trace.errors.push({device,message:error.message}))
      page.on('response',async response=>{
        if(!response.url().endsWith('/api'))return
        const {action,input} = response.request().postDataJSON()
        const payload = await response.json().catch(()=>undefined)
        if(!payload)return
        if(payload.data?.session && !payload.data.session.locked) state[device]=projection(payload.data)
        const r = state[device]
        log('host',{device,action,status:response.status(),error:payload.error,
          ...(['outbox.send','outbox.delete'].includes(action)?{id:input.id}:{}),
          ...(action==='send'?{id:input.requestId,text:input.text,queueOnly:!!input.queueOnly}:{}),
          online:r?.online,version:r?.version,outbox:r?.outbox.map(m=>[m.id,m.status])})
      })
      await page.clock.setFixedTime(new Date(Date.now()))
      await page.goto(host.url)
      log('started',{device})
      return page
    }
    async function restart(device) {
      await contexts[device].close()
      await hosts[device].close()
      delete state[device]
      log('stopped',{device})
      return start(device)
    }
    await time('2026-12-27T22:30:00+08:00')
    await start('B')
    await start('A')
    await scenario({pages,gates,state,stage,time,restart,capture,dropReceipt,trace})
    assert.deepEqual(trace.errors,[])
    trace.completed=true
  } catch(error) {
    trace.failure={stage:trace.stage,error:String(error).slice(0,500)}
    console.error(error)
    for(const device of ['A','B']) {
      if(!state[device]?.room)continue
      const failure=await capture(device,'failure-'+device).catch(()=>undefined)
      if(failure)console.error(device,failure.ui,JSON.stringify(failure.host.outbox))
    }
    process.exitCode=1
  } finally {
    try { await cleanup.disposeAsync() }
    finally {
      Date.now=originalClock
      trace.realEnd=new Date().toISOString()
      writeFileSync(join(dir,'trace.json'),JSON.stringify(trace,null,2)+'\n',{flag:'wx'})
    }
  }
}
