/** Real Session, an isolated copy of the current Vue client, and an in-process model. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { InProcessModel } from '../../scripts/review/bridge.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { defaultAgent } from '../../src/shared/agent-templates.ts'
import { addLocalProfile } from './model-settings.mjs'
import { createUiTestDirectory } from './test-directory.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const click = (scope, name) => button(scope, name).click()
const desktop = { width: 1260, height: 810 }
const narrow = { width: 375, height: 690 }
const template = defaultAgent('data')

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, executablePath, headless: true }) }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome 或 Edge，或用 MAXFO_TEST_BROWSER 指定 Chromium')
}

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const { output } = await build({ root: resolve(import.meta.dirname, '..'), base: './', configFile: false,
    plugins: [vue()], logLevel: 'error', build: { write: false, target: 'es2023' } })
  const assets = new Map(output.map(item => ['/' + item.fileName, item]))
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const config = installation(dir.path, 'embedded')
  dir.defer(() => config.master.fill(0))
  const requests = []
  const model = new InProcessModel(['auxiliary'], async ({ input }) => {
    requests.push(input)
    return '已核对样本 ' + requests.length
  })
  dir.defer(() => model.close())
  config.modelPort = { fetch: model.fetch }
  const session = new Session(config, cloud)
  dir.defer(() => session.close())
  const browser = await launch()
  dir.defer(() => browser.close())
  const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN', offline: true })
  page.setDefaultTimeout(12_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  // No HTTP listener. Only Vite output and the real Session command adapter are available.
  const origin = 'https://assistant.test'
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) { errors.push(url.origin); return route.abort() }
    if (url.pathname === '/api' && request.method() === 'POST') {
      const { action, input } = request.postDataJSON()
      try { return route.fulfill({ json: await session.call(action, input) }) }
      catch (error) {
        errors.push(action + ' ' + error.message)
        return route.fulfill({ status: 400, json: { error: error.message } })
      }
    }
    const asset = assets.get(url.pathname === '/' ? '/index.html' : url.pathname)
    if (!asset) return route.fulfill({ status: 404 })
    if (asset.type === 'chunk') return route.fulfill({ contentType: 'text/javascript', body: asset.code })
    const contentType = asset.fileName.endsWith('.css') ? 'text/css' : 'text/html'
    return route.fulfill({ contentType, body: asset.source })
  })
  await page.goto(origin)
  const password = randomUUID()
  async function login(submit) {
    await page.locator('[name=username]').fill('小荷工作室')
    await page.locator('[name=password]').fill(password)
    await click(page, submit)
  }
  await click(page, '注册账号')
  await login('注册并登录')
  await click(page, '进入协作台')
  return { page, model, requests, errors, login }
}

test('从零创建个人智能体、选择模型与强度，编辑后重登仍生效，模板可看全文并独立改写', { timeout: 150_000 }, async t => {
  const { page, model, requests, errors, login } = await setup(t)
  const dialog = page.locator('dialog[open]').last()
  const field = name => dialog.getByLabel(name, { exact: true })
  const name = dialog.getByPlaceholder('为智能体取个名字')
  const role = dialog.getByPlaceholder('例如，产品分析师')
  const instructions = field('工作指令')
  const original = field('原模板指令')
  const profile = field('个人对话模型')
  const effort = field('推理强度')
  const choice = field('岗位模板')
  const custom = '先校对原始统计表，再用两句话说明变化。'
  const revised = '先逐项列出假设。\n最后标记待核实的数字。'
  const modified = '把各地区的样本量整理成表。'
  const begin = async () => {
    await click(page, '新建')
    await click(page.locator('.menu'), '创建智能体')
    assert.equal(await button(dialog, '从零创建').getAttribute('aria-pressed'), 'true')
    assert.equal(await instructions.inputValue(), '')
    assert.equal(await profile.inputValue(), '')
  }
  const submit = async action => {
    await click(dialog, action)
    await dialog.waitFor({ state: 'hidden' })
  }
  const checkWidth = async () => {
    const excess = await dialog.locator('.sheet-body').evaluate(e => e.scrollWidth - e.clientWidth)
    assert.ok(excess <= 1, '窄屏不能裁掉表单右侧')
  }
  const send = async (question, number, expected, strength) => {
    await page.getByLabel('输入消息', { exact: true }).fill(question)
    await click(page, '发送')
    await page.locator('article').getByText('已核对样本 ' + number, { exact: true }).waitFor()
    assert.equal(requests.length, number)
    const request = requests.at(-1)
    assert.equal(request.model, model.name)
    assert.equal(request.reasoning_effort, strength)
    const system = request.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    assert.ok(system.includes(expected), '私聊请求应包含保存的工作指令')
    return system
  }

  // Leave the global chat role on the demo. Only this assistant can use the new profile.
  await click(page, '设置')
  await click(page, '模型')
  await addLocalProfile(page, model.endpoint, model.name, 'low')
  await click(page, '返回聊天')
  await begin()
  await name.fill('小禾')
  await role.fill('样本校对员')
  await instructions.fill(custom)
  await click(dialog, '使用模板')
  await choice.selectOption(template.id)
  assert.equal(await original.inputValue(), template.instructions)
  await click(dialog, '从零创建')
  assert.equal(await name.inputValue(), '小禾')
  assert.equal(await role.inputValue(), '样本校对员')
  assert.equal(await instructions.inputValue(), custom)
  await profile.selectOption({ label: model.name + ' · 本机服务' })
  const selected = await profile.inputValue()
  assert.ok(selected)
  await effort.selectOption('high')
  await page.setViewportSize(narrow)
  await checkWidth()
  await submit('创建')
  await page.locator('.heading h2').filter({ hasText: '小禾' }).waitFor()
  await page.setViewportSize(desktop)
  assert.equal(await page.locator('.heading .model-tag').innerText(), model.name)
  await send('请核对第一批数据。', 1, custom, 'high')

  await click(page, '编辑智能体')
  assert.equal(await instructions.inputValue(), custom)
  assert.equal(await profile.inputValue(), selected)
  assert.equal(await effort.inputValue(), 'high')
  await instructions.fill(revised)
  await effort.selectOption('')
  await submit('保存')
  const system = await send('请核对第二批数据。', 2, revised, 'low')
  assert.ok(!system.includes(custom), '上一次工作指令不能继续生效')

  await click(page, '设置')
  await click(page, '退出登录')
  await submit('退出登录')
  await button(page, '登录').waitFor()
  await page.reload()
  await login('登录')
  await click(page, '通讯录')
  await page.locator('.directory .line').filter({ hasText: '小禾' }).click()
  await click(page.locator('.contacts'), '编辑智能体')
  assert.equal(await instructions.inputValue(), revised)
  assert.equal(await profile.inputValue(), selected)
  assert.equal(await effort.inputValue(), '')
  await click(dialog, '恢复默认')
  assert.equal(await instructions.inputValue(), '')
  assert.equal(await profile.inputValue(), '')
  await submit('取消')
  await click(page.locator('.contacts'), '编辑智能体')
  assert.equal(await instructions.inputValue(), revised)
  assert.equal(await profile.inputValue(), selected)
  await submit('取消')

  await click(page.locator('.contacts'), '创建智能体')
  await click(dialog, '使用模板')
  await choice.selectOption(template.id)
  assert.equal(await original.isEditable(), false)
  assert.equal(await original.inputValue(), template.instructions)
  assert.equal(await role.inputValue(), template.role)
  await page.setViewportSize(narrow)
  await checkWidth()
  await name.fill('小析')
  await click(dialog, '编辑副本')
  assert.equal(await instructions.inputValue(), template.instructions.replace('你是' + template.name, '你是小析'))
  await instructions.fill(modified)
  await click(dialog, '查看原模板')
  assert.equal(await original.inputValue(), template.instructions)
  await click(dialog, '返回副本')
  assert.equal(await instructions.inputValue(), modified)
  await checkWidth()
  await page.setViewportSize(desktop)
  await submit('创建')
  await page.locator('.heading h2').filter({ hasText: '小析' }).waitFor()
  await click(page, '编辑智能体')
  assert.equal(await instructions.inputValue(), modified)
  assert.equal(await profile.inputValue(), '')
  await profile.selectOption(selected)
  await submit('保存')
  const personalized = await send('整理第一地区的数据。', 3, modified, 'low')
  assert.ok(!personalized.includes(revised), '另一个智能体的工作指令不能进入本次对话')
  await click(page, '编辑智能体')
  await click(dialog, '恢复默认')
  assert.equal(await original.inputValue(), template.instructions)
  await submit('保存')
  await click(page, '编辑智能体')
  assert.equal(await original.inputValue(), template.instructions)
  assert.equal(await profile.inputValue(), '')
  await submit('取消')
  await begin()
  await click(dialog, '使用模板')
  await choice.selectOption(template.id)
  assert.equal(await original.inputValue(), template.instructions)
  assert.equal(await name.inputValue(), template.name)
  await submit('关闭')
  assert.deepEqual(errors, [])
})
