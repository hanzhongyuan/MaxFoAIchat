/** Offline UI projections. No model, account or network connection is required. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { profile } from './model-settings.mjs'

const entry = [
  "import { createApp, h, nextTick, shallowRef } from 'vue'",
  "import TaskDetail from '/ui/components/TaskDetail.vue'",
  "import KnowledgePanel from '/ui/features/KnowledgePanel.vue'",
  "import ModelPanel from '/ui/features/ModelPanel.vue'",
  "import Collaborations from '/ui/components/Collaborations.vue'",
  "import ChatWindow from '/ui/components/ChatWindow.vue'",
  "import ConversationList from '/ui/components/ConversationList.vue'",
  "import CreateSheet from '/ui/components/CreateSheet.vue'",
  "import DuplicateCheck from '/ui/components/DuplicateCheck.vue'",
  "import { Drafts } from '/ui/drafts.ts'",
  "import { key } from '/ui/desk.ts'",
  "import '/ui/style.css'",
  "import '/ui/features/features.css'",
  'const state = shallowRef()',
  'window.calls = []',
  'const command = async (action, input) => {',
  "  if (action === 'draft') return",
  '  window.calls.push([action,input])',
  "  if (action === 'model.test') return window.startTest(input)",
  "  if (action === 'memory.extract') return {requestId: input.requestId}",
  "  if (action === 'project.reviewDuplicates') return {status: 'none'}",
  '}',
  'let app',
  'window.show = async ({view, data, refresh}) => {',
  '  if (!refresh) app?.unmount()',
  '  state.value = data',
  '  if (!refresh) {',
  '    app = createApp({ render() {',
  '      const chat = state.value.conversations[0], project = state.value.projects[0]',
  "      if (view === 'task') return h(TaskDetail, {chat,project,task:project.tasks[0],heading:'月报',runnable:true})",
  "      if (view === 'chat') return h(ChatWindow, {chat,visible:true})",
  "      if (view === 'list') return h(ConversationList)",
  "      if (view === 'create') return h(CreateSheet, {kind:'newAgent'})",
  "      if (view === 'review') return h(DuplicateCheck, {chat,project})",
  "      if (view === 'knowledge') return h(KnowledgePanel, {state:state.value,command})",
  "      if (view === 'models') return h('section',{class:'mf-settings'},h('div',{class:'mf-content'},",
  "        h(ModelPanel, {state:state.value,catalog:state.value.modelCatalog,command})))",
  '      return h(Collaborations, {chat})',
  '    } })',
  "    app.provide(key, {state, command, me:'me', notify:()=>{}, drafts:new Drafts(command),",
  "      detail:shallowRef(true),page:shallowRef('ai'),archive:shallowRef(false)}).mount('#app')",
  '  }',
  '  await nextTick()',
  '}',
].join('\n')

async function panel(t) {
  const { output } = await build({
    root: resolve(import.meta.dirname, '../..'), configFile: false, publicDir: false, logLevel: 'error',
    plugins: [vue(), { name: 'provider-ui', resolveId(id) { if (id === 'fixture') return id },
      load(id) { if (id === 'fixture') return entry } }],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: 'fixture', output: { inlineDynamicImports: true } } },
  })
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  let browser
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch({ channel, executablePath, headless: true }); break }
    catch (error) { errors.push(error) }
  }
  if (!browser) throw new AggregateError(errors)
  t.after(() => browser.close())
  const page = await browser.newPage({ offline: true, viewport: { width: 360, height: 720 } })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => assert.fail(error.message))
  await page.route('**/*', route => route.request().url() === 'http://localhost/' ? route.fulfill({
    contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div>',
  }) : route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({ content: output.find(item => item.type === 'asset' && item.fileName.endsWith('.css')).source })
  await page.addScriptTag({ type: 'module', content: output.find(item => item.type === 'chunk').code })
  await page.waitForFunction(() => typeof window.show === 'function')
  return page
}

test('逐个测试已保存的模型，隔离重复点击、未保存的编辑和旧版本结果', { timeout: 90_000 }, async t => {
  const page = await panel(t)
  const catalog = {
    revision: 'v1', assignments: { chat: { profileId: 'first' } },
    profiles: [
      { id: 'first', name: '日常', provider: 'api', model: 'chat', endpoint: 'https://models.example.invalid/v1', effort: 'low' },
      { id: 'second', name: '备用', provider: 'local', model: 'chat', endpoint: 'http://localhost:11434/v1', effort: 'default' },
      { id: 'third', name: '本机助手', provider: 'codex', model: 'codex-default', effort: 'default' },
      { id: 'demo', name: '示例', provider: 'demo' },
    ],
  }
  const data = { modelCatalog: catalog, conversations: [], projects: [], messages: [{text:'聊天内容不得进入测试'}] }
  const show = (refresh = true) => page.evaluate(input => window.show(input), { view:'models', data, refresh })
  const calls = () => page.evaluate(() => window.calls)
  const button = (name, label = '测试') => profile(page, name).getByRole('button', {name:label, exact:true})
  const status = name => profile(page, name).getByRole('status').innerText()
  await page.evaluate(() => {
    window.pending = {}
    window.startTest = ({ profileId }) => new Promise((resolve, reject) => {
      window.pending[profileId] = message => message ? reject(new Error(message)) : resolve()
    })
  })
  await show(false)
  await page.getByText(/简短的测试语句.*可能产生少量用量.*不会发送聊天记录/).waitFor()
  assert.equal(await page.getByRole('button', {name:'测试', exact:true}).count(), 4)
  await button('日常', '编辑').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('模型名称').fill('draft')
  await dialog.getByLabel('API Key').fill('unsaved')
  assert.equal(await dialog.getByRole('button', {name:'测试'}).count(), 0)
  await dialog.getByRole('button', {name:'取消'}).click()
  assert.deepEqual(await calls(), [])
  await button('日常').evaluate(node => { node.click(); node.click() })
  assert.ok(await button('日常','测试中…').isDisabled())
  await button('备用').click()
  assert.deepEqual(await calls(), [
    ['model.test', {profileId:'first', revision:'v1'}], ['model.test', {profileId:'second', revision:'v1'}],
  ])
  catalog.tests = [
    {profileId:'first', status:'running', message:'正在等待模型回复'},
    {profileId:'second', status:'success', message:'模型已正常回复', elapsedMs:38},
  ]
  await show()
  await page.evaluate(() => { window.pending.first(); window.pending.second() })
  assert.ok(await button('日常','测试中…').isDisabled())
  assert.match(await status('备用'), /测试成功 · 38 ms/)
  catalog.tests[0] = {profileId:'first', status:'failed', message:'请核对 API 密钥和访问权限', elapsedMs:0}
  await show()
  assert.match(await status('日常'), /测试失败 · 0 ms\s*请核对 API 密钥和访问权限/)
  assert.match(await status('备用'), /测试成功 · 38 ms/)
  for (const width of [320, 511, 761, 1120]) {
    await page.setViewportSize({ width, height:720 })
    assert.ok(await page.locator('.mf-content').evaluate(el => el.scrollWidth <= el.clientWidth))
  }
  await button('示例').click()
  catalog.tests.push({profileId:'demo', status:'demo', message:'内置演示可用，无需联网'})
  await show()
  await page.evaluate(() => window.pending.demo())
  assert.equal(await status('示例'), '内置演示可用，无需联网')
  await button('本机助手').click()
  assert.equal(await status('本机助手'), '正在发起测试')
  await page.evaluate(() => window.pending.third('本机服务暂时不可用'))
  assert.match(await status('本机助手'), /本机服务暂时不可用/)
  await button('日常').click()
  await show()
  assert.doesNotMatch(await status('日常'), /测试失败/)
  catalog.revision = 'v2'
  catalog.profiles[0].model = 'chat-2'
  catalog.tests.shift()
  await show()
  await page.evaluate(() => window.pending.first('旧请求失败'))
  assert.equal(await status('日常'), '')
  assert.equal(await status('本机助手'), '')
  assert.match(await status('备用'), /测试成功 · 38 ms/)
  await button('日常').click()
  assert.deepEqual((await calls()).at(-1), ['model.test', {profileId:'first', revision:'v2'}])
  await page.evaluate(() => window.pending.first('连接不到本机服务'))
  assert.match(await status('日常'), /连接不到本机服务/)
  catalog.tests.push({profileId:'first', status:'success', message:'模型已正常回复', elapsedMs:219})
  await show()
  assert.match(await status('日常'), /测试成功 · 219 ms/)
})

test('模型测试只显示宿主报告的重连进度，恢复或结束后清除提示', { timeout: 90_000 }, async t => {
  const page = await panel(t)
  const catalog = {
    revision:'v1', assignments:{},
    profiles:[
      {id:'codex', name:'本机助手', provider:'codex', model:'codex-default', effort:'default'},
      {id:'other', name:'备用', provider:'local', model:'chat', endpoint:'http://localhost:11434/v1', effort:'default'},
    ],
  }
  const data = {modelCatalog:catalog, conversations:[], projects:[]}
  const row = profile(page, '本机助手')
  const waiting = {status:'running', message:'正在等待模型回复'}
  const reconnecting = {status:'running', message:'正在重新连接模型…', reconnecting:{}}
  async function update(test) {
    const refresh = !!catalog.tests
    catalog.tests = [{profileId:'codex', ...test}, {profileId:'other', ...waiting}]
    await page.evaluate(input => window.show(input), {view:'models', data, refresh})
    assert.equal(await profile(page, '备用').getByRole('status').innerText(), waiting.message)
    if (test.status === 'running') {
      assert.ok(await row.getByRole('button', {name:'测试中…'}).isDisabled())
      assert.equal(await row.getByRole('status').innerText(), test.message)
    } else {
      assert.ok(await row.getByRole('button', {name:'测试', exact:true}).isEnabled())
      assert.doesNotMatch(await row.innerText(), /重新连接|等待模型|测试中/)
    }
  }
  await update(waiting)
  await update(reconnecting)
  for (const attempt of [1, 2]) {
    await update({...reconnecting, message:'正在重新连接模型… ' + attempt + '/4', reconnecting:{attempt, total:4}})
  }
  await update(waiting)
  await update(reconnecting)
  await update({status:'success', message:'模型已正常回复', elapsedMs:3012})
  assert.equal(await row.getByRole('status').innerText(), '测试成功 · 3012 ms')
  await update(reconnecting)
  await update({status:'failed', message:'请检查网络和模型服务', elapsedMs:9123})
  assert.match(await row.getByRole('status').innerText(), /测试失败 · 9123 ms\s*请检查网络和模型服务/)
  assert.deepEqual(await page.evaluate(() => window.calls), [])
})

test('切换 API、Codex 和本机模型时，任务、精读与协作按岗位核验授权', { timeout: 90_000 }, async t => {
  const page = await panel(t)
  const model = { provider: 'api', endpoint: 'https://models.example.invalid/v1', model: 'base', effort: 'low',
    roles: ['chat', 'knowledge'], overrides: { chat: { model: 'writer', effort: 'high' }, knowledge: { model: 'reader', effort: 'medium' } } }
  const task = { id: 'draft', title: '汇总月报', assigneeId: 'author', status: 'paused', dependsOn: [],
    modelSelectionRequired: true, modelOverride: { model: 'former', effort: 'high' } }
  const data = { online: true, activeId: 'room', session: { accountId: 'me', username: '甲', deviceId: 'device' },
    settings: { model }, friends: [{ accountId: 'other', username: '乙' }], devices: [],
    agents: [{ id: 'author', ownerId: 'me', name: '小程' },
      { id: 'guest', ownerId: 'other', ownerName: '乙', name: '小禾', shared: true }],
    conversations: [{ id: 'room', title: '月报', kind: 'task', ownerId: 'me', memberIds: ['me'], agentIds: ['author'] }],
    projects: [{ conversationId: 'room', tasks: [task], events: [], status: 'active', control: { canRun: true } }],
    knowledge: [{ id: 'source', title: '资料', chapters: 1, status: 'partial' }],
    collaborations: [{ id: 'grant', requesterId: 'me', ownerId: 'other', payerId: 'me', status: 'active', duration: 'once',
      agentId: 'guest', taskId: 'grant-task', conversationId: 'room', modelId: 'writer', approvals: { payment: true },
      materialVersion: 'v1', expiresAt: Date.now() + 600_000 }] }
  const show = (view, refresh = false) => page.evaluate(input => window.show(input), { view, data, refresh })
  const button = name => page.getByRole('button', { name, exact: true })
  const text = () => page.locator('body').innerText()
  const calls = () => page.evaluate(() => window.calls)
  const name = page.getByLabel('任务模型', { exact: true })
  const effort = page.getByLabel('任务推理强度', { exact: true })
  const consent = page.getByRole('checkbox', { name: /本人已核对服务/ })
  await show('task')
  await button('重新选择任务模型').click()
  assert.match(await text(), /API 服务 https:\/\/models\.example\.invalid\/v1/)
  assert.equal(await name.inputValue(), '')
  await name.fill('writer')
  await effort.selectOption('medium')
  await consent.check()
  assert.ok(await button('仅修改当前任务').isEnabled())
  model.provider = 'codex'
  model.endpoint = 'http://127.0.0.1:0/codex/v1'
  await show('task', true)
  assert.match(await text(), /模型配置已更新/)
  assert.ok(await button('仅修改当前任务').isDisabled())
  await button('取消').click()
  await button('重新选择任务模型').click()
  assert.doesNotMatch(await text(), /127\.0\.0\.1|former|writer/)
  await button('使用 Codex 默认模型').click()
  assert.ok(await consent.isDisabled())
  await effort.selectOption('default')
  await consent.check()
  await button('仅修改当前任务').click()
  assert.deepEqual(await calls(), [['task.model', { conversationId: 'room', taskId: 'draft',
    model: 'codex-default', effort: 'default', confirmed: true }]])
  task.modelSelectionRequired = false
  task.modelOverride = { model: 'codex-default', effort: 'default' }
  await show('task')
  assert.match(await text(), /任务模型 · 本机 Codex · 推理默认/)

  for (const [provider, endpoint, label] of [
    ['codex', model.endpoint, '本机 Codex'], ['api', 'https://models.example.invalid/v1', 'API'],
    ['local', 'http://localhost:11434/v1', '本机模型'],
  ]) {
    Object.assign(model, { provider, endpoint, roles: ['chat', 'knowledge'] })
    await show('knowledge')
    assert.ok((await text()).includes(label))
    assert.match(await text(), /reader/)
    assert.doesNotMatch(await text(), /演示/)
    await button('添加资料').click()
    assert.ok((await page.getByRole('dialog').innerText()).includes(label))
    await button('取消').click()
    model.roles = ['chat']
    await show('knowledge', true)
    assert.ok(await button('添加资料').isDisabled())
    assert.ok(await button('继续精读').isDisabled())
    await show('collaboration')
    const relay = page.getByLabel('本机代发')
    assert.ok((await relay.innerText()).includes(provider === 'local' ? '本机对话模型' : label))
    assert.ok(await button('允许本机代发一次').isEnabled())
    await button('发起申请').click()
    assert.equal(await page.getByLabel('协作模型').inputValue(), 'writer')
    model.roles = []
    await show('collaboration', true)
    assert.ok(await button('允许本机代发一次').isDisabled())
  }
  // In a catalog the service for reading documents is independent of chat.
  Object.assign(model,{roles:['chat','knowledge'],routes:{
    chat:{profileId:'chat',provider:model.provider,endpoint:model.endpoint},
    knowledge:{profileId:'reader',provider:'api',endpoint:'https://read.example.invalid/v1'},
  }})
  await show('knowledge')
  await button('添加资料').click()
  const consentText = await page.getByRole('dialog').innerText()
  assert.match(consentText,/API 服务.*reader/)
  assert.doesNotMatch(consentText,/本机模型|writer/)
  await button('取消').click()
  delete model.routes
  Object.assign(model, { provider: 'codex', endpoint: 'http://127.0.0.1:0/codex/v1', model: 'codex-default',
    roles: ['chat'], overrides: {} })
  data.collaborations[0].modelId = 'codex-default'
  await show('collaboration')
  assert.match(await text(), /模型 本机 Codex/)
  assert.doesNotMatch(await text(), /codex-default|本机 Codex · 本机 Codex/)
  assert.equal((await calls()).length, 1)
})

test('聊天岗位名称统一，提炼与审查分别核对实际模型，切换服务使未提交的确认失效', { timeout: 90_000 }, async t => {
  const page = await panel(t)
  const model = { provider: 'api', endpoint: 'https://models.example.invalid/v1', model: 'base', effort: 'low',
    roles: ['chat', 'memory', 'review'], overrides: { chat: { model: 'writer', effort: 'high' },
      memory: { model: 'extractor', effort: 'medium' }, review: { model: 'checker', effort: 'low' } } }
  const room = { id: 'room', kind: 'ai', title: '月报', revision: 1, ownerId: 'me', memberIds: ['me'], agentIds: ['author'] }
  const data = { online: true, activeId: room.id, session: { accountId: 'me', username: '甲', deviceId: 'device' },
    settings: { model }, friends: [], devices: [], todos: [], collaborations: [], memories: [], links: [],
    agents: [{ id: 'author', ownerId: 'me', name: '小程', role: '写作' }],
    conversations: [room], projects: [], messages: [{ id: 'msg', conversationId: room.id, senderId: 'me',
      text: '偏好短月报', createdAt: Date.now(), seq: 1, status: 'sent', mine: true }] }
  const show = (view, refresh = false) => page.evaluate(input => window.show(input), { view, data, refresh })
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const extract = async () => {
    await page.locator('article.mine').hover()
    await button('提炼候选记忆').click()
  }
  async function checkModel(label) {
    await show('list')
    assert.equal(await page.locator('.footer span').innerText(), label)
    await show('create')
    const selection = page.getByLabel('个人对话模型', { exact: true })
    assert.equal(await selection.inputValue(), '')
    assert.equal(await selection.locator('option:checked').textContent(), '跟随日常对话 · ' + label)
    await show('chat')
    assert.equal(await page.locator('.model-tag').innerText(), label)
  }
  await checkModel('writer')
  await extract()
  assert.match(await dialog.innerText(), /API 记忆模型「extractor」/)
  model.endpoint = 'https://second.example.invalid/v1'
  await show('chat', true)
  assert.equal(await dialog.count(), 0)
  model.routes = {chat:{profileId:'chat',provider:model.provider,endpoint:model.endpoint},
    memory:{profileId:'memory',provider:'local',endpoint:'http://127.0.0.1:11434/v1'},
    review:{profileId:'review',provider:'codex',endpoint:'http://127.0.0.1:0/codex/v1'}}
  await show('chat', true)
  await extract()
  assert.match(await dialog.innerText(), /本机记忆模型「extractor」/)
  // A different saved account on the very same service still needs fresh consent.
  model.routes.memory.profileId = 'memory-changed'
  await show('chat', true)
  assert.equal(await dialog.count(), 0)
  await extract()
  await button('确认提炼').click()
  await dialog.getByText(/正在核对原文/).waitFor()
  await button('关闭窗口').click()
  model.roles = ['chat', 'review']
  await show('chat', true)
  assert.equal(await button('提炼候选记忆').count(), 0)

  room.kind = 'project'
  data.projects = [{ conversationId: room.id, tasks: [], status: 'active', control: { canRun: true } }]
  await show('review')
  await button('检查重复任务').click()
  assert.match(await dialog.innerText(), /本机 Codex「checker」/)
  delete model.routes
  await show('review', true)
  assert.equal(await dialog.count(), 0)
  await button('检查重复任务').click()
  assert.match(await dialog.innerText(), /API 审查模型「checker」/)
  Object.assign(model, { provider: 'codex', endpoint: 'http://127.0.0.1:0/codex/v1', model: 'codex-default',
    roles: ['chat', 'review', 'memory'], overrides: {} })
  await show('review', true)
  assert.equal(await dialog.count(), 0)
  await button('检查重复任务').click()
  assert.match(await dialog.innerText(), /本机 Codex/)
  await button('确认检查').click()
  model.roles = ['chat', 'memory']
  await show('review', true)
  await button('检查重复任务').click()
  assert.equal(await button('确认检查').count(), 0)

  room.kind = 'ai'
  data.projects = []
  await checkModel('本机 Codex')
  await extract()
  assert.match(await dialog.innerText(), /本机 Codex/)
  assert.doesNotMatch(await page.locator('body').innerText(), /codex-default|127\.0\.0\.1/)
  const actions = await page.evaluate(() => window.calls.map(([action]) => action))
  assert.deepEqual(actions.filter(action => ['memory.extract', 'project.reviewDuplicates'].includes(action)),
    ['memory.extract', 'project.reviewDuplicates'])
})
