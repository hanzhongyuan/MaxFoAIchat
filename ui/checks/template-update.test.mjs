/** node --test ui/checks/template-update.test.mjs
 * An isolated settings window and two real agents. Only the server's catalog changes. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { defaultAgent, defaultAgents, templateRevision } from '../../src/shared/agent-templates.ts'
import { isSpecialistTemplate } from '../../src/shared/template-groups.ts'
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

async function render(page) {
  const entry = `
    import { createApp, h, shallowRef } from 'vue'
    import Settings from '/ui/features/SettingsPanel.vue'
    import { key } from '/ui/desk.ts'
    import '/ui/style.css'
    const state = shallowRef()
    async function command(action, input = {}) {
      const reply = await window.dispatch(action, input)
      state.value = reply.data
      return reply.result
    }
    window.refresh = () => command('state')
    window.refresh().then(() => createApp({
      render: () => h(Settings, { state: state.value, command, initialSection: 'agents' })
    }).provide(key, { state, command, me: state.value.session.accountId, notify() {} }).mount('#app'))
  `
  const { output } = await build({
    root: resolve(import.meta.dirname, '../..'), configFile: false, logLevel: 'error',
    plugins: [vue(), {
      name: 'template-update-test',
      resolveId(id) { if (id === 'template-spec') return id },
      load(id) { if (id === 'template-spec') return entry },
    }],
    build: {
      write: false, cssCodeSplit: false, minify: false,
      rollupOptions: { input: 'template-spec', output: { inlineDynamicImports: true } },
    },
  })
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="app"></div>')
  await page.addStyleTag({ content: output.find(item => item.fileName.endsWith('.css')).source })
  await page.addScriptTag({ type: 'module', content: output.find(item => item.type === 'chunk').code })
}

test('设置中手动更新继承的模板，保留自定义指令，核对中换版需重新确认', { timeout: 120000 }, async t => {
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  temp.defer(() => db.close())
  const cloud = createCloud(db)
  let catalog
  const downloads = []
  const session = new Session(installation(join(temp.path, 'device'), 'embedded'), {
    ...cloud,
    async call(action, input, token) {
      const result = await cloud.call(action, input, token)
      if (catalog && action === 'chat.state') return { ...result, templateRevision: catalog.revision }
      if (catalog && action === 'chat.templates') {
        downloads.push(catalog.revision)
        return catalog
      }
      return result
    },
  })
  temp.defer(() => session.close())
  const credentials = { username: 'templateUpdate', password: randomUUID() }
  const initial = (await session.call('register', credentials)).data
  const source = defaultAgent('assistant')
  const fields = { role: source.role, templateId: source.id, templateRevision: initial.templateRevision }
  const create = async input => (await session.call('agent.create', { ...fields, requestId: randomUUID(), ...input })).data
  const first = await create({ name: '小程' })
  const second = await create({ name: '小李', profile: { instructions: '只整理会议纪要。' } })
  const inherited = first.agents[0].id
  const customized = second.agents.find(a => a.id !== inherited).id
  const read = async () => (await session.call('state', {})).data
  async function publish(instructions) {
    const templates = defaultAgents.map(item => item.id === source.id ? { ...item, instructions } : item)
    catalog = { templates, revision: templateRevision(templates) }
    await session.call('open', { conversationId: second.activeId })
    let state = await read()
    for (let i = 0; i < 30 && state.templateRevision !== catalog.revision; i++) {
      await delay(50)
      state = await read()
    }
    assert.equal(state.templateRevision, catalog.revision)
    assert.deepEqual(state.agentTemplateUpdates, [inherited])
    assert.equal(state.agentTemplates[inherited].instructions, source.instructions)
    return state
  }

  const earlier = await publish('核对材料并注明日期。')
  const browser = await launch()
  temp.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 375, height: 540 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(12000)
  const errors = [], changes = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => route.abort())
  await page.exposeFunction('dispatch', (action, input) => {
    if (action !== 'state') changes.push({ action, input })
    return session.call(action, input)
  })
  await render(page)
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: '对比模板' })
  const dot = button('智能体').locator('.mf-dot')
  await dot.waitFor()
  assert.equal(await button('查看更新').count(), 1)
  await page.getByTitle('编辑「小李」的个人设置').click()
  const editor = page.getByRole('dialog', { name: '编辑智能体' })
  assert.equal(await editor.getByLabel('工作指令', { exact: true }).inputValue(), '只整理会议纪要。')
  assert.equal(await editor.getByText('模板有新版本').count(), 0)
  await button('取消').click()
  await editor.waitFor({ state: 'hidden' })
  const specialistCount = defaultAgents.filter(item => isSpecialistTemplate(item.id)).length
  assert.equal(await page.getByLabel('专业模板').locator('summary').count(), specialistCount)
  assert.equal(await page.getByLabel('常用模板').locator('summary').count(), defaultAgents.length - specialistCount)
  const search = page.getByRole('searchbox', { name: '搜索模板' })
  await search.fill(source.name)
  await page.locator('summary').filter({ hasText: source.role }).click()
  await page.getByText('核对材料并注明日期。', { exact: true }).waitFor()
  await button('查看更新').click()
  await dialog.getByText('核对材料并注明日期。', { exact: true }).waitFor()
  const latest = await publish('先逐项核对材料，再注明日期。')
  await page.evaluate(() => window.refresh())
  await dialog.getByRole('alert').waitFor()
  assert.equal(await button('确认更新').isDisabled(), true)
  await button('取消').click()
  assert.deepEqual(changes, [])
  await button('查看更新').click()
  await dialog.getByText('先逐项核对材料，再注明日期。', { exact: true }).waitFor()
  await button('确认更新').click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await button('查看更新').count(), 0)
  assert.equal(await dot.count(), 0)
  assert.deepEqual(changes, [{ action: 'agent.updateTemplate', input: {
    agentId: inherited, revision: latest.agentProfiles[inherited].revision, templateRevision: latest.templateRevision,
  } }])
  await session.call('logout', {})
  const restored = (await session.call('login', credentials)).data
  assert.equal(restored.agentTemplates[inherited].instructions, '先逐项核对材料，再注明日期。')
  assert.equal(restored.agentTemplates[customized].instructions, source.instructions)
  assert.equal(restored.agentProfiles[customized].instructions, '只整理会议纪要。')
  assert.deepEqual(downloads, [earlier.templateRevision, latest.templateRevision])
  assert.deepEqual(errors, [])
})
