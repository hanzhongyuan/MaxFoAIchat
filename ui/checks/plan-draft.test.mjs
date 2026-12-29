/** node --test ui/checks/plan-draft.test.mjs
 * Real Session and PlanSheet. Only the planning model's transport is replaced. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, executablePath, headless: true }) }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome、Edge 或指定 MAXFO_TEST_BROWSER')
}

async function render(page, showTasks = false) {
  const entry = `
    import { createApp, h, shallowRef } from 'vue'
    import Panel from '/ui/components/${showTasks ? 'Tasks' : 'PlanSheet'}.vue'
    import { key } from '/ui/desk.ts'
    import '/ui/style.css'
    const state = shallowRef()
    const hold = shallowRef(false)
    async function command(action, input = {}) {
      const reply = await window.dispatch(action, input)
      state.value = reply.data
      return reply.result
    }
    window.refresh = () => command('state')
    window.hold = value => { hold.value = value }
    window.refresh().then(() => createApp({
      render: () => h(Panel, {
        chat: state.value.conversations.find(c => c.id === state.value.activeId), onHold: hold.value,
        ...(${showTasks} && { project: state.value.projects.find(p => p.conversationId === state.value.activeId) }),
      })
    }).provide(key, { state, command, me: state.value.session.accountId, notify() {} }).mount('#app'))
  `
  const { output } = await build({
    root: resolve(import.meta.dirname, '../..'), configFile: false, logLevel: 'error',
    plugins: [vue(), {
      name: 'plan-draft-test',
      resolveId(id) { if (id === 'plan-draft-spec') return id },
      load(id) { if (id === 'plan-draft-spec') return entry },
    }],
    build: {
      write: false, cssCodeSplit: false, minify: false,
      rollupOptions: { input: 'plan-draft-spec', output: { inlineDynamicImports: true } },
    },
  })
  await page.route('**/*', route => route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div>' })
    : route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({ content: output.find(item => item.fileName.endsWith('.css')).source })
  await page.addScriptTag({ type: 'module', content: output.find(item => item.type === 'chunk').code })
}

test('群主可以启用审批、核对和拒绝计划，关闭审批后既有计划仍待批，新计划直接开工', { timeout: 90000 }, async t => {
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  temp.defer(() => db.close())
  const config = installation(join(temp.path, 'device'), 'embedded')
  config.modelPort = { fetch: async () => { throw new Error('离线测试') } }
  const session = new Session(config, createCloud(db))
  temp.defer(() => session.close())
  const call = (action, input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  await call('register', { username: 'planapproval', password: randomUUID() })
  const { data: { agents: [agent] } } = await call('agent.create', { name: '小满', role: '数据分析' })
  await call('create', { kind: 'project', title: '月度简报', goal: '核对数据', agentIds: [agent.id] })
  const browser = await launch()
  temp.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 350, height: 610 }, serviceWorkers: 'block' })
  const errors = [], actions = []
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => errors.push(e.message))
  await page.exposeFunction('dispatch', async (action, input) => {
    const reply = await session.call(action, input)
    if (action !== 'state') actions.push([action, reply.result?.status])
    return reply
  })
  await render(page, true)
  const dialog = page.getByRole('dialog')
  const button = name => dialog.getByRole('button', { name, exact: true })
  const approvals = page.getByRole('button', { name: /^计划审批/ })
  const publish = async (title, action) => {
    await page.getByRole('button', { name: '发布计划', exact: true }).click()
    await dialog.getByLabel('任务 1 的工作要求').fill(title)
    await button(action).click()
    await dialog.waitFor({ state:'hidden' })
  }
  const project = async () => (await call('state')).data.projects[0]
  await approvals.click()
  await button('开启审批').click()
  await button('关闭审批').waitFor()
  await button('关闭').click()
  await publish('先核实销售来源', '提交审批')
  assert.deepEqual((await project()).tasks[0].blockers, ['计划待审批'])
  await approvals.click()
  assert.match(await dialog.innerText(), /小满[\s\S]*先核实销售来源/)
  assert.ok(await dialog.locator('.sheet-body').evaluate(e => e.scrollWidth <= e.clientWidth + 1))
  await button('任务规划图').click()
  const chart = page.getByRole('dialog', { name:'任务规划图', exact:true })
  await chart.waitFor()
  assert.match(await chart.innerText(), /发布时目标 v1[\s\S]*先核实销售来源[\s\S]*计划待审批/)
  assert.match(await chart.locator('[aria-current="step"]').innerText(), /派工$/)
  await chart.getByRole('button', { name:'关闭', exact:true }).click()
  await chart.waitFor({ state:'hidden' })
  await button('拒绝计划').click()
  await button('取消').click()
  await button('拒绝计划').click()
  await button('确认拒绝并撤销').click()
  await dialog.getByText('暂无需要审批的计划。').waitFor()
  assert.equal((await project()).tasks[0].status, 'cancelled')
  await button('关闭').click()
  await publish('核对上月数据', '提交审批')
  const pending = (await call('state')).data
  assert.ok(pending.todos.some(t => t.taskId === pending.projects[0].tasks[1].id && t.title.includes('待审批计划')))
  await page.getByRole('button', { name:/核对上月数据/ }).click()
  await button('关闭审批').click()
  await button('开启审批').waitFor()
  assert.equal((await project()).pendingPlans.length, 1)
  await button('批准并派发').click()
  await dialog.getByText('暂无需要审批的计划。').waitFor()
  await button('关闭').click()
  await publish('直接核对本月数据', '发布计划')
  const result = await project()
  assert.equal(result.pendingPlans.length, 0)
  assert.equal(result.tasks.length, 3)
  assert.ok(result.tasks.every(t => !t.blockers.includes('计划待审批')))
  assert.deepEqual(actions, [['project.setPlanReview','enabled'], ['project.plan','review'],
    ['project.rejectPlan','rejected'], ['project.plan','review'], ['project.setPlanReview','disabled'],
    ['project.approvePlan','approved'], ['project.plan',undefined]])
  assert.deepEqual(errors, [])
})

test('AI 管理员仅按确认起草分工，保留手填内容，缺人待选，失效建议不能沿用', { timeout: 90000 }, async t => {
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  temp.defer(() => db.close())
  const packets = [], errors = [], actions = []
  const config = installation(join(temp.path, 'device'), 'embedded')
  config.modelPort = { fetch: async (_, init) => {
    const body = JSON.parse(init.body)
    packets.push(body)
    const content = JSON.stringify({
      steps: [
        { title: '汇总数据', acceptance: '核对总数', assignee: 1, requiredRole: '数据分析', dependsOn: [] },
        { title: '翻译报告', acceptance: '核对术语', assignee: 0, requiredRole: '英语翻译', dependsOn: [1] },
      ],
      notes: ['还缺翻译'],
    })
    return Response.json({ model: body.model, choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  } }
  const session = new Session(config, createCloud(db))
  temp.defer(() => session.close())
  const call = (action, input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  await call('register', { username: 'planui', password: randomUUID() })
  const { data: { agents: [agent] } } = await call('agent.create', { name: '小满', role: '数据分析' })
  const goal = '核对数据并准备英文版'
  const { data } = await call('create', { kind: 'project', title: '月度简报', goal, agentIds: [agent.id] })
  const browser = await launch()
  temp.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 350, height: 610 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => errors.push(e.message))
  await page.exposeFunction('dispatch', (action, input) => {
    if (action !== 'state') actions.push(action)
    return session.call(action, input)
  })
  await render(page)
  const button = name => page.getByRole('button', { name, exact: true })
  const task = n => page.getByLabel('任务 ' + n + ' 的工作要求')
  const executor = n => page.locator('fieldset').nth(n - 1).locator('select').first()
  const publish = button('发布计划')
  const open = button('请 AI 起草')
  const preview = page.getByRole('region', { name: 'AI 分工建议' })
  await open.click()
  assert.match(await preview.innerText(), /设置 → 岗位/)
  assert.equal(await button('确认生成').count(), 0)
  await button('收起').click()

  const selectPlanner = async model => {
    await call('settings.save', { settings: { ...data.settings, model: {
      provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'daily', effort: 'default',
      roles: ['chat', 'planning'], overrides: { planning: { model, effort: 'high' } },
    } } })
    await page.evaluate(() => window.refresh())
  }
  await selectPlanner('planner')
  await open.click()
  assert.match(await preview.innerText(), /任务规划 · planner/)
  assert.ok((await preview.innerText()).includes(goal))
  assert.deepEqual(actions, [])
  await button('确认生成').evaluate(b => { b.click(); b.click() })
  await button('采用并填入').waitFor()
  assert.equal(packets.length, 1)
  assert.equal(packets[0].model, 'planner')
  assert.deepEqual(JSON.parse(packets[0].messages.find(m => m.role === 'user').content),
    { goal, members: [{ index: 1, role: '数据分析' }] })
  assert.equal(await task(1).inputValue(), '')
  assert.match(await preview.innerText(), /还缺翻译/)
  assert.match(await preview.innerText(), /待选执行者/)
  await selectPlanner('planner-v2')
  assert.equal(await button('采用并填入').count(), 0)
  assert.match(await preview.innerText(), /已变化/)
  await button('放弃建议').click()

  const manual = '手填内容，仅留在草稿'
  await task(1).fill(manual)
  assert.equal(await publish.isEnabled(), true)
  await open.click()
  assert.equal(await publish.isEnabled(), false)
  await button('确认生成').press('Enter')
  await button('追加到现有计划').waitFor()
  assert.equal(packets.length, 2)
  assert.equal(packets[1].model, 'planner-v2')
  assert.ok(!JSON.stringify(packets[1]).includes(manual))
  assert.match(await preview.innerText(), /等待任务 2/)
  assert.ok(await page.locator('.sheet-body').evaluate(e => e.scrollWidth <= e.clientWidth + 1))
  await button('追加到现有计划').click()
  assert.equal(await task(1).inputValue(), manual)
  assert.match(await task(2).inputValue(), /汇总数据[\s\S]*核对总数/)
  assert.ok(await task(2).evaluate(e => e === document.activeElement))
  assert.equal(await executor(2).inputValue(), agent.id)
  assert.equal(await executor(3).inputValue(), '')
  assert.match(await page.locator('fieldset').nth(2).innerText(), /英语翻译/)
  assert.ok(await page.locator('fieldset').nth(2).getByRole('checkbox', { name: /2 · 汇总数据/ }).isChecked())
  assert.ok(await page.locator('.sheet-body').evaluate(e => e.scrollWidth <= e.clientWidth + 1))
  assert.equal(await publish.isEnabled(), false)
  await executor(3).selectOption(agent.id)
  await task(3).fill('仅翻译摘要')
  assert.equal(await publish.isEnabled(), true)
  await page.evaluate(() => window.hold(true))
  assert.equal(await publish.isEnabled(), false)
  await page.evaluate(() => window.hold(false))
  assert.equal(await publish.isEnabled(), false)
  await button('已重新核对').click()
  assert.equal(await publish.isEnabled(), true)
  assert.equal(await task(3).inputValue(), '仅翻译摘要')
  assert.deepEqual(actions, ['project.suggestPlan', 'project.suggestPlan'])
  assert.deepEqual((await session.call('state', {})).data.projects[0].tasks, [])
  assert.deepEqual(errors, [])
})
