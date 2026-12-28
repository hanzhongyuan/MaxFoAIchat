// Run from the repository root under Node 24. Reply only after the request file appears.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, mkdtempDisposableSync, readFileSync, readdirSync,
  realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import config from '../../../vite.config.ts'
import { InProcessModel, fingerprint, writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { createCloud, listenCloud, createCloudClient } from '../../../src/cloud/index.ts'
import { bucket, key } from '../../../src/cloud/control/state.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { Session } from '../../../src/host/session.ts'
import { installation, digest } from '../../../src/host/config.ts'
import { listenHost } from '../../../src/host/http.ts'
import { SyncClient } from '../../../src/app/sync/index.ts'

const repo = resolve(import.meta.dirname, '../../..')
const base = join(repo, 'artifacts', 'file-retention-life')
mkdirSync(base, { recursive:true })
assert.equal(realpathSync.native(base), base)
const out = mkdtempSync(join(base, 'run-'))
const privateDir = mkdtempDisposableSync(join(base, 'tmp-'))
const tmp = privateDir.path
assert.ok(realpathSync.native(tmp) === tmp && tmp.startsWith(join(base, 'tmp-')))
process.env.TMPDIR = process.env.TMP = process.env.TEMP = tmp
delete process.env.MAXFO_VECTORS_FILE
const finish = new AsyncDisposableStack()
const actualNow = Date.now
const realTime = () => new Date(actualNow()).toISOString()
let now = actualNow()
const trace = { started:realTime(), node:process.version, script:fingerprint(readFileSync(import.meta.filename)),
  mode:'real localhost cloud HTTP + web sockets, isolated SQLite, remote Session, loopback web UI',
  clock:'Date.now in this process only. Browser uses its normal wall clock.', events:[], cloud:{}, ui:[], model:[], uiErrors:[] }
const mark = (event, info = {}) => {
  trace.events.push({ event, at:realTime(), simulated:now, ...info })
  console.log(event, JSON.stringify(info))
}
console.log('Evidence', out)
const model = new InProcessModel(['auxiliary','chat'], async (question, signal) => {
  const prefix = join(out, question.ref.slice(0,16))
  const reply = prefix + '-reply.md'
  assert.ok(!existsSync(reply))
  writeNew(prefix + '-request.json', question.input)
  const entry = { id:question.ref, issued:realTime(), role:question.role }
  trace.model.push(entry)
  console.log('REQUEST',prefix+'-request.json')
  const answer = await waitForReply(reply,signal,120,path => readFileSync(path),
    data => new TextDecoder('utf8',{fatal:true}).decode(data).trim() || undefined)
  entry.answered = realTime()
  entry.result = fingerprint(answer)
  return answer
})
const vaults = new Map()
const sessions = new Map()
const wire = []
const snapshots = []
const serverRows = []
const originalSeal = SyncClient.prototype.sealShared
const rawFetch = globalThis.fetch
const sourceName = '自用园艺簿.csv'
const lines = ['原机页首,牡丹3972', '书架旁,薄荷3盆', '窗台,罗勒2盆', '原机页尾,水壶8713']
const sourceText = lines.join('\r\n')
const excerpt = lines.slice(1,3).join('\n')
const sharedName = '花圃查阅说明.md'
const sharedText = '请把小花盆放在北窗旁，留出一条浇水通道。'
const attachmentText = '本周六上午九点，大家在花园西门集合。请自带手套。'
const attachment = { name:'周六集合.txt', base64:Buffer.from(attachmentText).toString('base64') }
const filename = '园艺小组通知.md'
const localOnlyName = '园艺组内部备忘.md'
const title = '社区花园小组'
const ask = '根据本条消息里的附件写一则两句话的邻里活动通知，保留时间、地点和携带物品。只输出通知正文。'
const call = (session,action,input={}) => session.call(action,{requestId:randomUUID(),...input})
const result = async (...args) => (await call(...args)).result
const rejected = async (promise, label, pattern) => {
  let message
  try { await promise } catch(error) { message = error.message }
  assert.ok(message, label + ' 没有按预期阻止')
  if (pattern) assert.match(message,pattern)
  mark(label,{ message })
}
const button = (scope,name) => scope.getByRole('button',{name,exact:true})
const photo = async (page,name) => {
  assert.equal(await page.locator('.secret,.mf-secret,input[type=password]:not(:placeholder-shown)').count(),0)
  await page.mouse.move(0,0)
  const image = await page.screenshot({animations:'disabled'})
  writeFileSync(join(out,name+'.png'),image,{flag:'wx'})
  mark(name,{ screenshot:fingerprint(image) })
}

try {
  const webRoot = join(tmp,'web')
  await build({ ...config,configFile:false,root:join(repo,'ui'),cacheDir:join(tmp,'cache'),logLevel:'error',
    build:{...config.build,outDir:webRoot,emptyOutDir:false} })
  const db = new SqliteStore(join(tmp,'cloud.sqlite'))
  finish.defer(() => db.close())
  const service = createCloud(db,{ files:{ objectRoot:join(tmp,'objects') } })
  const cloud = await listenCloud({ ...service, async call(action,input,token) {
    trace.cloud[action] = (trace.cloud[action] ?? 0) + 1
    if (!action.startsWith('auth.')) wire.push({action,input})
    const value = await service.call(action,input,token)
    if (action==='control.append') serverRows.push({batchId:input.batchId, position:value.position, hash:value.hash, part:value.hashes[0]})
    return value
  } },{host:'127.0.0.1',port:0})
  finish.defer(() => cloud.close())
  globalThis.fetch = (url,...args) => {
    assert.equal(new URL(url).origin,cloud.url)
    return rawFetch(url,...args)
  }
  Date.now = () => now
  SyncClient.prototype.sealShared = function(scope,body) {
    if (body?.contract==='maxfo.project.snapshot.1') snapshots.push({
      batchId:JSON.parse(scope)[2], body:JSON.stringify(body), temporary:JSON.stringify(body.groups.map(g=>g.temporary)),
    })
    return originalSeal.call(this,scope,body)
  }
  const start = name => {
    if (!vaults.has(name)) vaults.set(name,randomBytes(32).toString('base64'))
    const config = installation(join(tmp,name),'remote',vaults.get(name))
    config.modelPort = { fetch:model.fetch,timeoutMs:480000 }
    const host = new Session(config,createCloudClient(cloud.url))
    sessions.set(name,host)
    finish.defer(() => host.close())
    return host
  }
  const ui = async (name,session) => {
    const host = await listenHost({webRoot,open:()=>({call:(action,input)=>session.call(action,input),close(){}})})
    finish.defer(() => host.close())
    const page = await browser.newPage({viewport:{width:1410,height:960},acceptDownloads:true})
    finish.defer(() => page.close())
    page.setDefaultTimeout(10000)
    page.on('pageerror',error=>trace.uiErrors.push(error.message))
    page.on('response',response=>{
      if (response.url()===host.url+'/api') {
        const {action}=response.request().postDataJSON()
        if (action!=='state') trace.ui.push({name,action,status:response.status()})
      }
    })
    await page.route('**/*', route=>new URL(route.request().url()).origin===host.url ? route.continue() : route.abort())
    await page.goto(host.url)
    return page
  }
  const browser = await chromium.launch({headless:true,channel:'chrome',downloadsPath:tmp,
    args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
  finish.defer(() => browser.close())
  trace.browser = browser.version()
  const owner = start('original')
  const reader = start('member')
  const credentials = {username:'花园值日人',password:randomUUID()}
  const memberLogin = {username:'花园组员',password:randomUUID()}
  const registration = await call(owner,'register',credentials)
  const { accountId } = registration.data.session
  const { recoveryKey } = registration.result
  const settings = registration.data.settings
  assert.equal(settings.retentionDays,7)
  const originalRoot = settings.workspace
  const member = (await call(reader,'register',memberLogin)).data.session
  await call(owner,'friend.request',{username:member.username})
  const invite = (await call(reader,'state')).data.requests.find(row=>row.from.accountId===accountId)
  await call(reader,'friend.respond',{requestId:invite.id,accept:true})
  await call(owner,'settings.save',{settings:{...settings,model:{...settings.model,
    provider:'local',endpoint:model.endpoint,model:model.name,roles:['chat']}}})
  const actorId = (await call(owner,'agent.create',{name:'小芝',role:'社区通知撰稿'})).data.agents[0].id
  const conversationId = (await call(owner,'create',{kind:'project',title,agentIds:[actorId],memberIds:[member.accountId]})).data.activeId
  const room = {conversationId}
  const open = async host => (await call(host,'open',room)).data
  const project = data => data.projects.find(row=>row.conversationId===conversationId)
  await open(reader)
  await call(owner,'control.takeover',{...room,confirmed:true,expectedFence:0,headHash:null})
  writeNew(join(originalRoot,sourceName),sourceText)
  writeNew(join(originalRoot,sharedName),sharedText)
  const ft = (host,action,input={}) => result(host,'fileText.'+action,{...room,...input})
  await ft(reader,'request',{right:'read',confirmed:true})
  const applicationId = (await ft(owner,'options')).applications.find(a=>a.right==='read').applicationId
  const { selectionId,version } = await ft(owner,'select',{path:sharedName})
  await rejected(ft(owner,'share',{applicationId,selectionId,version}),'文字分享须单独确认',/确认/)
  await ft(owner,'share',{applicationId,selectionId,version,confirmed:true})
  const grant = (await ft(reader,'options')).grants.find(g=>g.mine && g.version===version)
  const link = {grantId:grant.grantId,version}
  assert.equal((await ft(reader,'read',link)).text,sharedText)
  assert.equal(existsSync(join((await open(reader)).settings.workspace,sharedName)),false)
  await ft(owner,'revoke',{grantId:grant.grantId,confirmed:true})
  await rejected(ft(reader,'read',link),'撤销单版分享后组员不能再读')
  assert.equal(wire.some(r=>r.action.startsWith('files.')),false)
  mark('组员经单独授权读取单版全文，未生成原件对象',{fileObjects:0,version})
  const sent = await call(owner,'send',{...room,agentId:actorId,text:ask,attachment})
  const message = sent.data.messages.find(m=>m.text===ask)
  assert.ok(message?.attachment?.id)
  const waitForTask = async (prior=[]) => {
    const deadline = performance.now()+500000
    do {
      const state = (await call(owner,'state')).data
      const task = project(state)?.tasks.find(row=>!prior.includes(row.id))
      if (task?.status==='submitted') return task
      if (task?.status==='failed') throw Error(task.reason ?? state.notice)
      await wait(200)
    } while (performance.now()<deadline)
    throw Error('未收到候选稿')
  }
  const task = await waitForTask()
  assert.ok(model.receipts.some(r=>r.digest===fingerprint(task.text)))
  const askFiles = readdirSync(out).filter(s=>s.endsWith('-request.json'))
  assert.ok(askFiles.some(name=>readFileSync(join(out,name),'utf8').includes(attachmentText)))
  mark('群附件进入软件请求，代答后由宿主保存候选稿',{draft:fingerprint(task.text),attachment:fingerprint(attachmentText)})
  const scope = {...room,actorId,taskId:task.id}
  const selection = {...scope,path:sourceName,from:2,to:3}
  await rejected(call(owner,'temporary.capture',selection),'选段须明确确认',/确认/)
  const page = await ui('original',owner)
  await button(page,'任务').click()
  await page.locator('button.task').first().click()
  const sheet = page.locator('dialog[open]').last()
  await button(sheet,'临时副本').click()
  await button(sheet,'从工作区添加').click()
  await sheet.getByRole('textbox',{name:'工作区相对路径'}).fill(sourceName)
  await sheet.getByRole('spinbutton',{name:'起始行'}).fill('2')
  await sheet.getByRole('spinbutton',{name:'结束行'}).fill('3')
  assert.equal(await button(sheet,'保存副本').isDisabled(),true)
  await sheet.getByRole('checkbox').check()
  const responseFor = (page,action) => page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action===action)
  const [capture] = await Promise.all([responseFor(page,'temporary.capture'),button(sheet,'保存副本').click()])
  const ref = (await capture.json()).result
  assert.equal(ref.version,fingerprint(sourceText))
  assert.equal(await sheet.locator('[aria-label="副本文字"]').textContent(),excerpt)
  await photo(page,'01-仅保存第2至3行')
  await page.close()
  const readTemp = (host,extra={}) => result(host,'temporary.read',{...scope,id:ref.id,version:ref.version,...extra})
  const before = await readTemp(owner)
  assert.equal(before.text,excerpt)
  assert.equal(before.ref.expiresAt,undefined)
  assert.equal((await readTemp(owner,{needOriginal:true})).status,'needs-original')
  await rejected(readTemp(reader),'普通组员不得读取任务摘录')
  const filesBegun = () => wire.filter(row=>row.action==='files.begin').map(row=>row.input.id)
  assert.deepEqual(filesBegun(),[message.attachment.id])
  assert.deepEqual(await result(owner,'backup.list'),[])
  const operation = {...room,taskId:task.id,version:task.version}
  await call(owner,'project.accept',operation)
  assert.equal((await readTemp(owner)).ref.expiresAt,undefined)
  now+=10_000
  const delivery = {...operation,filename,backup:true,requestId:randomUUID()}
  const receipt = await result(owner,'project.deliver',delivery)
  assert.equal(receipt.backup,'verified')
  const deadline = now+7*86400000
  const originalCopies = (await result(owner,'temporary.page',scope)).items
  assert.ok(originalCopies.length && originalCopies.every(row=>row.expiresAt===deadline))
  const [backup] = await result(owner,'backup.list')
  assert.equal(backup.name,filename)
  assert.equal(readFileSync(join(originalRoot,filename),'utf8'),task.text)
  assert.deepEqual(filesBegun(),[message.attachment.id,backup.id])
  now+=5_000
  assert.deepEqual(await result(owner,'project.deliver',delivery),receipt)
  assert.equal((await readTemp(owner)).ref.expiresAt,deadline)
  mark('明确备份后另建一个成果对象，重放不会延长七天',{temporaryBodies:originalCopies.length,
    deadline,deliveryTime:deadline-7*86400000,objects:filesBegun().length})
  await call(owner,'send',{...room,agentId:actorId,text:'请写一句花园组内部的盆栽清点提醒，只输出提醒，不需要活动通知。'})
  const localTask = await waitForTask([task.id])
  assert.ok(model.receipts.some(r=>r.digest===fingerprint(localTask.text)))
  const localOp = {...room,taskId:localTask.id,version:localTask.version}
  await call(owner,'project.accept',localOp)
  await call(owner,'project.deliver',{...localOp,filename:localOnlyName,backup:false})
  assert.deepEqual(filesBegun(),[message.attachment.id,backup.id])
  assert.equal(readFileSync(join(originalRoot,localOnlyName),'utf8'),localTask.text)
  await open(owner)
  const privateBackup = host => result(host,'backup.download',{id:backup.id})
  const download = host => result(host,'attachment.download',{...room,id:message.attachment.id})
  assert.deepEqual(await result(reader,'backup.list'),[])
  await rejected(privateBackup(reader),'普通组员无权下载群主的成果备份')
  assert.deepEqual(await download(reader),attachment)
  await reader.close()
  mark('组员可取原消息附件，未勾选备份的交付没有创建文件对象',{backedUp:filename,unbacked:localOnlyName})
  const device = start('second')
  const login = async host => (await call(host,'login',credentials)).data
  assert.equal((await login(device)).session.locked,true)
  await rejected(result(device,'restore.inventory'),'换机未解锁不可查看恢复清单',/解锁/)
  await rejected(privateBackup(device),'换机未解锁不可下载成果备份',/解锁/)
  const unlocked = (await call(device,'unlock',{recoveryKey})).data
  await open(device)
  await rejected(readTemp(device),'换机已解锁但未接管不可读取任务摘录')
  const takeover = async (host,previous) => {
    await open(previous)
    const {headHash,expectedFence} = await result(host,'control.preview',room)
    await call(host,'control.takeover',{...room,headHash,expectedFence,confirmed:true})
    await open(previous)
    const data = await open(host)
    assert.equal(project(data)?.control?.canRun,true,project(data)?.control?.label)
    return data
  }
  await takeover(device,owner)
  const synced = await readTemp(device)
  assert.equal(synced.text,excerpt)
  assert.equal(synced.status,'synced')
  assert.equal((await readTemp(device,{needOriginal:true})).status,'needs-original')
  const coverage = await result(device,'temporary.coverage',{...scope,sourceId:ref.sourceId,version:ref.version,from:1,to:4})
  assert.deepEqual(coverage.missing,[{unit:'line',from:1,to:1},{unit:'line',from:4,to:4}])
  const inventory = host=>result(host,'restore.inventory')
  const initial = await inventory(device)
  assert.deepEqual(initial.items.map(item=>item.kind).sort(),['attachment','backup','delivery','source'])
  assert.deepEqual(readdirSync(unlocked.settings.workspace),[])
  mark('接管后只读到选定两行，未选范围和原件仍缺失',{coverage:coverage.missing,
    inventory:initial.items.map(({kind,status})=>({kind,status}))})
  const beforePage = await ui('second',device)
  const backupsUI = async page => {
    await button(page,'设置').click()
    await button(page,'成果备份').click()
    await page.getByText(filename,{exact:true}).waitFor()
  }
  await backupsUI(beforePage)
  await button(beforePage,'换机清单').click()
  const beforeDialog = beforePage.getByRole('dialog',{name:'换机文件清单'})
  await beforeDialog.getByText('需重新提供原件').waitFor()
  await beforeDialog.getByText('仅有交付记录').waitFor()
  await photo(beforePage,'02-到期前的换机清单')
  await beforePage.close()
  await owner.close()
  await device.close()
  const ns = 'harness.copies.'+digest(JSON.stringify(accountId))
  const bodyStatus = name => {
    const local = SqliteStore.forAccount(join(tmp,name,'accounts'),accountId)
    try {
      return { bodies:originalCopies.filter(row=>local.get(ns+'.bodies',row.id)!==undefined).length,
        reference:local.get(ns+'.refs',ref.id)?.state, selectedBody:local.get(ns+'.bodies',ref.id)?.text===excerpt }
    } finally { local.close() }
  }
  now = deadline-1
  const justBefore = start('second')
  await login(justBefore)
  await open(justBefore)
  assert.equal((await readTemp(justBefore)).text,excerpt)
  await justBefore.close()
  const boundary = bodyStatus('second')
  assert.equal(boundary.selectedBody,true)
  mark('交付满七天前1毫秒重启可读',boundary)
  now = deadline
  const due = start('second')
  await login(due)
  await open(due)
  assert.deepEqual(await readTemp(due),{status:'expired'})
  assert.deepEqual((await result(due,'temporary.page',scope)).items,[])
  assert.ok(!(await inventory(due)).items.some(row=>row.kind==='source'))
  const cleaned = bodyStatus('second')
  assert.equal(cleaned.bodies,0)
  assert.equal(cleaned.reference,'expired')
  const offline = bodyStatus('original')
  mark('交付满七天，启动的接管端已删正文。原机仍处于关机状态',{second:cleaned,originalOffline:offline})
  const back = start('original')
  await login(back)
  await open(back)
  const originalClean = bodyStatus('original')
  assert.equal(originalClean.bodies,0)
  assert.equal(readFileSync(join(originalRoot,sourceName),'utf8'),sourceText)
  assert.equal(readFileSync(join(originalRoot,filename),'utf8'),task.text)
  assert.equal(readFileSync(join(originalRoot,localOnlyName),'utf8'),localTask.text)
  mark('原机再登录也清理正文，原件和两份正式交付逐字不变',originalClean)
  await open(due)
  const fresh = start('fresh')
  assert.equal((await login(fresh)).session.locked,true)
  const lockedPage = await ui('fresh',fresh)
  await button(lockedPage,'设置').click()
  await button(lockedPage,'成果备份').click()
  await lockedPage.getByText('这台设备还未解锁').waitFor()
  assert.equal(await button(lockedPage,'批量恢复').count(),0)
  await photo(lockedPage,'03-新机未解锁')
  await lockedPage.close()
  const unlockedFresh = (await call(fresh,'unlock',{recoveryKey})).data
  const workspace = unlockedFresh.settings.workspace
  await open(fresh)
  const third = await takeover(fresh,due)
  await due.close()
  const freshRef = await readTemp(fresh)
  assert.equal(freshRef.text,undefined)
  const originalMessage = third.messages.find(m=>m.id===message.id)
  assert.equal(originalMessage.text,ask)
  assert.equal(originalMessage.attachment.id,message.attachment.id)
  const freshInventory = await inventory(fresh)
  assert.deepEqual(freshInventory.items.map(i=>i.kind).sort(),['attachment','backup','delivery'])
  assert.deepEqual(readdirSync(workspace),[])
  const recovered = await ui('fresh',fresh)
  const [downloaded] = await Promise.all([recovered.waitForEvent('download'),
    recovered.locator('button.file').filter({hasText:attachment.name}).click()])
  assert.equal(downloaded.suggestedFilename(),attachment.name)
  assert.equal(readFileSync(await downloaded.path(),'utf8'),attachmentText)
  await backupsUI(recovered)
  await button(recovered,'换机清单').click()
  const finalSheet = recovered.getByRole('dialog',{name:'换机文件清单'})
  await finalSheet.getByText('仅有交付记录').waitFor()
  await finalSheet.getByText('本机缓存已核验').waitFor()
  await photo(recovered,'04-七天后聊天附件仍可下载')
  await button(finalSheet,'关闭').click()
  await button(recovered,'批量恢复').click()
  const recoverSheet = recovered.getByRole('dialog',{name:'批量恢复成果备份'})
  await button(recoverSheet,'确认恢复 1 项').waitFor()
  assert.deepEqual(readdirSync(workspace),[])
  await button(recoverSheet,'确认恢复 1 项').click()
  await recoverSheet.getByRole('region',{name:'已恢复到本机'}).waitFor()
  const restoredRoot = join(workspace,'换机恢复')
  assert.deepEqual(readdirSync(restoredRoot),[filename])
  assert.equal(readFileSync(join(restoredRoot,filename),'utf8'),task.text)
  await photo(recovered,'05-确认后只补已备份成果')
  await button(recoverSheet,'重新预览').click()
  await recoverSheet.getByRole('region',{name:'本机已有同版'}).waitFor()
  await recovered.close()
  assert.deepEqual(await privateBackup(fresh),{name:filename,base64:Buffer.from(task.text).toString('base64')})
  mark('第三台新机在到期后接管，任务摘录无法恢复，原消息、附件与独立备份仍可取',
    {expiredStatus:freshRef.status,workspace:readdirSync(restoredRoot),backup:fingerprint(task.text),
      unbackedTaskTextStillVisible:project(third).tasks.some(row=>row.text===localTask.text)})
  await call(back,'device.revoke',{deviceId:unlockedFresh.session.deviceId})
  await rejected(download(fresh),'撤销设备后原消息附件缓存不能再经软件下载',/登录|设备|解锁/)
  await rejected(privateBackup(fresh),'撤销设备后不能再经软件下载成果备份',/登录|设备|解锁/)
  assert.equal(readFileSync(join(restoredRoot,filename),'utf8'),task.text)
  const serverInputs = JSON.stringify(wire)
  const projectBodies = snapshots.map(row=>row.body).join('\n')
  for (const marker of [sourceName,lines[0],lines[3],Buffer.from(sourceText).toString('base64'),sharedName]) {
    assert.ok(!serverInputs.includes(marker) && !projectBodies.includes(marker))
  }
  for (const marker of [lines[1],lines[2],sharedText,attachmentText,attachment.base64,task.text,filename]) {
    assert.ok(!serverInputs.includes(marker))
  }
  assert.ok(snapshots.some(row=>row.temporary.includes(lines[1]) && row.temporary.includes(lines[2])))
  assert.deepEqual(filesBegun(),[message.attachment.id,backup.id])
  const cloudParts = db.list(bucket({key:key('project',conversationId)},'parts'))
  const historic = snapshots.filter(row=>row.temporary.includes(lines[1])).map(row=>serverRows.find(r=>r.batchId===row.batchId))
    .filter(row=>row && cloudParts.some(part=>part.hash===row.part && fingerprint(Buffer.from(part.chunk,'base64'))===row.part))
  mark('云端请求与加密前快照对照',{cloudCalls:wire.length,snapshots:snapshots.length,
    fileObjects:filesBegun().length,unselectedMarkers:0,matchedPriorEncryptedChunks:historic.length,
    originalPositions:historic.map(row=>row.position),latestTemporaryHasExcerpt:snapshots.at(-1).temporary.includes(lines[1]),
    firstRetainedChunkDigest:historic[0]?.part,latestPosition:serverRows.at(-1)?.position})
  trace.cloudStats = cloud.stats()
  trace.receipts = model.receipts
  assert.deepEqual(trace.uiErrors,[])
  trace.complete = true
} catch(error) {
  trace.complete = false
  trace.error = error.message
  console.error(error)
  process.exitCode = 1
} finally {
  model.close()
  try { await finish.disposeAsync() } finally {
    SyncClient.prototype.sealShared = originalSeal
    Date.now = actualNow
    globalThis.fetch = rawFetch
    trace.finished = realTime()
    writeNew(join(out,'evidence.json'),trace)
    for (let attempt=0; ; attempt++) {
      try { privateDir.remove(); break } catch(e) {
        if (attempt>7 || !['EBUSY','EPERM','ENOTEMPTY'].includes(e.code)) throw e
        await wait(400)
      }
    }
    console.log('DONE',out,trace.complete)
  }
}
