import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempDisposableSync, mkdtempSync,
  readFileSync, realpathSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { installation } from '../../../src/host/config.ts'
import { listenHost } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { createCloud } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'

const repo = resolve(import.meta.dirname, '../../..')
export const output = join(repo,'artifacts','real-peer-journey')
const now = () => new Date().toISOString()
export const model = '本机协作代答'
const read = path => {
  const stat = lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.size <= 256_000 && realpathSync.native(path) === path)
  return readFileSync(path)
}
function transport(dir, device, trace, stop) {
  const endpoint = 'http://127.0.0.1:1/' + randomUUID() + '/v1'
  const seen = new Set()
  for (const key of ['requests','answers','captured']) mkdirSync(join(dir,device,key), { recursive:true })
  return {
    endpoint, timeoutMs: 600000,
    async fetch(url,init) {
      try {
        assert.equal(String(url),endpoint + '/chat/completions')
        assert.ok(init?.method === 'POST' && typeof init.body === 'string' && init.signal)
        const signal = AbortSignal.any([init.signal,stop.signal])
        const headers = new Headers(init.headers)
        assert.ok([...headers.keys()].every(k => ['x-client-request-id','content-type'].includes(k)))
        const transmission = headers.get('x-client-request-id')
        assert.ok(transmission && !seen.has(transmission))
        seen.add(transmission)
        const body = JSON.parse(init.body)
        assert.ok(body.model === model && Array.isArray(body.messages) && body.messages.length > 0)
        const name = String(seen.size).padStart(2,'0') + '.json'
        const path = key => join(dir,device,key,name)
        for (const key of ['requests','answers','captured']) assert.ok(!existsSync(path(key)))
        const issuedAt = now()
        writeNew(path('requests'),init.body)
        trace.pending.push({ device,name,issuedAt,transmission })
        console.log('新的模型请求',device,name,dir)
        const bytes = await waitForReply(path('answers'), signal, 180, read, b => b)
        signal.throwIfAborted()
        assert.equal(read(path('requests')).toString(),init.body)
        const answer = JSON.parse(new TextDecoder('utf-8',{ fatal:true }).decode(bytes))
        assert.deepEqual(Object.keys(answer), ['answer'])
        assert.ok(typeof answer.answer === 'string' && answer.answer.trim())
        const response = { id:randomUUID(), model, choices:[
          { index:0, message:{ role:'assistant',content:answer.answer },finish_reason:'stop' }
        ] }
        writeNew(path('captured'),{ issuedAt, receivedAt:now(), transmission,
          requestDigest:fingerprint(init.body), answerDigest:fingerprint(bytes), response })
        console.log('模型已返回',device,name)
        return Response.json(response)
      } catch (error) {
        trace.errors.push({ device, type:'model',message:error.message.slice(0,280) })
        console.error(error)
        throw error
      }
    }
  }
}

async function browserFor(tmp) {
  const options = { headless:true, downloadsPath:tmp, args:[
    '--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ] }
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ ...options,executablePath:process.env.MAXFO_TEST_BROWSER })
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({ ...options,channel }) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请提供可用的本机浏览器')
}

// Keep the visible portion of the host response. No credentials, keys, settings,
// workspace paths, envelope contents or device secrets are written to the trace.
function project(data) {
  const { accountId,username } = data.session ?? {}
  const { activeId,friends,links,collaborations,agents,conversations,messages } = data
  const tasks = data.projects?.flatMap(p => p.tasks.map(({ id,status,assigneeId }) =>
    ({ conversationId:p.conversationId,id,status,assigneeId })))
  return { accountId,username,activeId,friends,links,collaborations,agents,conversations,messages,tasks,
    outbox:data.outbox?.length }
}
export async function run(journey) {
  mkdirSync(output,{ recursive:true })
  assert.equal(realpathSync.native(output),output)
  const dir = mkdtempSync(join(output,'run-'))
  console.log('本轮证据',dir)
  const cleanup = new AsyncDisposableStack()
  const scratch = mkdtempDisposableSync(join(output,'private-'))
  const tmp = scratch.path
  assert.ok(realpathSync.native(tmp) === tmp && tmp.startsWith(join(output,'private-')))
  cleanup.defer(async () => {
    for(let attempts=0; ; attempts++) {
      try { scratch.remove(); return }
      catch (e) {
        if (!['EPERM','EBUSY','ENOTEMPTY'].includes(e.code) || attempts>=8) throw e
        await new Promise(resolve=>setTimeout(resolve,500))
      }
    }
  })
  const trace = { started:now(),node:process.version,viewport:{width:1420,height:920},pending:[],errors:[],
    actions:[],cloud:[],steps:[],drivers:{},ui:{} }
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = tmp
  delete process.env.MAXFO_VECTORS_FILE
  const state = {}
  const pages = {}
  const endpoints = {}
  let stage = '准备'
  const step = name => { stage=name; console.log(stage) }
  async function capture(device,name,details={}) {
    const p = pages[device]
    assert.equal(await p.locator('.secret, .mf-secret, input[type=password]:not(:placeholder-shown)').count(),0)
    await p.mouse.move(1,1)
    await p.evaluate(() => document.fonts.ready)
    const png = await p.screenshot({ animations:'disabled' })
    const file = join(dir,name+'.png')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(file,png,{ flag:'wx' })
    trace.steps.push({ name,device,at:now(),screenshot:fingerprint(png),details,
      body:await p.locator('body').innerText(),host:structuredClone(state[device]) })
    console.log('取证',name)
  }
  try {
    for (const file of ['harness.mjs','run.mjs']) trace.drivers[file] = fingerprint(readFileSync(join(import.meta.dirname,file)))
    const webRoot = join(tmp,'ui')
    await build({ ...config,configFile:false,root:join(repo,'ui'),cacheDir:join(tmp,'cache'),logLevel:'error',
      build:{ ...config.build,outDir:webRoot,emptyOutDir:false } })
    for (const file of readdirSync(webRoot,{recursive:true})) {
      const path = join(webRoot,file)
      if (lstatSync(path).isFile()) trace.ui[file]=fingerprint(readFileSync(path))
    }
    globalThis.fetch = async () => { trace.errors.push('host external request'); throw Error('本次仅使用进程内代答') }
    const db = new SqliteStore()
    cleanup.defer(() => db.close())
    const cloud = createCloud(db,{ files:{ objectRoot:join(tmp,'vault') } })
    const browser = await browserFor(tmp)
    cleanup.defer(() => browser.close())
    trace.browser = browser.version()
    const stop = new AbortController()
    for (const device of ['A','B']) {
      const setup = installation(join(tmp,device),'embedded')
      cleanup.defer(() => setup.master.fill(0))
      setup.modelPort = transport(dir,device,trace,stop)
      endpoints[device] = setup.modelPort.endpoint
      const connection = { ...cloud, async call(action,input,token) {
        const keep = /^chat\.(request|respond|create|createAgent|requestAgent|respondAgent|copyAgent|grantAgent|requestCollaboration|authorize|activate|finish|revoke|claimPartner|releasePartner)$/.test(action)
        try {
          const result = await cloud.call(action,input,token)
          if (keep) trace.cloud.push({ device,action,stage,at:now(),success:true })
          return result
        } catch (error) {
          if (keep) trace.cloud.push({ device,action,stage,at:now(),success:false,error:error.message })
          throw error
        }
      } }
      const app = await listenHost({ webRoot,port:0, open() {
        const session = new Session(setup,connection)
        return { close:() => session.close(), async call(action,input) {
          const keep = !['state','draft','read','history.page'].includes(action)
          try {
            const result = await session.call(action,input)
            if (result.data.session) state[device] = project(result.data)
            if (keep) trace.actions.push({ device,action,stage,at:now(),success:true,
              ...(action.startsWith('collaboration.') ? {input} : {}) })
            return result
          } catch (error) {
            if (keep) trace.actions.push({ device,action,stage,at:now(),success:false,error:error.message })
            throw error
          }
        } }
      } })
      cleanup.defer(() => app.close())
      assert.match(app.url,/^http:\/\/127\.0\.0\.1:\d+$/)
      const context = await browser.newContext({ viewport:trace.viewport,locale:'zh-CN',serviceWorkers:'block' })
      await context.route('**/*',route => {
        const url = new URL(route.request().url())
        if (url.origin===app.url || ['data:','blob:'].includes(url.protocol)) return route.continue()
        trace.errors.push({device,type:'external browser request'})
        return route.abort()
      })
      await context.routeWebSocket('**/*', ws => { trace.errors.push({device,type:'websocket'}); return ws.close() })
      const page = pages[device] = await context.newPage()
      page.setDefaultTimeout(22000)
      page.on('pageerror',error => trace.errors.push({device,type:'page',message:error.message}))
      await page.goto(app.url)
    }
    cleanup.defer(() => stop.abort())
    await journey({ ...pages,endpoints,trace,state,step,capture,dir })
    trace.completed = true
  } catch (error) {
    console.error(stage,error)
    trace.failure = { stage,error:String(error).slice(0,800) }
    for (const d of Object.keys(pages)) {
      if (state[d]?.agents?.length && !(await pages[d].isClosed())) {
        await capture(d,'failure-'+d).catch(()=>{})
        console.log(d,trace.steps.at(-1)?.body?.slice(-550))
      }
    }
    process.exitCode = 1
  } finally {
    trace.ended = now()
    writeNew(join(dir,'evidence.json'),trace)
    await cleanup.disposeAsync()
  }
}
