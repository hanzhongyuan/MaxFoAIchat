/** node --test ui/workbook-candidates/workbook-candidates.test.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { digest } from '../../src/app/workspace/index.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { workbook } from '../../tests/fixtures/p09-workbook.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { asCopy, asPair, pathsOf, workbookError } from './index.ts'

test('工作簿候选路径、历史版本和另存回执须与选择一致', () => {
  const record = { id:'pair', createdAt:1, path:'销量.xlsx', baseVersion:digest('base'), baseBytes:8, candidates:[
    { id:'1', source:'东/销量.xlsx', version:digest('east'), bytes:10 },
    { id:'2', source:'西/销量.xlsx', version:digest('west'), bytes:12 },
  ] }
  const paths = pathsOf(record)
  assert.equal(asPair(record, paths, record), record)
  assert.equal(workbookError(['地区\\东区.XLSX', '地区/西区.xlsx']), '')
  for (const path of ['../副本.xlsx', '.xlsx', '/绝对.xlsx', 'C:\\表.xlsx', 'x.lnk/表.xlsx', '新表.xlsm',
    '文件\u202e.xlsx', '东\\销量.XLSX', '目录//新表.xlsx', '临时./表.xlsx']) {
    assert.ok(workbookError([...paths, path]), path)
  }
  const [a, b] = record.candidates
  for (const changes of [{ id:'other' }, { createdAt:2 }, { path:'其他.xlsx' }, { baseVersion:a.version }, { baseBytes:0 },
    { candidates:[a] }, { candidates:[a, a] }, { candidates:[b, a] }, { candidates:[null, b] },
    { candidates:[a, { ...b, version:a.version }] }, { candidates:[a, { ...b, id:a.id }] }]) {
    assert.throws(() => asPair({ ...record, ...changes }, paths, record))
  }
  const receipt = { path:'副本.xlsx', deliveryId:'delivery', version:a.version, bytes:a.bytes }
  assert.equal(asCopy(receipt, receipt.path, a), receipt)
  for (const changes of [{ path:'另一份.xlsx' }, { version:b.version }, { bytes:1 }, { deliveryId:'' }]) {
    assert.throws(() => asCopy({ ...receipt, ...changes }, receipt.path, a))
  }
})

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath:process.env.MAXFO_TEST_BROWSER, headless:true })
  const failures = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless:true }) } catch (e) { failures.push(e) }
  }
  throw new AggregateError(failures, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('P09 · 群主本机保留两份完整工作簿，重登核对、指定版本另存和丢失回执重试', { timeout:180_000 }, async t => {
  const dir = createUiTestDirectory(t)
  const home = join(dir.path, 'test-home')
  const webRoot = join(dir.path, 'web')
  const { output:assets } = await build({ configFile:false, root:resolve(import.meta.dirname, '..'), plugins:[vue()], base:'./',
    logLevel:'error', build:{ target:'es2023', outDir:webRoot, emptyOutDir:false } })
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const session = new Session(installation(home, 'embedded'), createCloud(db, { files:{ objectRoot:join(dir.path, 'files') } }))
  dir.defer(() => session.close())
  const browser = await launch()
  dir.defer(() => browser.close())
  const page = await browser.newPage({ offline:true, viewport:{ width:1120, height:800 }, locale:'zh-CN' })
  page.setDefaultTimeout(12_000)
  const errors = [], calls = []
  let dropReceipt = false
  page.on('pageerror', e => errors.push(e.message))
  // Intercept all requests before network access. Only transport is simulated,
  // the full UI, local Session and file operations run against temporary data.
  const origin = 'http://localhost/'
  const files = new Map(assets.map(({ fileName }) => [origin + fileName, join(webRoot, fileName)]))
  files.set(origin, join(webRoot, 'index.html'))
  // Vite copies public icons to the web root separately from its bundle.
  for (const name of ['mark-48.png', 'mark-256.png', 'favicon.ico']) files.set(origin + name, join(webRoot, name))
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = files.get(url.href)
    if (request.method() === 'GET' && path) return route.fulfill({ path })
    if (request.method() === 'POST' && url.href === origin + 'api') {
      const { action, input } = request.postDataJSON()
      if (action.startsWith('workbook.')) calls.push({ action, input })
      // The main window records its read position when navigating to Settings.
      else if (!['state', 'read', 'draft'].includes(action) || (action === 'draft' && input.text)) errors.push(action)
      const reply = await session.call(action, input).catch(error => ({ error:error.message }))
      if (dropReceipt && action === 'workbook.saveAs') {
        dropReceipt = false
        assert.ok(reply.result?.deliveryId, reply.error)
        return route.fulfill({ status:503, contentType:'application/json', body:'{"error":"测试中断另存回执"}' })
      }
      return route.fulfill({ status:reply.error ? 400 : 200, json:reply })
    }
    errors.push('意外的请求 ' + request.method() + ' ' + url.origin + url.pathname)
    return route.abort()
  })
  const invoke = async (action, input) => (await session.call(action, { requestId:randomUUID(), ...input })).data
  const owner = { username:'工作簿临时复核', password:randomUUID() }
  await invoke('register', owner)
  const agent = await invoke('agent.create', { name:'复核员', role:'写作' })
  const assigneeId = agent.agents[0].id
  const project = await invoke('create', { kind:'project', title:'销量核对', goal:'对照两份销量', agentIds:[assigneeId] })
  const conversationId = project.activeId
  const data = await invoke('project.plan', { conversationId, steps:[{ title:'核对销量', assigneeId }] })
  const root = realpathSync(data.settings.workspace)
  assert.equal(dirname(dirname(root)), realpathSync(home))
  const books = [workbook(100, 200), workbook(110, 200), workbook(100, 220)]
  const names = ['销量.xlsx', '东区/销量.xlsx', '西区/销量.xlsx']
  for (const folder of ['东区', '西区', '导出']) mkdirSync(join(root, folder))
  for (const [i, name] of names.entries()) writeFileSync(join(root, name), books[i])
  const original = join(root, names[0])
  const before = statSync(original, { bigint:true })
  const panel = page.locator('.patch-panel')
  const dialog = panel.getByRole('dialog', { name:'工作簿候选' })
  const button = (name, scope = dialog) => scope.getByRole('button', { name, exact:true })
  const open = async () => {
    await page.goto(origin)
    await button('设置', page).click()
    await button('通用设置', page).click()
    await panel.locator('> summary').click()
  }
  const enter = button('工作簿候选', panel)
  const fit = async () => {
    for (const el of [panel, dialog]) assert.ok(await el.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
  }
  const compare = async () => {
    await button('另存候选 2').waitFor()
    for (const [i, name] of ['原件', '候选 1', '候选 2'].entries()) {
      const item = dialog.getByRole('article', { name, exact:true })
      await item.getByText(names[i], { exact:true }).waitFor()
      await item.locator('summary').click()
      await item.getByText(digest(books[i])).waitFor()
      await item.getByText(books[i].length + ' 字节').waitFor()
    }
    assert.equal(await dialog.getByRole('button', { name:/合并|替换|上传/ }).count(), 0)
    await fit()
  }
  await open()
  await page.getByLabel('正式成果目录', { exact:true }).fill(join(dir.path, 'other'))
  assert.equal(await enter.count(), 0)
  await button('还原', page).click()
  await enter.click()
  assert.equal(await dialog.locator('input[type=file]').count(), 0)
  await dialog.getByLabel('原件', { exact:true }).fill(names[0])
  await dialog.getByLabel('候选 1', { exact:true }).fill('东区\\销量.xlsx')
  const second = dialog.getByLabel('候选 2', { exact:true })
  const submit = button('保存两份候选')
  for (const value of ['', '东区/销量.XLSX', 'C:\\表.xlsx', '../越界.xlsx', '工作簿.xlsm']) {
    await second.fill(value)
    assert.ok(await submit.isDisabled())
  }
  await second.fill(names[2])
  await second.press('Enter')
  assert.deepEqual(calls, [])
  await submit.click()
  await compare()
  assert.deepEqual(calls, [{ action:'workbook.import', input:{ conversationId, path:names[0],
    sources:names.slice(1), confirmed:true } }])
  for (const [i, name] of names.entries()) assert.deepEqual(readFileSync(join(root, name)), books[i])
  await button('另存候选 1').click()
  const output = dialog.getByLabel('新副本相对路径')
  const save = button('确认另存副本')
  for (const path of [...names, '西区\\销量.XLSX', '../越界.xlsx', '副本.xls']) {
    await output.fill(path)
    assert.ok(await save.isDisabled())
  }
  await output.fill('导出/取消.xlsx')
  await dialog.getByText('将新建 ' + join(root, '导出/取消.xlsx')).waitFor()
  await button('取消').click()
  await button('关闭弹窗').click()
  assert.deepEqual(readdirSync(join(root, '导出')), [])
  assert.equal(calls.length, 1)

  // Reopen the account and change both source files. Save As must use the stored versions.
  await invoke('logout')
  for (const name of names.slice(1)) writeFileSync(join(root, name), workbook(999, 999))
  await invoke('login', owner)
  await page.setViewportSize({ width:390, height:760 })
  await open()
  await enter.click()
  await button('工作簿记录').click()
  await dialog.getByText(names[1] + ' · ' + digest(books[1]).slice(0, 12)).waitFor()
  await button('核对两版').click()
  await compare()
  assert.deepEqual(calls.map(c => c.action), ['workbook.import', 'workbook.list', 'workbook.get'])
  await button('另存候选 2').click()
  const occupied = '导出/已有.xlsx'
  writeFileSync(join(root, occupied), books[0])
  await output.fill(occupied)
  await save.click()
  await dialog.getByRole('alert').waitFor()
  assert.deepEqual(readFileSync(join(root, occupied)), books[0])
  await output.fill('导出\\西区.xlsx')
  dropReceipt = true
  await save.click()
  await dialog.getByText('测试中断另存回执').waitFor()
  const sent = calls.at(-1).input
  assert.ok(sent.requestId && sent.confirmed)
  assert.equal(sent.version, digest(books[2]))
  assert.equal(sent.path, '导出/西区.xlsx')
  assert.deepEqual(readFileSync(join(root, sent.path)), books[2])
  const saved = statSync(join(root, sent.path), { bigint:true })
  await save.click()
  await dialog.getByText('已另存 导出/西区.xlsx').waitFor()
  assert.deepEqual(calls.at(-1).input, sent)
  assert.equal(statSync(join(root, sent.path), { bigint:true }).ino, saved.ino)
  await button('另存候选 1').click()
  await output.fill('导出/东区.xlsx')
  await save.click()
  await dialog.getByText('已另存 导出/东区.xlsx').waitFor()
  assert.deepEqual(readFileSync(join(root, '导出/东区.xlsx')), books[1])
  assert.deepEqual(readFileSync(original), books[0])
  const after = statSync(original, { bigint:true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
  await fit()
  await button('另存候选 1').click()
  await output.fill('导出/暂停.xlsx')
  const count = calls.length
  await invoke('control.pause', { conversationId })
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await dialog.waitFor({ state:'detached' })
  assert.equal(await enter.count(), 0)
  assert.equal(calls.length, count)
  assert.ok(!readdirSync(join(root, '导出')).includes('暂停.xlsx'))
  await invoke('logout')
  await invoke('register', { username:'独立空账号', password:randomUUID() })
  await open()
  assert.equal(await enter.count(), 0)
  assert.deepEqual(errors, [])
})
