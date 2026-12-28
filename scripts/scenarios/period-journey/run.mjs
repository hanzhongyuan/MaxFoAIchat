// node scripts/scenarios/period-journey/run.mjs [clean|partition|accepted|delivered]
// No OS clock change, no real provider, no connections beyond 127.0.0.1.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCloud, listenCloud } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

const mode = process.argv[2] ?? 'clean'
assert.ok(['clean', 'partition', 'accepted', 'delivered'].includes(mode))
const root = fileURLToPath(new URL('../../../', import.meta.url))
const out = join(root, 'artifacts', 'period-journey')
mkdirSync(out, { recursive: true })
const dir = mkdtempSync(join(out, mode + '-'))
const temp = mkdtempDisposableSync(join(dir, 'private-'))
const ui = join(temp.path, 'ui')
console.log('证据目录', dir)
const credentials = { username: '周报演练', password: randomUUID() }
const vaults = { A: randomBytes(32).toString('base64'), B: randomBytes(32).toString('base64') }
const hash = s => createHash('sha256').update(s).digest('hex')
const json = (name, data) => writeFileSync(join(dir, name + '.json'), JSON.stringify(data,null,2) + '\n')
const real = () => new Date().toISOString()
const first = '2026-11-23T09:00'
const week = 7 * 86400000
const firstAt = Date.parse(first + '+08:00')
const dates = Array.from({length:7}, (_,i) => new Date(firstAt + i*week).toISOString().slice(0,10))
let offset = firstAt + 2 * week + 600000 - Date.now()
const now = () => Date.now() + offset
const simulated = () => new Date(now()).toISOString()
const title = '只回复本期日期、“已核对”和本次运行标识，无需文件或外发。'
const sourceDigests=()=>Object.fromEntries(['src/host/schedules.ts','src/host/control.ts','src/host/control-snapshots.ts',
  'src/host/desk.ts','src/app/automation/index.ts','src/app/projects/schedules.ts','ui/schedules/ScheduleEntry.vue',
  'scripts/scenarios/period-journey/host.mjs','scripts/scenarios/period-journey/run.mjs'].map(p=>[p,hash(readFileSync(join(root,p)))]))
const report = { mode, node: process.version, started: real(), first, dates, simulatedTime: true,
  setup: '双本机安装目录、独立宿主子进程、共享回环协作服务、临时 SQLite、隔离 UI 构建。时钟仅在宿主、协作服务与浏览器内模拟。模型为收请求后提取原文日期的确定性测试替身，第三期首次请求返回 HTTP 400，第四期延迟。',
  sourceBefore:sourceDigests(),checks: [], marks: [], calls: [], controls: [], errors: [], ui: [], processes: [] }
const persist = () => json('report', report)
const mark = (name, info={}) => {
  report.marks.push({ name, real: real(), simulated: simulated(), ...info })
  console.log(name, JSON.stringify(info).slice(0,220))
  persist()
}
const check = (name, pass, detail) => {
  report.checks.push({ name, pass: !!pass, detail })
  console.log(pass ? '通过' : '未通过', name)
  persist()
}
const db = new SqliteStore(join(temp.path, 'cloud.sqlite'))
const cloud = createCloud(db,{ auth:{now}, files:{objectRoot:join(temp.path,'objects')} })
const late = Promise.withResolvers()
const releaseLate = () => { late.resolve() }
let browser, recoveryKey, room, scheduleId, modelPort
const devices = new Set()
const requestCounts = {}
const model = createServer(async (req,res) => {
  try {
    const parts = []
    for await (const part of req) parts.push(part)
    const raw = Buffer.concat(parts)
    const name = req.url.split('/')[1]
    const call = String(report.calls.length + 1).padStart(2,'0')
    writeFileSync(join(dir,call + '-request.json'),raw,{flag:'wx'})
    const messages = JSON.parse(raw).messages
    const prompt = messages.findLast(m=>m.role==='user').content
    const date = prompt.match(/周报 · (\d{4}-\d{2}-\d{2})｜/)?.[1]
    const sequence = requestCounts[date] = (requestCounts[date] ?? 0) + 1
    const row = { name, call, date, sequence, requestHash: hash(raw), received: real(), simulated: simulated() }
    report.calls.push(row)
    console.log('收到模型请求', call, name, date, sequence)
    persist()
    if (!dates.includes(date)) throw new Error('请求缺少明确的周报日期')
    if (date === dates[3] && name === 'A') await late.promise
    const fail = date === dates[2] && sequence === 1
    const content = date + ' 已核对 ' + name + '-' + call
    const payload = JSON.stringify(fail ? {error:{message:'模拟单期运行失败'}} :
      {choices:[{message:{role:'assistant',content},finish_reason:'stop'}]})
    writeFileSync(join(dir,call + '-response.json'),payload,{flag:'wx'})
    Object.assign(row,{status:fail?400:200,replyHash:hash(payload),returned:real(),disconnected:res.destroyed})
    res.writeHead(row.status,{'Content-Type':'application/json'})
    res.end(payload)
    persist()
  } catch (e) {
    report.errors.push(e.message)
    res.writeHead(500).end()
    persist()
  }
})
const group = data => data.projects.find(p=>p.conversationId===room.conversationId)
const at = (data,i) => group(data).tasks.find(t=>t.title.includes(dates[i]))
function snapshot(name,data) {
  const g=group(data)
  const rows=g.tasks.map(t=>({id:t.id,status:t.status,title:t.title,text:t.text,version:t.version,
    reason:t.reason,pauseId:t.pauseId,modelSelectionRequired:t.modelSelectionRequired,path:t.path?.split(/[\\/]/).at(-1)}))
  json(name,{ simulated:simulated(), device:data.session.deviceId, online:data.online, control:g.control,
    schedules:g.schedules, tasks:rows, events:g.events, notices:data.messages.map(m=>({seq:m.seq,text:m.text})) })
  mark(name,{online:data.online, status:rows.map(t=>t.status), issued:g.schedules[0]?.issued,
    calls:report.calls.length, label:g.control?.label})
}
async function launch() {
  const args=['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  const errors=[]
  for(const channel of ['chrome','msedge',undefined]){
    try {return await chromium.launch({channel,headless:true,args})}catch(e){errors.push(e)}
  }
  throw new AggregateError(errors,'没有可用的 Chromium')
}
const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
async function shoot(d,name){
  const page=d.page
  assert.equal(await page.locator('input[type=password],.secret,.mf-secret').count(),0)
  await page.mouse.move(1,1)
  const data=await page.screenshot({animations:'disabled'})
  writeFileSync(join(dir,name+'.png'),data)
  report.ui.push({name,hash:hash(data),text:await page.locator('body').innerText()})
  persist()
}
async function commandButton(d,scope,label,action){
  const [response]=await Promise.all([d.page.waitForResponse(res=>res.url().endsWith('/api') &&
    res.request().postDataJSON().action===action),button(scope,label).click()])
  const reply=await response.json()
  if (!response.ok()) throw new Error(action+' '+reply.error)
  return {...reply, input: response.request().postDataJSON().input}
}
async function boot(name){
  const era=report.processes.filter(r=>r.name===name).length+1
  const proc={name,era,started:real()}
  report.processes.push(proc)
  const routed={...cloud,call:async (action,input,token)=>{
    const value=await cloud.call(action,input,token)
    if (['control.acquire','control.handoff','control.confirmRecovery','control.publish','control.setBackup'].includes(action))
      report.controls.push({name,era,action,real:real(),fence:value?.fence,active:value?.active})
    return value
  }}
  let listener=await listenCloud(routed,{port:0})
  const port=Number(new URL(listener.url).port)
  const child=fork(new URL('./host.mjs',import.meta.url),[],{windowsHide:true,execArgv:[]})
  const ready=once(child,'message')
  child.send({server:listener.url,offset,ui,home:join(temp.path,name),vault:vaults[name]})
  const [host]=await Promise.race([ready,once(child,'exit').then(()=>{throw new Error('宿主启动失败')})])
  proc.pid=host.pid
  const context=await browser.newContext({locale:'zh-CN',timezoneId:'Asia/Shanghai',
    viewport:{width:1540,height:1020},serviceWorkers:'block',acceptDownloads:false})
  await context.route('**/*',route=>new URL(route.request().url()).origin===host.url?route.continue():route.abort())
  const page=await context.newPage()
  page.on('pageerror', err=>report.errors.push('ui '+err.message))
  page.setDefaultTimeout(22000)
  await page.clock.setFixedTime(now())
  const call=async (action,input={})=>{
    const res=await context.request.post(host.url+'/api',{data:{action,input:{requestId:randomUUID(),...input}}})
    const value=await res.json()
    if (!res.ok()) throw new Error(action+' '+value.error)
    return value
  }
  const focus=async()=> (await call('open',room)).data
  const state=async()=> (await call('state')).data
  const d={name,era,proc,page,call,state,focus,
    async tasks(){
      await focus()
      await page.goto(host.url)
      await button(page,'任务').first().click()
      await button(page,'周期任务').waitFor()
    },
    async disconnect(){ await listener.close(); listener=undefined },
    async reconnect(){ listener=await listenCloud(routed,{port}) },
    async shift(){
      const shifted=once(child,'message')
      child.send({kind:'clock',offset})
      await shifted
      await page.clock.setFixedTime(now())
    },
    async stop(){
      await context.close()
      if (child.exitCode===null) {
        const exit=once(child,'exit')
        child.send({kind:'close'})
        const timer=setTimeout(()=>child.kill(),12000)
        try {const [code,signal]=await exit; Object.assign(proc,{code,signal,stopped:real()})}
        finally {clearTimeout(timer)}
      }
      await listener?.close()
      devices.delete(d)
      mark('关闭宿主 '+name+era,{pid:proc.pid,code:proc.code})
    },
  }
  devices.add(d)
  await context.request.get(host.url+'/')
  const registering=name==='A'&&era===1
  const signed=await call(registering?'register':'login',credentials)
  if(registering) recoveryKey=signed.result.recoveryKey
  if(signed.data.session.locked)await call('unlock',{recoveryKey})
  const data=await state()
  proc.deviceId=data.session.deviceId
  const settings=data.settings
  if(era===1) await call('settings.save',{settings:{...settings,retryCount:0,model:{...settings.model,
    provider:'local',model:'周期核对',roles:['chat'],endpoint:'http://127.0.0.1:'+modelPort+'/'+name+'/v1'}}})
  mark('启动宿主 '+name+era,{pid:proc.pid,deviceId:proc.deviceId})
  return d
}
async function until(d,test,name,timeout=30000){
  const deadline=Date.now()+timeout
  let data
  do {
    data=await d.state()
    if(test(data))return data
    await wait(140)
  }while(Date.now()<deadline)
  snapshot('timeout-'+name,data)
  throw new Error('超时 '+name)
}
async function advance(ms) {
  offset+=ms
  await Promise.all([...devices].map(d=>d.shift()))
  mark('仅模拟时钟推进',{ms,active:[...devices].map(d=>d.name+d.era)})
}
async function createSchedule(a){
  const agent=(await a.call('agent.create',{name:'小禾',role:'周报整理'})).data.agents[0]
  room=(await a.call('create',{kind:'project',title:'每周进度核对',goal:'每周按期次交付一份独立核对记录',agentIds:[agent.id]})).result
  await a.tasks()
  const dialog=a.page.locator('dialog[open]')
  await button(a.page,'周期任务').click()
  await button(dialog,'新建周期任务').click()
  await dialog.getByLabel('每期工作要求').fill(title)
  await dialog.getByLabel('重复周期').selectOption('weekly')
  await dialog.getByLabel('首次派工时间').fill(first)
  check('界面要求另行确认追溯补做',await button(dialog,'确认创建').isDisabled())
  await dialog.getByRole('checkbox').check()
  await shoot(a,'01-create-weekly')
  const created=await commandButton(a,dialog,'确认创建','schedule.create')
  report.creation=created.input
  scheduleId=created.result.scheduleId
  check('界面提交的时区和首期准确',created.input.firstAt===firstAt && created.input.timeZone==='Asia/Shanghai')
  await button(dialog,'关闭').click()
  const data=await until(a,d=>group(d).tasks.length===3 && at(d,0)?.status==='submitted' &&
    at(d,1)?.status==='submitted' && at(d,2)?.status==='failed','first-three')
  const t=at(data,0)
  const task={...room,taskId:t.id,version:t.version}
  await a.call('project.accept',task)
  const filename=dates[0]+'.md'
  const delivered=(await a.call('project.deliver',{...task,filename,backup:false})).data
  const path=join(data.settings.workspace,filename)
  check('首期验收后实际在隔离工作目录交付',at(delivered,0)?.status==='delivered'&&existsSync(path)&&
    readFileSync(path,'utf8').includes(dates[0]))
  if(existsSync(path)) writeFileSync(join(dir,filename),readFileSync(path))
  const before=await a.focus()
  snapshot('02-before-stop',before)
  await a.page.locator('button.task').nth(2).waitFor()
  await a.page.getByText(filename,{exact:false}).first().waitFor({timeout:5000}).catch(()=>{})
  await shoot(a,'02-before-stop')
  check('停机前保存已交付、待验收和失败三种状态',group(before).tasks.map(t=>t.status).join() === 'delivered,submitted,failed')
  return before
}
async function takeover(b,a) {
  await b.tasks()
  await button(b.page,'整个项目的调度').click()
  const dialog=b.page.locator('dialog[open]')
  const preview=(await commandButton(b,dialog,'本机接管','control.preview')).result
  report.preview=preview
  await button(dialog,'确认接管').waitFor()
  await shoot(b,'06-transfer-preview')
  const {input}=await commandButton(b,dialog,'确认接管','control.takeover')
  report.takeover=input
  if(mode==='clean') await a.focus()
  await b.focus()
  const owned=await until(b,d=>group(d).control.canRun && group(d).control.holderId===b.proc.deviceId,'takeover')
  snapshot('07-new-owner',owned)
  const replays=[]
  for(let i=0;i<2;i++){
    try { await b.call('control.takeover',input); replays.push('已返回') }
    catch(e){ replays.push(e.message) }
  }
  mark('原请求编号重复接管两次',{replays})
  report.takeoverReplays=replays
}
async function journey(){
  await build({root:join(root,'ui'),base:'./',configFile:false,plugins:[vue()],logLevel:'error',
    build:{outDir:ui,emptyOutDir:false,target:'es2023'}})
  browser=await launch()
  report.browser=browser.version()
  model.listen(0,'127.0.0.1')
  await once(model,'listening')
  modelPort=model.address().port
  const a1=await boot('A')
  const before=await createSchedule(a1)
  await a1.stop()
  await advance(2*week)
  const a=await boot('A')
  check('原设备确实关停重启且时钟推进 14 天',a.proc.deviceId===a1.proc.deviceId &&
    a.proc.pid!==a1.proc.pid && a1.proc.code===0 && report.marks.some(m=>m.ms===2*week&&!m.active.length))
  await a.focus()
  const waiting=await until(a,d=>group(d).tasks.length===5 && at(d,3)?.status==='running' &&
    at(d,4)?.status==='submitted' && report.calls.some(m=>m.date===dates[3]),'current-ahead')
  snapshot('03-current-ahead',waiting)
  check('重启自动补入两期，未重派前三期',group(waiting).schedules[0].issued===5 &&
    group(waiting).tasks.every((t,i)=>t.id==='schedule.task.'+scheduleId+'.'+i && t.title.includes(dates[i]))
    && dates.slice(0,5).every(date=>requestCounts[date]===1))
  check('待验收和中断期没有被自动验收或重试',[0,1,2].every(i=>at(before,i).status===at(waiting,i).status &&
    at(before,i).version===at(waiting,i).version && at(before,i).id===at(waiting,i).id))
  await a.tasks()
  await a.page.locator('button.task').nth(4).waitFor()
  await shoot(a,'03-current-ahead')
  await button(a.page,'周期任务').click()
  await a.page.getByText(/已派发 5 期/).first().waitFor()
  await shoot(a,'04-five-issued')
  if(mode==='clean'){
    releaseLate()
    const returned=await until(a,d=>at(d,3)?.status==='submitted','late-success')
    check('上周候选迟到只进入上周，本周内容和版本不变',
      at(returned,3).text.includes(dates[3]) && at(returned,4).text===at(waiting,4).text &&
      at(returned,4).version===at(waiting,4).version && !at(returned,4).text.includes(dates[3]))
    await a.focus()
    snapshot('05-late-arrival',await a.focus())
  } else {
    if(mode==='delivered'||mode==='accepted'){
      const target=at(waiting,4)
      const task={...room,taskId:target.id,version:target.version}
      const accepted=(await a.call('project.accept',task)).data
      check('上一期仍在途时本期验收生效',at(accepted,3).status==='running'&&at(accepted,4).status==='accepted')
      if(mode==='delivered'){
        const filename=dates[4]+'.md'
        const delivered=(await a.call('project.deliver',{...task,filename,backup:false})).data
        const file=join(delivered.settings.workspace,filename)
        check('上一期仍在途，本期已实际写入正式文件',
          at(delivered,3).status==='running' && at(delivered,4).status==='delivered' &&
          existsSync(file) && readFileSync(file,'utf8').includes(target.text))
        if(existsSync(file))writeFileSync(join(dir,filename),readFileSync(file))
      }
      snapshot('05-'+mode+'-before-loss',await a.focus())
    }
    await a.disconnect()
    const offline=await a.focus()
    snapshot('05-disconnected',offline)
    check('旧设备与回环协作服务真实断开',!offline.online)
    await advance(301000)
  }
  const b=await boot('B')
  check('新机有不同安装与设备标识',b.proc.deviceId!==a.proc.deviceId)
  await takeover(b,a)
  if(mode!=='clean'){
    const bDone=await until(b,d=>[3,4].every(i=>
      ['paused','failed','submitted','accepted','delivered'].includes(at(d,i)?.status)),'recovered')
    snapshot('08-before-old-reply',bDone)
    releaseLate()
    const lateState=await until(a,d=>at(d,3).status!=='running','old-reply')
    snapshot('08-old-late-received-offline',lateState)
    check('迟到答复实际回到了旧端的本机模型连接',report.calls.some(c=>c.date===dates[3]&&c.name==='A'&&c.disconnected===false))
    await a.reconnect()
    await a.focus()
    await a.focus()
    await wait(300)
    const after=await b.focus()
    check('旧机迟到的结果没有改写新机两期版本',[3,4].every(i=>at(bDone,i).version===at(after,i).version &&
      at(bDone,i).status===at(after,i).status && at(bDone,i).text===at(after,i).text))
  }
  const old=await a.focus()
  snapshot('09-old-fenced',old)
  check('旧端无继续调度资格',!group(old).control.canRun)
  await a.stop()
  const final=await b.focus()
  snapshot('10-restored',final)
  const project=group(final)
  const history=(await b.call('history.page',{...room,beforeSeq:10000,limit:100})).result.messages.map(({seq,text})=>({seq,text}))
  json('10-group-history',history)
  report.perPeriod=dates.slice(0,5).map((date,i)=>({
    date, id:at(final,i)?.id, status:at(final,i)?.status,
    rows:project.tasks.filter(t=>t.title.includes(date)).length,
    calls:report.calls.filter(c=>c.date===date).map(c=>c.name),
    announced:history.filter(m=>m.text.includes(date)&&m.text.startsWith('工作计划')).length,
    submitted:history.filter(m=>m.text.includes(date)&&m.text.includes('候选稿已生成')).length,
  }))
  check('新端每期仅有一个任务，沿用原来的任务编号',project.tasks.length===5 &&
    report.perPeriod.every((p,i)=>p.rows===1 && p.id===at(waiting,i).id))
  check('新旧两端每期只调用一次模型',report.perPeriod.every(p=>p.calls.length===1),report.perPeriod)
  check('已生成本期不重复执行',report.perPeriod[4].calls.length===1)
  check('每期只发布一次工作计划',report.perPeriod.every(p=>p.announced===1))
  check('群中每期公开的候选通知不重复',report.perPeriod.every(p=>p.submitted<=1))
  const expected=mode==='delivered'||mode==='accepted'?mode:'submitted'
  check('新端保留本期原状态、版本和内容',at(final,4).status===expected &&
    at(final,4).version===at(waiting,4).version && at(final,4).text===at(waiting,4).text)
  await b.tasks()
  await b.page.locator('button.task').filter({hasText:dates[4]}).click()
  if(at(final,4).text)await b.page.getByText(at(final,4).text,{exact:false}).first().waitFor()
  await shoot(b,'10-restored-task')
  await b.stop()
  const b2=await boot('B')
  await b2.focus()
  let loaded=await b2.focus()
  for(let i=0;i<3;i++)loaded=await b2.focus()
  snapshot('11-second-restart',loaded)
  check('新端再重启并重复刷新不会重派任何既有期次',group(loaded).tasks.length===5 &&
    group(loaded).tasks.every((t,i)=>t.id===project.tasks[i].id && t.version===project.tasks[i].version &&
    t.status===project.tasks[i].status) && report.calls.length===report.perPeriod.reduce((n,p)=>n+p.calls.length,0))
  if(mode==='clean'){
    await b2.stop()
    await advance(2*week)
    const b3=await boot('B')
    await b3.focus()
    const extra=await until(b3,d=>at(d,5)?.status==='submitted'&&at(d,6)?.status==='submitted','second-gap')
    snapshot('12-second-gap',extra)
    check('再次停机两周，新机仍按原时区和原目标补两期',group(extra).schedules[0].issued===7 &&
      group(extra).schedules[0].nextAt===firstAt+7*week && dates.every((date,i)=>requestCounts[date]===1 &&
        at(extra,i).title.endsWith(title)))
    const paused=at(extra,2)
    await b3.tasks()
    await b3.page.locator('button.task').filter({hasText:dates[2]}).click()
    if(paused.modelSelectionRequired){
      check('接管后服务地址有变化，界面禁用直接重试',await button(b3.page,'重试').isDisabled())
      await button(b3.page,'重新选择任务模型').click()
      await b3.page.getByLabel('任务模型',{exact:true}).fill('周期核对')
      await b3.page.getByLabel('任务推理强度',{exact:true}).selectOption('default')
      await b3.page.getByLabel(/本人已核对服务、模型和推理强度/).check()
      await shoot(b3,'13-confirm-model')
      await commandButton(b3,b3.page,'仅修改当前任务','task.model')
    }
    const {input}=await commandButton(b3,b3.page,'重试','project.retry')
    await b3.call('project.retry',input)
    const resumed=await until(b3,d=>at(d,2)?.status==='submitted','resume-paused')
    snapshot('13-manual-resume',resumed)
    check('明确恢复中断期后只重试一次并保留任务编号',at(resumed,2).id===paused.id &&
      requestCounts[dates[2]]===2 && group(resumed).tasks.length===7)
  }
  check('无脚本或页面异常',report.errors.length===0)
  mark('完成',{passed:report.checks.filter(r=>r.pass).length,total:report.checks.length})
}
try {
  await journey()
} catch(e){
  report.failure=e.stack
  console.error(e)
  process.exitCode=1
} finally {
  releaseLate()
  for (const device of devices) await device.stop().catch(e=>report.errors.push(e.message))
  await browser?.close()
  if (model.listening) await new Promise(done=>model.close(done))
  db.close()
  temp.remove()
  report.finished=real()
  report.sourceAfter=sourceDigests()
  report.files=readdirSync(dir).filter(s=>s!=='report.json').map(file=>({file,sha256:hash(readFileSync(join(dir,file)))}))
  persist()
  if(report.checks.some(c=>!c.pass))process.exitCode=1
}

