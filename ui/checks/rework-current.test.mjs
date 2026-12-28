/** node --test ui/checks/rework-current.test.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { InProcessModel } from '../../scripts/review/bridge.ts'
import { assignment, csv, decision, goal, issue, name } from '../../scripts/scenarios/rework/score.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { listenHost } from '../../src/host/http.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'
import { addLocalProfile, roleModel, saveRoles } from './model-settings.mjs'

const project = '白榆书屋季报'
const v1 = '# 白榆书屋下单简报\n二季度的下单量最高。\n一季度 124 单，二季度 171 单，三季度 159 单，合计 454 单。'
const v2 = '# 白榆书屋有效订单简报\n三季度的有效订单量最高。\n一季度 118 单，二季度 137 单，三季度 154 单，合计 409 单。'
const oldInstructions = /小雨|按下单量|不做扣减|白榆书屋下单简报/u
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const click = (scope, name) => button(scope, name).click()

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER, headless: true })
  const failures = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome 或 Edge，或用 MAXFO_TEST_BROWSER 指定 Chromium')
}

test('已验收后变更统计口径 · 重登核对裁定、原始派工、旧稿和修订稿默认交付名', { timeout: 180_000 }, async t => {
  const dir = createUiTestDirectory(t)
  const webRoot = join(dir.path, 'web')
  await build({ root: resolve(import.meta.dirname, '..'), base: './', configFile: false,
    plugins: [vue()], logLevel: 'error', build: { outDir: webRoot, target: 'es2023' } })
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const config = installation(dir.path, 'embedded')
  dir.defer(() => config.master.fill(0))
  // Only the writer's replies are scripted. Both drafts go through the actual scheduler and host.
  const prompts = []
  const model = new InProcessModel(['auxiliary'], async ({ input }) => {
    const prompt = input.messages.map(m => m.content).join('\n')
    prompts.push(prompt)
    return prompt.includes(decision) ? v2 : v1
  })
  dir.defer(() => model.close())
  config.modelPort = { fetch: model.fetch }
  const app = await listenHost({ webRoot, open: () => new Session(config, cloud) })
  dir.defer(() => app.close())
  const browser = await launch()
  dir.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1380, height: 840 }, locale: 'zh-CN' })
  page.setDefaultTimeout(25_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === app.url || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
    errors.push(url.origin)
    return route.abort()
  })
  await page.goto(app.url)
  const dialog = page.locator('dialog[open]')
  const close = () => button(dialog, '关闭').last().click()
  const tasks = page.locator('button.task')
  const body = dialog.getByLabel('候选稿正文')
  async function checkDraft(source) {
    const [heading, ...lines] = source.split('\n')
    const title = body.getByRole('heading', { level: 1 })
    await title.waitFor()
    assert.equal(await title.innerText(), heading.slice(2))
    const paragraph = body.locator('p')
    await paragraph.waitFor()
    assert.equal(await paragraph.innerText(), lines.join('\n'))
  }
  const password = randomUUID()
  async function authenticate(submit) {
    await page.locator('[name=username]').fill('书屋负责人')
    await page.locator('[name=password]').fill(password)
    await click(page, submit)
  }
  async function reopen() {
    await click(page, '设置')
    await click(page, '退出登录')
    await click(dialog, '退出登录')
    await button(page, '登录').waitFor()
    await page.reload()
    await authenticate('登录')
    await page.locator('.list .item').filter({ hasText: project }).click()
    await page.locator('.heading h2').filter({ hasText: project }).waitFor()
    await click(page, '任务')
    await tasks.nth(1).waitFor()
    assert.equal(await tasks.count(), 2)
  }
  async function checkCurrent(card) {
    const title = await card.locator('strong').innerText()
    assert.match(title, /按裁定修订.*有效订单/su)
    assert.doesNotMatch(title, oldInstructions)
    await card.click()
    await dialog.getByText('v2', { exact: true }).waitFor()
    assert.equal(await dialog.locator('h3').first().innerText(), title)
    await checkDraft(v2)
    const text = await dialog.innerText()
    assert.ok(text.includes(decision), '修订任务详情应直接展示完整群主裁定')
    assert.ok(text.indexOf(decision) < text.indexOf(await body.innerText()), '裁定应在候选稿前可见')
    await dialog.getByText(/原始派工/u).first().waitFor()
    const history = dialog.locator('details:not([open]) > summary').filter({ hasText: '原始派工' })
    if (await history.count()) await history.click()
    assert.ok((await dialog.innerText()).includes(assignment), '应能从原始派工查看完整旧要求')
  }

  await click(page, '注册账号')
  await authenticate('注册并登录')
  await click(dialog, '进入协作台')
  await click(page, '设置')
  await click(page, '模型')
  await addLocalProfile(page, model.endpoint, model.name)
  await click(page, '岗位')
  await roleModel(page,'日常对话').selectOption({label:model.name})
  await saveRoles(page)
  await click(page, '通用设置')
  const workspace = await page.getByLabel('正式成果目录', {exact:true}).inputValue()
  assert.ok(resolve(workspace).startsWith(dir.path + sep))
  await click(page, '返回聊天')
  await click(page, '新建')
  await click(page.locator('.menu'), '创建智能体')
  await dialog.getByPlaceholder('为智能体取个名字').fill('小雨')
  await dialog.getByPlaceholder('例如，产品分析师').fill('书屋简报撰稿人')
  await click(dialog, '创建')
  await page.locator('.heading h2').filter({ hasText: '小雨' }).waitFor()
  await click(page, '新建')
  await click(page.locator('.menu'), '新建项目群')
  await dialog.getByPlaceholder('输入群名称').fill(project)
  await dialog.getByLabel('项目目标').fill(goal)
  await dialog.getByRole('checkbox', { name: /小雨/ }).check()
  await dialog.getByRole('checkbox', { name: /允许加入者/ }).check()
  await click(dialog, '创建')
  await click(page, '指派')
  await page.locator('.people button').filter({ hasText: '小雨' }).click()
  await page.getByLabel('输入消息').fill(assignment)
  await page.locator('.compose input[type=file]').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(csv) })
  await button(page, '移除附件').waitFor()
  await click(page, '发送并派工')
  await page.locator('article.mine .file').filter({ hasText: name }).waitFor()
  await click(page, '任务')
  await tasks.filter({ hasText: '待验收' }).click()
  await checkDraft(v1)
  await click(dialog, '验收通过')
  await button(dialog, '正式交付').waitFor()
  await close()

  await click(page, '交期与复核')
  await click(dialog, '提出专业分歧')
  await dialog.getByLabel('分歧及待核对的依据').fill(issue)
  await click(dialog, '确认提出')
  await dialog.getByText('待群主裁定', { exact: true }).waitFor()
  await click(dialog, '裁定分歧')
  await dialog.getByLabel('裁定意见及依据').fill(decision)
  await dialog.getByLabel('全部分歧解决后安排修订').check()
  await click(dialog, '确认裁定')
  await dialog.getByText('已解决', { exact: true }).waitFor()
  await close()
  const current = tasks.filter({ hasText: '查看候选稿 v2' })
  await current.getByText('待验收', { exact: true }).waitFor()
  await checkCurrent(current)
  assert.equal(await button(dialog, '正式交付').count(), 0)
  await click(dialog, '验收通过')
  await button(dialog, '正式交付').waitFor()
  await close()

  await reopen()
  await checkCurrent(current)
  await click(dialog, '正式交付')
  const filename = await dialog.getByLabel('新文件名').inputValue()
  assert.doesNotMatch(filename, oldInstructions)
  assert.match(filename, /^修订稿-[A-Za-z0-9_-]+-v2\.md$/u)
  assert.deepEqual(await readdir(workspace), [])
  // Accept the proposed name unchanged so a stale default cannot be hidden by a manual rename.
  await click(dialog, '确认写入')
  await dialog.getByText('已交付', { exact: true }).waitFor()
  await close()

  await reopen()
  await checkCurrent(tasks.filter({ hasText: filename }))
  await dialog.getByText('正式文件 · ' + filename, { exact: true }).waitFor()
  await close()
  await tasks.filter({ hasText: '已关联修订任务' }).click()
  await dialog.getByText('v1', { exact: true }).waitFor()
  await dialog.getByText('已验收', { exact: true }).waitFor()
  await checkDraft(v1)
  assert.equal(await button(dialog, '正式交付').count(), 0)
  assert.deepEqual(await readdir(workspace), [filename])
  assert.equal(await readFile(join(workspace, filename), 'utf8'), v2)
  assert.equal(prompts.length, 2)
  assert.ok(prompts.every(prompt => prompt.includes(csv)))
  assert.ok(prompts[1].includes(v1) && prompts[1].includes(decision))
  assert.deepEqual(errors, [])
})
