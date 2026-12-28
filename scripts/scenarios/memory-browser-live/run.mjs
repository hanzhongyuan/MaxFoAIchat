import assert from 'node:assert/strict'
import { run } from './harness.mjs'

const plan = {
  people:{owner:'展务统筹',member:'展务印务'}, title:'白鹭展台样册', agent:'云杉',
  mixed:'装箱定额不再采用24册。装箱定额为36册',
  initial:'装箱定额为36册', change:'装箱定额为48册', punctuation:'。',
  memberProposal:'每个外箱贴一张白鹭展台标签',
  question:'仅依据当前已确认的项目记忆，装箱定额是多少册？仅输出数字和单位，缺少依据答未知，依据矛盾答冲突。',
  expected:['36册','48册'], smoke:process.argv.includes('--smoke'),
  checks:[
    '成员发送否定和肯定混写的消息。记录两端可见入口。由群主提炼，核对零候选、零请求及另发有效句的提示。',
    '另发有效句，检查待确认、成员权限、群主确认和同步。提炼失败时以明确标记的成员手工提议继续。',
    '群主首次派工并验收。新旧定额比对得到冲突后，群主尝试仅补句号保存。两端均需只生效原记忆，群主保留冲突候选。',
    '拒绝新候选后修订原条目。两端检查第 1 和第 2 版。核对已验收的原任务能否直接交付及重验说明。',
    '以相同问题再派工，模型请求中只应有最新定额，候选正文需与宿主一致。旧任务如可修订，再按新版手工修订并重验。',
    '另测成员从设置手工提议新条目，由群主确认。'
  ],
}
const button = (where,name) => where.getByRole('button',{name,exact:true})
const click = (where,name) => button(where,name).click()
const dialog = p => p.locator('dialog[open]').last()
const block = (p,text) => p.locator('.mf-box .mf-block').filter({has:p.getByText(text,{exact:true})})
const visible = element => element.waitFor({state:'visible'})
const hidden = element => element.waitFor({state:'hidden'})
const close = async page => {
  await button(dialog(page),'关闭').last().click()
  await hidden(dialog(page))
}
async function action(page,name,fn) {
  const [res]=await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action===name,{timeout:185000}), fn()
  ])
  let data=await res.json()
  if(name==='memory.extract' && data.result?.requestId) {
    const {requestId}=data.result
    const receipt=body=>body.data?.extractions?.find(row=>row.requestId===requestId)
    if(!receipt(data) || receipt(data).status==='running') {
      const completed=await page.waitForResponse(async r=>{
        if(!r.url().endsWith('/api') || r.request().postDataJSON().action!=='state' || !r.ok()) return false
        const row=receipt(await r.json())
        return !!row && row.status!=='running'
      },{timeout:600000})
      data=await completed.json()
    }
    const row=receipt(data)
    assert.notEqual(row.status,'unknown','提交回执待核，不能转为手工提议')
    if(row.status==='failed') return {status:res.status(),error:row.error,requestId}
    assert.equal(row.status,'done')
    const result=row.candidates.map(id=>data.data.memories.find(memory=>memory.id===id))
    assert.ok(result.every(memory=>memory && !memory.confirmed && memory.scopeId===row.scopeId))
    return {status:res.status(),result,requestId}
  }
  return {status:res.status(),error:data.error,result:data.result}
}
async function enter(page,scopeId) {
  if(!await page.locator('.mf-settings').count()) await click(page,'设置')
  await click(page,'长期记忆')
  await page.getByLabel('记忆作用范围').selectOption(scopeId)
}
async function chat(page) {
  if(await page.locator('.mf-settings').count()) await click(page,'返回聊天')
  await visible(page.getByLabel('输入消息',{exact:true}))
}
async function respond(page,name,label) {
  const res=await action(page,name,()=>click(dialog(page),label))
  assert.equal(res.status,200,res.error)
  await hidden(dialog(page))
  return res.result
}
async function post(page,text) {
  await chat(page)
  await page.getByLabel('输入消息',{exact:true}).fill(text)
  const r=await action(page,'send',()=>click(page,'发送'))
  assert.equal(r.status,200,r.error)
  const article=page.locator('article.mine').filter({has:page.getByText(text,{exact:true})}).last()
  await visible(article)
  await article.hover()
  return article
}

await run(plan,async ({owner,member,trace,state,scopeId,capture,step})=>{
  async function extract(name,text) {
    step(name)
    const mine=await post(member,text)
    const memberTools=await mine.locator('.tools button').evaluateAll(items=>items.map(e=>e.getAttribute('aria-label')))
    if(name==='01-mixed') await capture('member','00-member-message',{memberTools})
    const source=owner.locator('article.post').filter({has:owner.getByText(text,{exact:true})}).last()
    await visible(source)
    await source.hover()
    await click(source,'提炼候选记忆')
    await visible(button(dialog(owner),'确认提炼'))
    assert.ok((await dialog(owner).innerText()).includes(text))
    const before=trace.requests.length
    const res=await action(owner,'memory.extract',()=>click(dialog(owner),'确认提炼'))
    if(res.status===200 && !res.error) {
      await hidden(dialog(owner))
      await visible(owner.locator('.toast'))
    }
    await capture('owner',name,{...res,memberTools,phases:trace.requests.slice(before).map(r=>r.phase)})
    if(res.status!==200 || res.error) await click(dialog(owner),'取消')
    return res
  }
  const mixed=await extract('01-mixed',plan.mixed)
  assert.deepEqual(mixed.result,[])
  await capture('owner','02-owner-chat')
  if(plan.smoke) return

  const initial=await extract('03-standalone',plan.initial)
  step('04-member-pending')
  await enter(member,scopeId)
  if(!initial.result?.length) {
    await click(member,'提议群记忆')
    await dialog(member).getByLabel('记忆内容').fill(plan.initial)
    await respond(member,'memory.propose','提交提议')
  }
  if(initial.result?.length) await visible(member.getByText('这里还没有记忆',{exact:true}))
  else await visible(block(member,plan.initial))
  await capture('member','04-member-pending',{manual:!initial.result?.length})
  await enter(owner,scopeId)
  await visible(button(block(owner,plan.initial),'确认'))
  await capture('owner','05-owner-pending')
  await click(block(owner,plan.initial),'确认')
  const original=await respond(owner,'memory.confirm','确认生效')
  await visible(button(block(member,plan.initial),'修订记录'))
  await capture('member','06-member-confirmed')
  await capture('owner','07-owner-confirmed')
  await chat(owner)
  await chat(member)
  const cards=owner.locator('button.task').filter({hasText:plan.question.slice(0,12)})
  async function tasks(page) {
    if(!await page.locator('aside.right.wide').count()) await click(page,'任务')
    await visible(page.locator('aside.right.wide'))
  }
  async function accept(name) {
    const r=await action(owner,'project.accept',()=>click(dialog(owner),'验收通过'))
    assert.equal(r.status,200,r.error)
    await visible(button(dialog(owner),'正式交付'))
    await capture('owner',name)
    await close(owner)
  }
  async function assign(name) {
    step(name)
    await chat(owner)
    await click(owner,'指派')
    await owner.locator('.people button').filter({hasText:plan.agent}).click()
    await owner.getByLabel('输入消息').fill(plan.question)
    const r=await action(owner,'send',()=>click(owner,'发送并派工'))
    assert.equal(r.status,200,r.error)
    await tasks(owner)
    await cards.filter({hasText:'待验收'}).last().waitFor({timeout:210000})
    const current=state.owner.tasks.findLast(t=>t.status==='submitted' && !t.impact?.reaccept)
    assert.ok(current,'没有新提交的任务')
    const card=cards.filter({hasText:'待验收'}).last()
    await card.click()
    const content=await dialog(owner).getByLabel('候选稿正文').innerText()
    await capture('owner',name,{taskId:current.id,content})
    return current
  }
  const first=await assign('08-first-task')
  await accept('09-first-accepted')
  await tasks(member)
  await capture('member','10-member-tasks')
  const change=await extract('11-changed',plan.change)
  const candidate=change.result?.find(m=>m.text===plan.change && !m.confirmed)
  await enter(owner,scopeId)
  await enter(member,scopeId)
  if(candidate) {
    await visible(block(owner,plan.change))
    await visible(block(member,plan.initial))
    await capture('member','12-member-change')
    await capture('owner','13-owner-change')
    if(candidate.warning?.includes('冲突')) {
      step('14-punctuation')
      await click(block(owner,plan.change),'编辑')
      const confirm=button(dialog(owner),'确认生效')
      const disabledBefore=await confirm.isDisabled()
      await dialog(owner).getByLabel('记忆内容').fill(plan.change+plan.punctuation)
      const disabledAfter=await confirm.isDisabled()
      let edit
      if (!disabledAfter) {
        edit=await action(owner,'memory.save',()=>confirm.click())
        if(edit.status!==200) await visible(dialog(owner).getByRole('alert'))
      }
      await capture('owner','14-punctuation',{disabledBefore,disabledAfter,edit})
      if(await dialog(owner).count()) await click(dialog(owner),'取消')
      await capture('member','15-member-after-edit')
      await capture('owner','16-owner-after-edit')
    }
    step('17-reject')
    const pending=block(owner,plan.change)
    if(await button(pending,'拒绝').count()) {
      await click(pending,'拒绝')
      await respond(owner,'memory.delete','确认拒绝')
      await hidden(block(member,plan.change))
    } else {
      await click(block(owner,plan.change+plan.punctuation),'删除')
      await respond(owner,'memory.delete','确认删除')
      await hidden(block(member,plan.change+plan.punctuation))
    }
  }
  await capture('member','17-member-original')
  step('18-revise-original')
  await click(block(owner,plan.initial),'编辑')
  await dialog(owner).getByLabel('记忆内容').fill(plan.change)
  const latest=await respond(owner,'memory.save','确认生效')
  assert.equal(latest.id,original.id)
  for(const [who,page,n] of [['owner',owner,18],['member',member,19]]) {
    const row=block(page,plan.change)
    await visible(button(row,'修订记录'))
    const result=await action(page,'memory.history',()=>click(row,'修订记录'))
    await visible(dialog(page).getByText(plan.initial,{exact:true}))
    await capture(who,n+'-'+who+'-history',{history:result.result})
    await click(dialog(page),'完成')
    await chat(page)
  }
  step('20-old-task')
  await tasks(owner)
  await cards.first().click()
  await visible(dialog(owner).getByLabel('候选稿正文'))
  const summary=dialog(owner).locator('summary').filter({hasText:'记忆变更与重验'})
  if(await summary.count()) await summary.click()
  await capture('owner','20-old-task',{taskId:first.id})
  const canRevise=await button(dialog(owner),'修订').isEnabled().catch(()=>false)
  await close(owner)
  const second=await assign('21-next-task')
  await close(owner)
  if(canRevise && second.text===plan.expected[1]) {
    step('22-revise-task')
    const index=state.owner.tasks.findIndex(t=>t.id===first.id)
    await cards.nth(index).click()
    assert.equal(await dialog(owner).getByLabel('候选稿正文').innerText(),first.text)
    await click(dialog(owner),'修订')
    await dialog(owner).getByLabel('新版本正文').fill(second.text)
    const r=await action(owner,'project.revise',()=>click(dialog(owner),'保存修订稿'))
    assert.equal(r.status,200,r.error)
    await visible(button(dialog(owner),'验收通过'))
    const diff=dialog(owner).locator('summary').filter({hasText:'修订前后对照'})
    if(await diff.count()) await diff.click()
    await capture('owner','22-revised-task',{manual:true,copiedFrom:second.id})
    await accept('23-reaccepted')
  }
  await capture('member','24-member-final')
  if(state.owner.memories.length===1) {
    step('25-manual-proposal')
    await enter(member,scopeId)
    await click(member,'提议群记忆')
    await dialog(member).getByLabel('记忆内容').fill(plan.memberProposal)
    await respond(member,'memory.propose','提交提议')
    await visible(block(member,plan.memberProposal))
    await capture('member','25-manual-proposal')
    await enter(owner,scopeId)
    await click(block(owner,plan.memberProposal),'确认')
    await respond(owner,'memory.confirm','确认生效')
    await visible(button(block(member,plan.memberProposal),'修订记录'))
    await capture('member','26-member-manual-approved')
  }
})
