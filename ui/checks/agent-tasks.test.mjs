/** Both settings entry points use the production task flow and a local, offline host. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

let browser, script, style
before(async () => {
  const root = resolve(import.meta.dirname, '..')
  const { output } = await build({ root, configFile:false, logLevel:'error', plugins:[vue()],
    build:{ write:false, cssCodeSplit:false, rollupOptions:{ input:resolve(root, 'main.ts'),
      output:{ inlineDynamicImports:true } } } })
  script = output.find(item => item.type === 'chunk').code
  style = output.find(item => item.fileName.endsWith('.css')).source
  const errors = [], executablePath = process.env.MAXFO_TEST_BROWSER
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({ executablePath, channel, headless:true }); return }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(() => browser?.close())

function installHost() {
  const base = Date.now() - 30_000
  const room = (id, title) => ({ id, title, kind:'project', ownerId:'me', memberIds:['me'],
    agentIds:['writer',id+'-manager'], managerId:id+'-manager', revision:1, viewKey:'seat-'+id,
    unread:0, draft:'', lastText:'', lastAt:base })
  const conversations = [room('north','北区报告'), room('south','南区报告')]
  const data = { activeId:'north', session:{ accountId:'me', username:'主编', deviceId:'dev', locked:false },
    online:true, standalone:true, settings:{ workspace:'', model:{ provider:'demo', model:'local', roles:['chat'] } },
    conversations, messages:[], requests:[], outbox:[], todos:[], collaborations:[], friends:[], links:[], memories:[],
    devices:[{ id:'dev', current:true, trusted:true, revoked:false }],
    agents:[{ id:'writer', name:'小满', role:'会计', ownerId:'me' }, ...conversations.map(chat =>
      ({ id:chat.managerId, name:chat.title+'管理员', role:'管理员', manager:true, ownerId:'me' }))],
    projects:conversations.map(chat => ({ conversationId:chat.id, status:'active', managerReview:true,
      tasks:[{ id:'income', title:'核对收入', assigneeId:'writer', dependsOn:[], status:'delivered', version:'v2' }],
      events:[], control:{ canRun:true, holderId:'dev', paused:false, canCaptureWorkspace:true } })) }
  const row = (conversationId, actorId, at) => ({ conversationId, actorId, taskId:'income', lastAt:base+at, count:1 })
  const index = [row('north','writer',100), row('south','writer',200), row('south','south-manager',300)]
  window.host = { data, index, calls:[] }
  window.fetch = async (_, { body }) => {
    const { action, input } = JSON.parse(body)
    if (['state','read','draft'].includes(action)) return Response.json({ data })
    if (action === 'records.list') return Response.json({ data, result:{ rows:[], total:0 } })
    host.calls.push({ action, input })
    if (action === 'open') {
      data.activeId = input.conversationId
      return Response.json({ data })
    }
    // Returning no state snapshot for local reads catches accidental replacement of the active workspace.
    const local = result => Response.json({ data:{}, result })
    if (action === 'task.flow.index') return local(index)
    const { conversationId, taskId } = input
    if (conversationId === data.activeId && taskId === 'income') {
      const actors = index.filter(row => row.conversationId === conversationId)
      const calls = actors.filter(row => row.count).map(({ actorId, lastAt }) => ({
        id:'call-'+actorId, parentId:'step-'+actorId, actorId, role:'chat', model:'本地模型',
        startedAt:lastAt-50, endedAt:lastAt, attempt:'initial', status:'ok' }))
      const nodes = calls.map(({ parentId, actorId, model, role, startedAt, endedAt }) => ({
        id:parentId, actorId, kind:'model', title:actorId+' 执行', actor:data.agents.find(a => a.id === actorId).name,
        model, role, startedAt, endedAt, status:'succeeded' }))
      for (const { actorId, lastAt } of actors.filter(row => !row.count)) nodes.push({
        id:'local-'+actorId, actorId, title:'本地处理', kind:'local', startedAt:lastAt-100, endedAt:lastAt, status:'succeeded',
      })
      if (action === 'task.flow') return local({ conversationId, taskId, nodes, calls, revision:'v1', now:base+500 })
      const call = calls.find(c => c.id === input.id)
      if (action === 'task.flow.context' && call) {
        const who = data.agents.find(a => a.id === call.actorId).name
        const area = conversations.find(c => c.id === conversationId).title
        const messages = [{ role:'system', content:who+'专用指令' }, { role:'user', content:area+'收入明细' }]
        const submitted = call.actorId === 'writer'
          ? { kind:'codex', text:messages.map(m => m.role+'\n'+m.content).join('\n\n') }
          : { kind:'chat', text:JSON.stringify({ model:call.model, messages }) }
        return local({ ...call, requestId:'req-'+input.id, workId:'work-'+conversationId, messages, submitted, reply:who+'已核对'+area })
      }
    }
    return Response.json({ error:'意外操作 '+action }, { status:400 })
  }
}

const button = (scope, name) => scope.getByRole('button', { name, exact:true })
async function settings(t, section) {
  const page = await browser.newPage({ offline:true, locale:'zh-CN', viewport:{ width:1240, height:800 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(async () => { await page.close(); assert.deepEqual(errors, []) })
  page.setDefaultTimeout(8000)
  await page.route('**/*', route => route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType:'text/html', body:'<!doctype html><meta charset="utf-8"><div id="app"></div>' })
    : route.abort())
  await page.goto('http://localhost/')
  await page.evaluate(installHost)
  await page.addStyleTag({ content:style })
  await page.addScriptTag({ type:'module', content:script })
  await button(page.getByRole('navigation', { name:'主要功能' }), '设置').click()
  await button(page.getByRole('navigation', { name:'设置分类' }), section).click()
  const list = page.getByRole('region', { name:'按智能体查看任务' })
  const rows = list.getByRole('button', { name:/核对收入/ })
  const reads = () => page.evaluate(() => host.calls)
  return { page, list, rows, reads }
}

test('工作记录 · 按智能体筛选不同项目的同名任务，刷新索引不预取上下文', async t => {
  const { page, list, rows, reads } = await settings(t, '工作记录')
  await button(page, '按智能体查看任务与上下文').click()
  await rows.nth(2).waitFor()
  assert.match(await rows.first().innerText(), /南区报告管理员/)
  await list.getByLabel('筛选执行智能体').selectOption('writer')
  assert.equal(await rows.count(), 2)
  assert.match(await rows.first().innerText(), /南区报告.*小满/)
  await list.getByLabel('搜索执行任务').fill('北区')
  assert.equal(await rows.count(), 1)
  assert.match(await rows.first().innerText(), /北区报告.*小满/)
  await page.setViewportSize({ width:360, height:760 })
  assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1))
  await page.evaluate(() => host.index.shift())
  await button(list, '刷新智能体任务').click()
  await list.getByText(/没有匹配/).waitFor()
  assert.deepEqual((await reads()).map(read => read.action), ['task.flow.index','task.flow.index'])
})

test('智能体 · 从本机任务记录切换会话，定位该执行者的调用和完整上下文', async t => {
  const { page, list, rows, reads } = await settings(t, '智能体')
  await button(page, '小满的任务记录').click()
  await rows.nth(1).waitFor()
  assert.equal(await rows.count(), 2)
  assert.equal(await list.getByLabel('筛选执行智能体').count(), 0)
  await rows.filter({ hasText:'南区报告' }).click()
  const flow = page.getByRole('dialog', { name:'执行流程', exact:true })
  const actor = flow.getByLabel('执行智能体', { exact:true })
  const context = flow.getByLabel('完整上下文', { exact:true })
  await context.filter({ hasText:'小满专用指令' }).waitFor()
  assert.equal(await actor.inputValue(), 'writer')
  assert.deepEqual(await flow.locator('button[data-call-id]').evaluateAll(items => items.map(item => item.dataset.callId)),
    ['call-writer'])
  assert.match(await context.innerText(), /小满专用指令.*南区报告收入明细.*小满已核对南区报告/s)
  assert.doesNotMatch(await context.innerText(), /北区报告|管理员专用指令/)
  await context.getByText('最终提交的 Codex 提示词', { exact:true }).click()
  await context.getByText('system\n小满专用指令\n\nuser\n南区报告收入明细', { exact:true }).waitFor()
  const calls = await reads()
  assert.deepEqual(calls.map(call => call.action), ['task.flow.index','open','task.flow','task.flow.context'])
  assert.deepEqual(calls[1].input, { conversationId:'south', localOnly:true, viewKey:'seat-south' })
  assert.deepEqual(calls[2].input, { conversationId:'south', taskId:'income' })
  assert.deepEqual(calls[3].input, { ...calls[2].input, id:'call-writer' })
  await actor.selectOption('south-manager')
  await context.filter({ hasText:'南区报告管理员专用指令' }).waitFor()
  await context.getByText('实际提交的请求正文', { exact:true }).click()
  await context.getByText(/"role":"system","content":"南区报告管理员专用指令"/).waitFor()
  assert.doesNotMatch(await context.innerText(), /小满专用指令/)
  assert.deepEqual((await reads()).at(-1).input, { ...calls[2].input, id:'call-south-manager' })
  const membership = stale => page.evaluate(value => {
    host.data.conversations.find(chat => chat.id === 'south').viewerMembershipStale = value
    window.dispatchEvent(new Event('online'))
  }, stale)
  await membership(true)
  await flow.waitFor({ state:'detached' })
  assert.equal(await rows.count(), 1)
  await membership(false)
  await rows.nth(1).waitFor()
  assert.equal(await flow.count(), 0)
  assert.equal((await reads()).filter(call => call.action === 'task.flow').length, 1)
})

test('群管理员 · 只列出本人参与的任务，空列表不会读取调用详情', async t => {
  const { page, list, rows, reads } = await settings(t, '智能体')
  await button(page, '北区报告的管理员任务记录').click()
  await list.getByText(/没有匹配/).waitFor()
  assert.equal(await rows.count(), 0)
  await button(page.getByRole('dialog', { name:'北区报告管理员 · 任务记录' }), '关闭').click()
  await button(page, '南区报告的管理员任务记录').click()
  await rows.first().waitFor()
  assert.equal(await rows.count(), 1)
  assert.match(await rows.first().innerText(), /南区报告管理员/)
  assert.deepEqual((await reads()).map(read => read.action), ['task.flow.index','task.flow.index'])
})

test('只做本地处理时按智能体展示步骤，切换到其他智能体不混用耗时和上下文', async t => {
  const { page, rows, reads } = await settings(t, '智能体')
  await page.evaluate(() => { host.index.find(row => row.actorId === 'south-manager').count = 0 })
  await button(page, '南区报告的管理员任务记录').click()
  await rows.filter({ hasText:'仅执行步骤' }).click()
  const flow = page.getByRole('dialog', { name:'执行流程', exact:true })
  const filter = flow.getByLabel('筛选执行步骤的智能体')
  await flow.locator('[data-flow-id=local-south-manager]').waitFor()
  assert.equal(await filter.inputValue(), 'south-manager')
  assert.equal(await flow.locator('[data-flow-id]').count(), 1)
  await filter.selectOption('writer')
  await flow.locator('[data-flow-id=step-writer]').waitFor()
  assert.equal(await flow.locator('[data-flow-id]').count(), 1)
  await filter.selectOption('')
  assert.equal(await flow.locator('[data-flow-id]').count(), 2)
  assert.equal((await reads()).some(row => row.action === 'task.flow.context'), false)
})
