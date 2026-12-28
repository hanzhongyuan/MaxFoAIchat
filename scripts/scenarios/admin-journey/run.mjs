import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation, digest } from '../../../src/host/config.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { listenHost, UserError } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { actor, cases, goal } from './cases.mjs'
import { endpoint, makePort, model, timeoutMs } from './port.mjs'

const root = resolve('artifacts/admin-journey')
const path = 'scripts/scenarios/admin-journey/'
const args = process.argv.slice(2)
const wall = args.includes('--wall')
const replayArg = args.find(s => s.startsWith('--replay='))?.slice(9)
assert.ok(!replayArg || /^run-[a-z0-9]{6}$/i.test(replayArg))
const replay = replayArg && join(root,replayArg)
const freeze = 'ace69138edc3d3b19fb210e9acd62d622c2134b593f5eff10d1288afdb5bd79e'
const fileHash = p => fingerprint(readFileSync(p))
assert.equal(fileHash(path+'expectations.md'), freeze)
mkdirSync(root,{recursive:true})
const dir = mkdtempSync(join(root,'run-'))
console.log('证据目录',dir)
const save = (name,obj) => writeNew(join(dir,name),obj)
const real = Date.now
let offset = 0
if (!wall) Date.now = () => real()+offset
const stamp = () => ({realMs:real(),hostMs:Date.now(),offset})
const source = ['src/host/desk.ts','src/host/rooms.ts','src/app/automation/index.ts','src/app/projects/review.ts',
  'src/host/intelligence.ts','ui/components/Composer.vue','dist/index.html',...['run.mjs','cases.mjs','port.mjs','expectations.md'].map(f=>path+f)]
const inputs = Object.fromEntries(source.map(f=>[f,fileHash(f)]))
save('scenario.json',{cases,actor,goal,inputs,wall,replay:replayArg,node:process.version,start:stamp()})
delete process.env.MAXFO_VECTORS_FILE
assert.equal(embeddingInfo().kind,'builtin')
const port = makePort(dir,replay,cases.E.text,stamp)
const clean = new AsyncDisposableStack()
const actions = [], errors = [], checkpoints = [], steps = [], sent = {}, rooms = {}
let current, page
const button = (where,name) => where.getByRole('button',{name,exact:true})
const hit = (where,name) => button(where,name).click()
const allowed = new Set(['login','logout','state','open','read','draft','history.page','send','agent.create','create'])
const clock = async (target,phase) => {
  const gap = Math.max(0,target-Date.now())
  if (wall) await delay(gap)
  else offset += gap
  steps.push({phase,target,...stamp()})
  console.log(phase,stamp())
}
async function browserFor(tmp) {
  const options = {headless:true,env:{...process.env,TMP:tmp,TEMP:tmp},args:['--disable-background-networking','--disable-sync',
    '--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']}
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try {return await chromium.launch({...options,channel})}
    catch (error) {failures.push(error.message)}
  }
  throw Error(failures.join('\n'))
}
async function run() {
  const tmp = clean.use(mkdtempDisposableSync(join(root,'private-')))
  const webRoot = join(tmp.path,'web')
  cpSync('dist',webRoot,{recursive:true})
  assert.equal(fileHash(join(webRoot,'index.html')),inputs['dist/index.html'])
  save('ui-hashes.json',Object.fromEntries(readdirSync(join(webRoot,'assets')).map(f=>[f,fileHash(join(webRoot,'assets',f))])))
  const db = new SqliteStore()
  clean.defer(()=>db.close())
  const cloud = createCloud(db,{files:{objectRoot:join(tmp.path,'objects')}})
  const config = installation(tmp.path,'embedded')
  clean.defer(()=>config.master.fill(0))
  config.modelPort = {fetch:port.fetch,timeoutMs}
  const username = '群聊测试'+randomUUID().slice(0,7), password = randomUUID()
  const setup = new Session(config,cloud)
  let owner
  try {
    const {data} = await setup.call('register',{username,password})
    assert.ok(!data.agents.length && !data.projects.length)
    owner = data.session.accountId
    await setup.call('settings.save',{settings:{...data.settings,notifications:false,model:{
      ...data.settings.model,provider:'local',roles:['chat'],model,endpoint}}})
  } finally {await setup.close()}
  const account = new DatabaseSync(join(tmp.path,'accounts',digest(JSON.stringify(owner))+'.sqlite'),{readOnly:true})
  clean.defer(()=>account.close())
  const groups = account.prepare('SELECT value FROM kv WHERE bucket=? AND id=?')
  function inspect(id) {
    const row = groups.get(JSON.stringify('app.projects.groups'),JSON.stringify(id))
    const {requests,events,lastReview,needsReview} = JSON.parse(row.value)
    return {requests,events,lastReview,needsReview}
  }
  const app = await listenHost({webRoot, open:()=>{
    const session = new Session(config,cloud)
    return {
      async call(action,input) {
        if (!allowed.has(action)||input.shared||input.attachment||input.relayDisclosure||input.deliveryGrantId)
          throw new UserError('仅开放本次项目演练')
        const answer = await session.call(action,input)
        if (answer.data?.session?.accountId===owner) {
          current = answer.data
          actions.push({...stamp(),action,online:current.online,activeId:current.activeId,
            ...(action==='send'&&{input}),modelRequests:port.events.length})
        }
        return answer
      },
      close:()=>session.close(),
    }
  }})
  clean.defer(()=>app.close())
  clean.defer(()=>port.close())
  const browser = await browserFor(tmp.path)
  clean.defer(()=>browser.close())
  const context = await browser.newContext({locale:'zh-CN',viewport:{width:1500,height:1030},
    serviceWorkers:'block',acceptDownloads:false})
  await context.route('**/*',route=>{
    const url = new URL(route.request().url())
    if (url.origin===app.url||['blob:','data:'].includes(url.protocol)) return route.continue()
    errors.push('拦截外部请求')
    return route.abort()
  })
  await context.routeWebSocket('**/*',socket=>{errors.push('拦截 WebSocket');return socket.close()})
  page = await context.newPage()
  page.setDefaultTimeout(20000)
  page.on('pageerror',e=>errors.push(e.name))
  page.on('response',r=>{
    if(!r.ok()) errors.push([r.url().endsWith('/api')?r.request().postDataJSON().action:new URL(r.url()).pathname,r.status()])
  })
  const dialog = page.locator('dialog[open]')
  const posts = page.locator('article.post')
  async function api(action,click) {
    const [res] = await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action===action),click()])
    assert.ok(res.ok(),action+' HTTP '+res.status())
    return res.json()
  }
  async function open(key) {
    if (current.activeId!==rooms[key].id) {
      await api('open',()=>page.locator('button.item').filter({hasText:cases[key].title}).click())
    }
    await page.locator('.heading h2').filter({hasText:cases[key].title}).waitFor()
    assert.equal(current.activeId,rooms[key].id)
  }
  async function create(key) {
    const c = cases[key]
    await hit(page,'新建')
    await hit(page.locator('.menu'),'新建项目群')
    await dialog.getByPlaceholder('输入群名称').fill(c.title)
    await dialog.getByLabel('项目目标').fill(goal)
    await dialog.getByRole('checkbox',{name:new RegExp(actor)}).check()
    await dialog.getByRole('checkbox',{name:/允许加入者/}).check()
    const {data} = await api('create',()=>hit(dialog,'创建'))
    const room = data.conversations.find(r=>r.id===data.activeId)
    assert.ok(room.kind==='project'&&room.ownerId===owner&&room.managerId)
    const {id,managerId,title,agentIds} = room
    rooms[key] = {id,managerId,title,agentIds}
    await open(key)
  }
  async function snapshot(key,phase,shot=false) {
    const name = key+'-'+phase
    await open(key)
    const data = current
    assert.ok(data.online)
    const room = rooms[key]
    const {tasks,events,status} = data.projects.find(p=>p.conversationId===room.id)
    const info = {name,key,phase,...stamp(),room,online:data.online,status,messages:data.messages,tasks,events,
      modelRequests:port.events.length,diagnostic:inspect(room.id),screen:await posts.allInnerTexts()}
    save(name+'.json',info)
    const record = {name,hash:fileHash(join(dir,name+'.json'))}
    if (shot) {
      assert.equal(await page.locator('.auth-form,input[type=password],.secret,.mf-secret').count(),0)
      await page.mouse.move(2,2)
      const bytes = await page.screenshot({animations:'disabled'})
      writeFileSync(join(dir,name+'.png'),bytes,{flag:'wx'})
      record.imageHash=fingerprint(bytes)
    }
    checkpoints.push(record)
    console.log(name,info.messages.map(m=>m.mine?'群主':m.manager?'管理员':'执行者'),tasks.map(t=>t.status))
  }
  async function send(key,text,mode,label) {
    const editor = page.getByLabel('输入消息',{exact:true})
    if (mode==='pick') {
      await hit(page,'指派')
      await page.locator('.people button').filter({hasText:actor}).click()
    }
    if (mode==='type') {
      const split = text.indexOf(' ')+1
      await editor.focus()
      await editor.pressSequentially(text.slice(0,split),{delay:40})
      await editor.pressSequentially(text.slice(split),{delay:2})
    } else await editor.fill(text)
    assert.equal(await editor.inputValue(),text)
    const buttonText = await page.getByRole('button',{name:/^发送(并派工)?$/}).innerText()
    const {data} = await api('send',()=>hit(page,buttonText.trim()))
    const m = data.messages.findLast(m=>m.mine&&m.text===text)
    assert.equal(m?.status,'sent')
    sent[label] = {key,mode:mode??'text',buttonText,...stamp(),id:m.id,createdAt:m.createdAt,
      assigneeId:m.assigneeId,replyTo:m.replyTo}
    await posts.filter({hasText:text}).first().waitFor()
    if (m.assigneeId && cases[key].empty) {
      if (!await page.locator('aside.right.wide').count()) await hit(page,'任务')
      await page.locator('button.task').filter({hasText:text}).filter({hasText:/需处理|已暂停|待验收/}).waitFor({timeout:30000})
    } else if (m.assigneeId) {
      await posts.locator('p').filter({hasText:/候选稿已生成|本次运行未完成/}).last().waitFor({timeout:timeoutMs})
    }
  }
  async function quote(row) {
    await row.hover()
    await hit(row,'回复')
    await button(page,'取消回复').waitFor()
  }
  await page.goto(app.url)
  await page.locator('[name=username]').fill(username)
  await page.locator('[name=password]').fill(password)
  await hit(page,'登录')
  await hit(page,'新建')
  await hit(page.locator('.menu'),'创建智能体')
  await dialog.getByPlaceholder('为智能体取个名字').fill(actor)
  await dialog.getByPlaceholder('例如，产品分析师').fill('校对员')
  await hit(dialog,'创建')
  await page.locator('.heading h2').filter({hasText:actor}).waitFor()
  const worker = current.agents.find(a=>a.name===actor)
  assert.ok(worker&&!worker.manager)
  for (const key of ['B','Bt','E','A','Dq','Db','C','D']) {
    await create(key)
    const c = cases[key]
    if (c.context) await send(key,c.context,undefined,key+'-context')
    await send(key,c.text,c.mode,key)
    await snapshot(key,'sent',!!c.mode)
    if (c.empty && await page.locator('aside.right.wide').count()) await hit(page,'任务')
  }
  const from = sent.D.hostMs
  await clock(from+135000,'before')
  await delay(5800)
  for (const key of ['D','C','Dq','Db','A']) await snapshot(key,'before')
  await clock(from+188000,'review')
  await delay(9100)
  for (const key of ['A','Dq','Db','D','C']) await snapshot(key,'review',true)
  const manager = posts.filter({hasNot:page.locator('.assigned')}).filter({hasText:'@群主'}).last()
  if (await manager.count()) {
    await quote(manager)
    await send('C',cases.C.clarification,undefined,'C2')
    await snapshot('C','reply',true)
  }
  await open('D')
  await quote(posts.filter({hasText:cases.D.text}).first())
  await send('D',cases.D.assignment,'pick','D2')
  await snapshot('D','reply',true)
  await clock(Math.max(from+625000,(sent.C2?.hostMs??from)+205000),'late')
  await delay(9300)
  for (const key of Object.keys(cases)) await snapshot(key,'late',['A','Db','C','D','E'].includes(key))
  await delay(5500)
  for (const key of ['A','C','D','Dq','Db','E']) await snapshot(key,'repeat')
  assert.equal(new Set(Object.values(rooms).map(r=>r.managerId)).size,Object.keys(cases).length)
  save('trace.json',{browser:browser.version(),workerId:worker.id,rooms,actions,errors,checkpoints,steps,sent,
    transmissions:port.events.map(e=>e.name),end:stamp()})
}
try {
  await run()
} catch (e) {
  save('INCOMPLETE.json',{actions,errors,checkpoints,steps,sent,error:e.message,
    screen:page&&!page.isClosed()&&current?.session?await page.locator('body').innerText().catch(()=>undefined):undefined})
  throw e
} finally {
  try {await clean.disposeAsync()} finally {Date.now=real}
}
console.log('已关闭临时环境',basename(dir))
