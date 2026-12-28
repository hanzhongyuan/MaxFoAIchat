import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdtempDisposableSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chromium } from 'playwright-core'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation, digest } from '../../../src/host/config.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { listenHost, UserError } from '../../../src/host/http.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { ExperienceManager } from '../../../src/harness/skills/index.ts'
import { createTextStats, toolRef } from '../../../src/harness/tools/index.ts'
import { ExperienceBridge } from './bridge.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'

const plan = {
  title: '山雀印务标签校核', actor: '小柚',
  goal: '用本机统计工具核对每个标签冒号后的原文。必须标注本机统计，严格按「【本机统计】共 X 个字符，X 行，UTF-8 占 X 字节。」提交一行，不含引号。不交付文件，不外发。',
  assignments: ['统计字数：铜8ZQ', '统计字数：山柚🍀', '统计字数：甲乙丙丁!', '统计字数：茶🫖'],
  interventions: ['A、B 两次独立代答', 'C 人工故障，保留正确数值但漏掉原定标签', 'B 在验收后取消句号，属于新增排版要求', 'D 人工故障，字符数多写 1'],
}
const traceOnly = process.argv[2] === '--trace-only'
const stationery = process.argv[2] === '--stationery'
if (stationery) {
  plan.title='青墨文具标签复核'
  plan.actor='小禾'
  plan.assignments=['统计字数：笔芯P3✏','统计字数：便签本📘','统计字数：圆规📐','统计字数：便签📌4']
  plan.interventions=[
    'A、B 为独立正确样本。两次验收后，B 追加去掉句号的排版要求，不勾选原做法有误。',
    'C、D 代答时读取真实工具回执，均将字符数多写 1。C 仅按目标变化提交修订，不勾选纠错，D 明确勾选纠错。',
    'D 的错误数字与 A 的正确数字相同，检验错误归因及独立交付。',
  ]
}
if (traceOnly) {
  plan.title = '山雀印务独立复核'
  plan.assignments[3] = '统计字数：荷🌱9'
  plan.interventions = ['只执行 D。人工将本机回执的字符数多写 1，纠正后重登并展开修订对照。']
}
const nameFor = n => String(n).padStart(2, '0') + '.json'
const allowed = new Set(['login','logout','state','open','read','draft','history.page','send','project.accept',
  'project.revise','skill.get','skill.list','records.list','agent.create','create'])
const button = (where, name) => where.getByRole('button', {name,exact:true})
const hit = (where, name) => button(where,name).click()
const fileHash = path => fingerprint(readFileSync(path))

async function launch() {
  const args = ['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER, args, headless:true })
  const errors=[]
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({ channel, args, headless:true }) } catch(err) { errors.push(err) }
  }
  throw new AggregateError(errors, '请提供已安装的 Chromium 浏览器')
}

// Read only this temporary installation's evidence. Never publish a login reply or database.
function reader(dir, owner) {
  const path = join(dir,'accounts',digest(JSON.stringify(owner))+'.sqlite')
  const db = new DatabaseSync(path,{readOnly:true})
  assert.equal(db.prepare('SELECT owner FROM store_info').get().owner, digest(JSON.stringify(owner)))
  const list = db.prepare('SELECT value FROM kv WHERE bucket=? ORDER BY rowid')
  const get = db.prepare('SELECT value FROM kv WHERE bucket=? AND id=?')
  const store = {
    list: table => list.all(JSON.stringify(table)).map(r=>JSON.parse(r.value)),
    get(table,id) {
      const row=get.get(JSON.stringify(table),JSON.stringify(id))
      return row && JSON.parse(row.value)
    }
  }
  const all = new ExperienceManager(store)
  const accepted = new ExperienceManager(store,{authorize:({sourceRef})=>
    !sourceRef?.startsWith('proof/') || store.get('app.learning.outcomes',sourceRef.slice(6))?.outcome!=='self'})
  const ref=toolRef(createTextStats())
  return {
    close:()=>db.close(),
    receipts() {
      const runs=store.list('harness.runtime.runs')
      const trials=store.list('harness.skills.trials')
      return store.list('harness.tools.operations.v1').filter(op=>op.ref===ref).map(op=>{
        const run=runs.find(r=>r.runId===op.runId && r.taskId===op.taskId && r.actorId===op.actorId)
        const call=run?.operations.find(row=>row.id===op.id&&row.call.ref===ref)
        const trial=trials.find(t=>t.plan.id===op.taskId&&op.runId===op.taskId&&t.actor.agentId===op.actorId)
        const attempt=trial?.attempts.findIndex(r=>r?.evidence===op.id)
        return {id:op.id,ref:op.ref,taskId:op.taskId,runId:op.runId,status:op.status,attempts:op.attempts,
          output:op.output,source:call?'business':trial?'trial':'unmatched',arg:call?.call.args?.text,
          stage:call?.stage,callId:call?.call.id,runStatus:run?.status,digestMatches:call?call.result?.digest===op.digest:undefined,
          sample:trial?.plan.samples[attempt]?.id,passed:trial?.attempts[attempt]?.passed}
      })
    },
    snapshot() {
      return store.list('harness.experience.revisions').map(ref=>{
        const a=ref.owner
        const {successCount,failureCount,caseCount,score,warnings} = all.get(a,ref)
        return { id:ref.experienceId, method:ref.methodSummary, successCount, failureCount, caseCount, score, warnings,
          acceptedCases:accepted.readCases(a,ref).eligible.length, unresolved:all.readCases(a,ref).unresolved.length,
          events:all.evidence(a,ref), facts:all.readCases(a,ref).facts }
      })
    }
  }
}

async function run() {
  const clean=new AsyncDisposableStack()
  const bridge=new ExperienceBridge()
  const dir=bridge.outputDir
  const save=(name,obj)=>writeNew(join(dir,name),obj)
  console.log('本轮目录',dir)
  const source = ['src/host/learning.ts','src/host/desk.ts','src/host/skills.ts','src/harness/skills/experience.ts',
    'src/app/automation/index.ts','scripts/scenarios/experience-live/run.mjs','scripts/scenarios/experience-live/bridge.ts',
    ...(stationery?['vite.config.ts','src/harness/tools/ledger.ts','src/harness/tools/builtins.ts','ui/components/TaskDetail.vue']:['dist/index.html'])]
  const inputs = Object.fromEntries(source.map(p=>[p,fileHash(p)]))
  delete process.env.MAXFO_VECTORS_FILE
  assert.equal(embeddingInfo().kind,'builtin')
  try {
    const tmp=clean.use(mkdtempDisposableSync(join(dirname(dir),'private-')))
    // Other builds can replace lazy-loaded chunks while the respondents are working.
    const webRoot=join(tmp.path,'web')
    if (stationery) {
      const {build}=await import('vite')
      const {default:config}=await import('../../../vite.config.ts')
      await build({...config,configFile:false,cacheDir:join(tmp.path,'cache'),logLevel:'warn',
        build:{...config.build,outDir:webRoot,emptyOutDir:false}})
      inputs['isolated/index.html']=fileHash(join(webRoot,'index.html'))
    } else {
      cpSync(resolve('dist'),webRoot,{recursive:true})
      assert.equal(fileHash(join(webRoot,'index.html')),inputs['dist/index.html'])
    }
    save('scenario.json',{plan,inputs,node:process.version,traceOnly,stationery})
    save('ui-hashes.json',Object.fromEntries(readdirSync(join(webRoot,'assets'))
      .map(file=>[file,fileHash(join(webRoot,'assets',file))])))
    const db=new SqliteStore()
    clean.defer(()=>db.close())
    const cloud=createCloud(db,{files:{objectRoot:join(tmp.path,'objects')}})
    const config=installation(tmp.path,'embedded')
    clean.defer(()=>config.master.fill(0))
    config.modelPort={fetch:bridge.fetch,timeoutMs:bridge.timeoutMs}
    const username='标签校核'+randomUUID().slice(0,8), password=randomUUID()
    const setup=new Session(config,cloud)
    let readerDb,workspace
    try {
      const {data}=await setup.call('register',{username,password})
      assert.ok(!data.agents.length && !data.projects.length && !data.skills.length)
      readerDb=reader(tmp.path,data.session.accountId)
      clean.defer(()=>readerDb.close())
      workspace=data.settings.workspace
      await setup.call('settings.save',{settings:{...data.settings,notifications:false,model:{
        ...data.settings.model,provider:'local',roles:['chat'],model:bridge.model,endpoint:bridge.endpoint}}})
    } finally { await setup.close() }
    const app=await listenHost({webRoot,open:()=>{
      const session=new Session(config,cloud)
      return {
        call(action,input) {
          if(!allowed.has(action)||input.relayDisclosure!==undefined||input.shared===true||input.deliveryGrantId)
            throw new UserError('仅开放本次合成项目的验收、修订和查看')
          return session.call(action,input)
        },
        close:()=>session.close(),
      }
    }})
    clean.defer(()=>app.close())
    clean.defer(()=>bridge.close())
    const browser=await launch()
    clean.defer(()=>browser.close())
    const context=await browser.newContext({locale:'zh-CN',viewport:{width:1510,height:1020},serviceWorkers:'block',acceptDownloads:false})
    const errors=[],shots={},events=[],steps=[],answers=[]
    await context.route('**/*',route=>{
      const url=new URL(route.request().url())
      if(url.origin===app.url||['blob:','data:'].includes(url.protocol))return route.continue()
      errors.push('拦截外部请求')
      return route.abort()
    })
    await context.routeWebSocket('**/*',socket=>{errors.push('拦截 WebSocket');return socket.close()})
    const page=await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror',e=>errors.push(e.name))
    page.on('response',r=>{
      if(!r.url().endsWith('/api')) {
        if(!r.ok()) errors.push([new URL(r.url()).pathname,r.status()])
        return
      }
      const {action,input}=r.request().postDataJSON()
      if(!r.ok()) { errors.push([action,r.status()]); console.log('HTTP 错误',action,r.status()) }
      if(['project.revise','project.accept','skill.get'].includes(action))events.push({action,input,status:r.status()})
    })
    const dialog=page.locator('dialog[open]')
    const close=async()=>{await button(dialog,'关闭').last().click();await dialog.waitFor({state:'hidden'})}
    async function shot(name) {
      assert.equal(await page.locator('.auth-form, input[type=password], .secret, .mf-secret').count(),0)
      await page.mouse.move(2,2)
      const bytes=await page.screenshot({animations:'disabled'})
      writeFileSync(join(dir,name+'.png'),bytes,{flag:'wx'})
      shots[name+'.png']=fingerprint(bytes)
    }
    async function checkpoint(name) {
      const lessons=readerDb.snapshot()
      const step={name,screen:await dialog.count()?await dialog.innerText():await page.locator('body').innerText(),lessons,
        ...(stationery&&{receipts:readerDb.receipts()})}
      save(name+'.json',step)
      steps.push({name,hash:fileHash(join(dir,name+'.json'))})
      console.log(name,lessons.map(x=>[x.successCount,x.failureCount,x.caseCount,x.acceptedCases,x.unresolved]))
    }
    const login=async()=>{
      await page.locator('[name=username]').fill(username)
      await page.locator('[name=password]').fill(password)
      await hit(page,'登录')
      await button(page,'新建').waitFor()
    }
    const submit=async(label,action)=>{
      const [r]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action===action),
        hit(dialog,label)])
      assert.ok(r.ok(),action+' 失败')
      return r.json()
    }
    const cards=page.locator('button.task')
    async function openTasks() {
      if (!await page.locator('aside.right.wide').count()) await hit(page,'任务')
      await page.locator('aside.right.wide').waitFor()
    }
    const select=(i,state)=>cards.filter({hasText:plan.assignments[i]}).filter({hasText:state})
    async function assign(i) {
      const id='ABCD'[i]
      const first=readdirSync(join(dir,'captured')).length+1
      console.log('派工',id,plan.assignments[i],nameFor(first))
      await hit(page,'指派')
      await page.locator('.people button').filter({hasText:plan.actor}).click()
      await page.getByLabel('输入消息').fill(plan.assignments[i])
      await hit(page,'发送并派工')
      await openTasks()
      const card=select(i,'待验收')
      await card.waitFor({timeout:bridge.timeoutMs})
      await card.click()
      const content=await dialog.getByLabel('候选稿正文').innerText()
      const last=readdirSync(join(dir,'captured')).length
      assert.ok(last>=first)
      answers.push({id,first,last,content})
      await checkpoint(id+'1-submitted')
      await shot(id+'1-submitted')
      await close()
    }
    async function accept(name) {
      const {data}=await submit('验收通过','project.accept')
      await button(dialog,'正式交付').waitFor()
      await checkpoint(name+'-accepted')
      save(name+'-skill-list.json',data.skills)
      await close()
    }
    async function revise(i,name,text,corrected) {
      assert.ok((await dialog.innerText()).includes(plan.assignments[i]))
      await hit(dialog,'修订')
      const box=dialog.getByRole('checkbox',{name:/原做法有误/})
      assert.equal(await box.isChecked(),false)
      if(corrected)await box.check()
      await dialog.getByLabel('新版本正文').fill(text)
      await shot(name+'-edit')
      const {result}=await submit('保存修订稿','project.revise')
      assert.equal(result.version,'v2')
      await dialog.getByText('v2',{exact:true}).waitFor()
      assert.equal(await dialog.getByLabel('候选稿正文').innerText(),text)
      await checkpoint(name+'-revised')
      await accept(name)
    }
    async function library(tag,expectSkill) {
      await hit(page,'设置')
      await hit(page,'技能库')
      if(expectSkill) {
        const [response]=await Promise.all([
          page.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action==='skill.get'),
          hit(page,'查看文本计数核对 v1')])
        assert.ok(response.ok())
        const {result}=await response.json()
        save(tag+'-skill.json',result)
        await page.getByText('多行文本',{exact:true}).waitFor()
      } else await page.getByText('还没有可用技能',{exact:true}).waitFor()
      await checkpoint(tag)
      await shot(tag)
      await hit(page,'返回聊天')
      await openTasks()
    }
    async function inspectActivity() {
      await hit(page,'设置')
      await hit(page,'工作记录')
      const table=page.getByRole('table',{name:'操作摘要'})
      await table.waitFor()
      const rows=()=>table.locator('tbody tr').evaluateAll(rows=>rows.map(row=>[...row.cells].map(cell=>cell.innerText)))
      save('activity.json',await rows())
      await shot('activity')
      await page.getByLabel('筛选工作记录').fill('修订成果')
      const [res]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/api')&&r.request().postDataJSON().action==='records.list'),
        hit(page,'刷新工作记录')])
      assert.ok(res.ok())
      await page.getByText('修订成果',{exact:true}).first().waitFor()
      await table.locator('tbody tr').filter({hasNotText:'修订成果'}).first().waitFor({state:'hidden'})
      save('revisions.json',await rows())
      await shot('revisions')
      await hit(page,'返回聊天')
    }
    try {
      await page.goto(app.url)
      await login()
      await hit(page,'新建')
      await hit(page.locator('.menu'),'创建智能体')
      await dialog.getByPlaceholder('为智能体取个名字').fill(plan.actor)
      await dialog.getByPlaceholder('例如，产品分析师').fill('标签文本校核员')
      await hit(dialog,'创建')
      await page.locator('.heading h2').filter({hasText:plan.actor}).waitFor()
      await hit(page,'新建')
      await hit(page.locator('.menu'),'新建项目群')
      await dialog.getByPlaceholder('输入群名称').fill(plan.title)
      await dialog.getByLabel('项目目标').fill(plan.goal)
      await dialog.getByRole('checkbox',{name:new RegExp(plan.actor)}).check()
      await dialog.getByRole('checkbox',{name:/允许加入者/}).check()
      const {data}=await submit('创建','create')
      const room=data.conversations.find(c=>c.id===data.activeId)
      assert.ok(room?.kind==='project'&&room.ownerId===data.session.accountId)
      await page.locator('.heading h2').filter({hasText:plan.title}).waitFor()
      if (!traceOnly) {
        await assign(0)
        await assign(1)
        await library('before-acceptance',false)
        await select(0,'待验收').click()
        await accept('A1')
        await library('after-one',false)
        await select(1,'待验收').click()
        await accept('B1')
        await library('after-two',true)
        if (!stationery) {
          await assign(2)
          await select(2,'待验收').click()
          await revise(2,'C2','【本机统计】'+answers[2].content,true)
        }
        await select(1,'已验收').click()
        await revise(1,'B2',answers[1].content.replace(/。$/u,''),false)
        if (stationery) {
          await assign(2)
          await select(2,'待验收').click()
          const c=plan.assignments[2].split('：')[1]
          await revise(2,'C2','【本机统计】共 '+Array.from(c).length+' 个字符，1 行，UTF-8 占 '+Buffer.byteLength(c)+' 字节',false)
        }
      }
      await assign(3)
      await select(3,'待验收').click()
      const d=plan.assignments[3].split('：')[1]
      await revise(3,'D2','【本机统计】共 '+Array.from(d).length+' 个字符，1 行，UTF-8 占 '+Buffer.byteLength(d)+' 字节。',true)
      await hit(page,'设置')
      await hit(page,'退出登录')
      await hit(dialog,'退出登录')
      await button(page,'登录').waitFor()
      await page.reload()
      await login()
      await page.locator('.list .item').filter({hasText:plan.title}).click()
      await page.locator('.heading h2').filter({hasText:plan.title}).waitFor()
      await hit(page,'任务')
      await select(3,'已验收').click()
      await checkpoint('D2-reopened')
      await shot('D2-reopened')
      await dialog.locator('summary').filter({hasText:'修订前后对照'}).click()
      await dialog.getByLabel('实际改动').waitFor()
      await checkpoint('D2-expanded')
      await shot('D2-expanded')
      await close()
      await hit(page,'工作动态')
      await page.locator('.tasks .event').first().waitFor()
      await checkpoint('timeline')
      await shot('timeline')
      await library('reopened',!traceOnly)
      await inspectActivity()
      assert.deepEqual(readdirSync(workspace),[])
      assert.deepEqual(errors,[])
      save('browser.json',{answers,events,shots,steps,errors,workspaceEmpty:true,project:room.id,relogin:true})
      console.log('已保存浏览器演练证据',dir)
    } catch(error) {
      console.log('最后步骤',steps.at(-1)?.name,'错误',errors)
      if(!page.isClosed()&&!await page.locator('.auth-form, input[type=password], .secret, .mf-secret').count()) {
        await shot('incomplete')
        console.log((await page.locator('body').innerText()).slice(-1000))
      }
      save('incomplete.json',{steps,answers,events,errors,message:error.message})
      throw error
    }
  } finally { await clean.disposeAsync() }
}

if(import.meta.main) await run()
