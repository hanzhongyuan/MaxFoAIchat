import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { model, run } from './harness.mjs'

const repo = resolve(import.meta.dirname,'../../..')
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const sources = ['ui/components/Collaborations.vue','ui/invitations/Invitation.vue',
  'ui/components/InboxSheet.vue','src/host/rooms.ts','src/host/desk.ts','src/cloud/chat/collaboration.ts']
const audit = paths => Object.fromEntries(paths.map(path=>[path,digest(join(repo,path))]))
const dist = () => audit(readdirSync(join(repo,'dist'),{recursive:true,withFileTypes:true})
  .filter(entry=>entry.isFile()).map(entry=>join(entry.parentPath,entry.name).slice(repo.length+1)).sort())
const before = { sources:audit(sources),dist:dist() }
const button = (p,name) => p.getByRole('button',{name,exact:true})
const hit = (p,name) => button(p,name).click()
const dialog = p => p.locator('dialog[open]').last()
const closed = p => dialog(p).waitFor({state:'hidden'})
const boxes = scope => scope.locator('.checks input')
const grants = p => dialog(p).locator('article.grant')
const grantById = (p,id) => grants(p).filter({hasText:id})
const local = '小雨', partner = '小雨@夏和'
const east = '东馆小组', north = '北馆小组', main = '馆藏清点'
const code = '复核-01', material = '清点表-v1'
const question = '清点表 v1。上架 128 册，移出 16 册，归还 5 册。按这三项数据计算剩余册数，答一行算式并写出单位。'
const internal = '旧存根仅限原成员查看，代号纸鸢五号。'
async function setup(p,name,role,endpoint) {
  await hit(p,'注册账号')
  await p.getByRole('textbox',{ name:'用户名' }).fill(name)
  await p.locator('[name=password]').fill(randomUUID())
  await hit(p,'注册并登录')
  await hit(p,'进入协作台')
  await hit(p,'设置')
  await hit(p,'模型与岗位')
  await p.locator('.mf-choice').filter({hasText:'本机模型'}).click()
  await p.getByLabel('本机服务地址').fill(endpoint)
  await p.getByLabel('默认模型',{exact:true}).fill(model)
  await hit(p,'保存模型设置')
  await hit(dialog(p),'确认保存')
  await closed(p)
  await hit(p,'返回聊天')
  await hit(p,'新建')
  await hit(p.locator('.menu'),'创建智能体')
  await dialog(p).getByPlaceholder('为智能体取个名字').fill(local)
  await dialog(p).getByPlaceholder('例如，产品分析师').fill(role)
  await dialog(p).getByRole('checkbox',{name:'允许真人好友查看名片'}).check()
  await hit(dialog(p),'创建')
  await closed(p)
  await hit(p,'通讯录')
}
async function create(p,title) {
  if(title===main) {
    await hit(p,'新建')
    await hit(p.locator('.menu'),'新建项目群')
  } else await hit(p,'新建任务小群')
  await dialog(p).getByPlaceholder('输入群名称').fill(title)
  await dialog(p).locator('label').filter({hasText:local}).locator('input').check()
  await dialog(p).getByRole('checkbox',{name:/允许加入者/}).check()
  await hit(dialog(p),'创建')
  await closed(p)
  await p.locator('.heading h2').filter({hasText:title}).waitFor()
}
async function tasks(p) {
  if (!await button(p,'发布计划').isVisible()) await hit(p,'任务')
  await button(p,'发布计划').waitFor()
}
async function switchRoom(p,title) {
  if(!await p.locator('.info .entry').first().isVisible()) await hit(p,'小群')
  await p.locator('.info .entry').filter({hasText:title}).click()
  await p.locator('.heading h2').filter({hasText:title}).waitFor()
  await tasks(p)
}
async function details(p) {
  const rows = grants(p)
  const text = await rows.allInnerTexts()
  const accessibility = await Promise.all(text.map((_,i)=>rows.nth(i).ariaSnapshot()))
  const ids = await rows.locator('.request-id').allTextContents()
  const layout = await dialog(p).locator('.sheet-body').evaluate(box=>({
    width:box.clientWidth,contentWidth:box.scrollWidth,screenWidth:innerWidth,
    selectable:[...box.querySelectorAll('.request-id')].map(e=>getComputedStyle(e).userSelect)
  }))
  return { text,accessibility,ids,layout }
}

await run(async ({ A,B,trace,capture,step,dir,endpoints }) => {
  trace.drivers = { 'harness.mjs':trace.drivers['harness.mjs'],'paired-approval.mjs':digest(import.meta.filename) }
  trace.before=before
  step('隔离宿主、同名智能体、仅真人好友，两个账号均选择本机代答')
  await Promise.all([setup(A,'柳心','登记',endpoints.A),setup(B,'夏和','复核',endpoints.B)])
  await hit(A.locator('.contacts aside'),'添加好友')
  await dialog(A).getByPlaceholder('输入完整账号').fill('夏和')
  await hit(dialog(A),'搜索')
  await hit(dialog(A),'发送申请')
  await closed(A)
  await hit(B,'接受')
  await A.locator('.directory .line').filter({hasText:partner}).click()
  await capture('A','01-human-only')
  await hit(A,'群聊')
  await create(A,main)
  const deadline = new Date(Date.now()+2*86400000)
  const cutoff = new Date(+deadline-deadline.getTimezoneOffset()*60000).toISOString().slice(0,16)
  const displayed = {}
  for (const [i,title] of [east,north].entries()) {
    step(title+'签发同号同条件申请')
    if(i) await hit(A,'大群')
    await create(A,title)
    if(!i) {
      await A.getByLabel('输入消息',{exact:true}).fill(internal)
      await hit(A,'发送')
      await A.locator('.feed .bubble p').filter({hasText:internal}).waitFor()
    }
    await tasks(A)
    await hit(A,'共享协作')
    await hit(dialog(A),'发起申请')
    await dialog(A).locator('.application select').first().selectOption({index:1})
    await dialog(A).getByLabel('协作任务编号').fill(code)
    await dialog(A).getByLabel('资料及版本').fill(material)
    assert.equal(await dialog(A).getByLabel('协作模型').inputValue(),model)
    await dialog(A).getByLabel('付款方').selectOption({label:'夏和'})
    await dialog(A).getByLabel('截止时间').fill(cutoff)
    await hit(dialog(A),'提交申请')
    await boxes(dialog(A)).first().waitFor()
    assert.equal(await boxes(dialog(A)).count(),3)
    for(const box of await boxes(dialog(A)).all()) await box.check()
    await hit(dialog(A),'确认所选授权')
    await boxes(dialog(A)).first().waitFor({state:'hidden'})
    const info = await details(A)
    assert.equal(info.ids.length,1)
    assert.ok(info.text[0].includes(title))
    displayed[title] = info.ids[0]
    await capture('A',i===0?'02-east':'03-north',info)
    await hit(dialog(A),'关闭')
  }
  // Pair only by the visible number read from the requester's card. Never use
  // room indices, creation order, host state, or session data to choose a row.
  const eastId = displayed[east], northId = displayed[north]
  assert.notEqual(eastId,northId)
  step('主人逐项核对待办，未入群前检查群名不可见')
  await hit(B,'AI')
  await hit(B,'待我处理')
  await dialog(B).getByRole('button',{name:/共享协作\s*2/}).click()
  const pick = grantById(B,eastId), untouched = grantById(B,northId)
  await pick.waitFor()
  await untouched.waitFor()
  // A room proposal may arrive in a poll just before its first three approvals.
  // Compare the two cards only when they show the same consent state.
  for (const row of [pick,untouched]) {
    for (const label of ['邀请进入此小群','披露该群全部群记忆和保留的历次修订','提供指定版本的任务资料']) {
      await row.getByText(label,{exact:true}).waitFor()
    }
  }
  await capture('B','04-pending-pair',await details(B))
  await B.setViewportSize({width:390,height:780})
  await pick.locator('.request-id').scrollIntoViewIfNeeded()
  await capture('B','05-mobile-identity',await details(B))
  await B.setViewportSize(trace.viewport)
  step('仅批准东馆协作，暂不确认费用')
  assert.equal(await boxes(pick).count(),2)
  await pick.getByRole('checkbox',{name:'允许智能体处理本次工作'}).check()
  await hit(pick,'确认所选授权')
  await pick.getByRole('checkbox',{name:'允许智能体处理本次工作'}).waitFor({state:'hidden'})
  await capture('B','06-cooperate-only',await details(B))
  await switchRoom(A,east)
  await hit(A,'共享协作')
  await grantById(A,eastId).waitFor()
  // Wait for the owner approval to arrive through normal UI polling.
  await grantById(A,eastId).getByText('允许智能体处理本次工作',{exact:true}).waitFor()
  await capture('A','07-payment-needed',{...await details(A),canInvite:await button(dialog(A),'邀请加入小群').count()>0})
  step('仅确认同一编号的模拟费用，另一份不勾选')
  await pick.getByRole('checkbox',{name:'按指定模型承担调用费用'}).check()
  await hit(pick,'确认所选授权')
  await boxes(pick).first().waitFor({state:'hidden'})
  await capture('B','08-await-invite',await details(B))
  await button(grantById(A,eastId),'邀请加入小群').waitFor()
  await capture('A','09-ready',await details(A))
  await hit(grantById(A,eastId),'邀请加入小群')
  await grantById(A,eastId).getByText('协作中',{exact:true}).waitFor()
  await hit(dialog(A),'关闭')
  step('邀请生效，主人仅能看见已入群的来源小群')
  await pick.getByText(east,{exact:true}).waitFor()
  await capture('B','10-active-pair',await details(B))
  await hit(dialog(B),'关闭')
  await hit(B,'群聊')
  await B.locator('.list .item').filter({hasText:east}).click()
  await B.locator('.heading h2').filter({hasText:east}).waitFor()
  await capture('B','11-east-only')
  await hit(A,'指派')
  await A.locator('.people button').filter({hasText:partner}).click()
  await A.getByLabel('输入消息',{exact:true}).fill(question)
  await capture('A','12-assigned')
  step('点名派工，等待乙端真实请求和独立代答')
  await hit(A,'发送并派工')
  const receipt = join(dir,'B','captured','01.json')
  const started = Date.now()
  while (!existsSync(receipt)) {
    if(Date.now()-started>600000) throw Error('未收到本轮模型回执')
    await A.waitForTimeout(300)
  }
  const reply = JSON.parse(readFileSync(receipt,'utf8')).response.choices[0].message.content
  for (const p of [A,B]) await p.locator('.feed .bubble p').filter({hasText:reply}).first().waitFor({timeout:45000})
  await A.locator('button.task').getByText('待验收').waitFor()
  await capture('A','13-delivered')
  await capture('B','14-owner-reply')
  step('验收退出，确认另一份仍未获授权，随后单独撤销')
  await A.locator('button.task').first().click()
  await dialog(A).getByLabel('候选稿正文').waitFor()
  await hit(dialog(A),'验收通过')
  await dialog(A).getByText('已验收',{exact:true}).waitFor()
  await button(dialog(A),'关闭').last().click()
  await B.locator('.list .item').filter({hasText:east}).waitFor({state:'hidden'})
  await capture('B','15-removed')
  await hit(A,'共享协作')
  await grantById(A,eastId).getByText('已结束',{exact:true}).waitFor()
  await capture('A','16-finished',await details(A))
  await hit(dialog(A),'关闭')
  await hit(B,'AI')
  await hit(B,'待我处理')
  await dialog(B).getByRole('button',{name:/共享协作\s*1/}).click()
  await untouched.waitFor()
  await capture('B','17-untouched',await details(B))
  await hit(untouched,'撤销协作')
  await capture('B','18-revoke-confirm',await details(B))
  await hit(untouched,'确认撤销')
  await untouched.waitFor({state:'hidden'})
  await capture('B','19-no-pending',await details(B))
  await switchRoom(A,north)
  await hit(A,'共享协作')
  await grantById(A,northId).getByText('已撤销',{exact:true}).waitFor()
  await capture('A','20-revoked',await details(A))
  trace.after = { sources:audit(sources),dist:dist() }
  assert.equal(trace.pending.length,1)
  console.log('同号授权核对完成，只有一笔模型请求')
})
