/** node --test ui/patches/patches.test.mjs · real loopback host, temporary browser and work directory */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { chromium } from 'playwright-core'
import { openApp } from '../../src/host/main.ts'
import { asGrant, asReview, coversFile, editorText, location, preparePatch, replacementDirectoryError, selectPatch } from './index.ts'

test('选区还原 BOM、混合换行、重复文字和 UTF-16 字符边界', () => {
  const raw = '\uFEFF甲\r\n乙\n🚢甲\r\n末尾'
  assert.equal(editorText(raw), '甲\n乙\n🚢甲\n末尾')
  assert.deepEqual(selectPatch(raw, 0, 0), { start:1, end:1, before:'', replacement:'' })
  assert.throws(() => selectPatch(raw, 5, 6))
  const selection = selectPatch(raw, 6, 9)
  assert.equal(location(raw, selection.start), '第 3 行，第 2 列')
  assert.deepEqual(preparePatch(raw, { ...selection, replacement:'丁\n新' }),
    { start:8, end:12, before:'甲\r\n末', replacement:'丁\r\n新' })
  const all = selectPatch(raw, 0, editorText(raw).length)
  assert.equal(preparePatch(raw, { ...all, replacement:'A\nB\nC\nD' }).replacement, 'A\r\nB\nC\r\nD')
})

test('候选与基线不匹配、缺失独立稿或交付回执时不可继续', () => {
  const record = {
    path:'报告.md', id:'1', version:'v2', baseVersion:'v1', status:'review', baseText:'甲乙', text:'丙丁',
    patches:[{ start:0, end:1, before:'甲', replacement:'丙' }, { start:1, end:2, before:'乙', replacement:'丁' }],
  }
  const expected = { id:'1', version:'v2', path:'报告.md' }
  assert.equal(asReview(record, expected), record)
  assert.throws(() => asReview(record, { ...expected, version:'v3' }))
  assert.throws(() => asReview(record, { ...expected, baseVersion:'v4' }))
  assert.throws(() => asReview({ ...record, baseText:'甲甲' }, expected))
  assert.throws(() => asReview({ ...record, text:'丙丁，另有未列出的改动' }, expected))
  assert.throws(() => asReview({ ...record, status:'approved' }, expected))
  assert.throws(() => asReview({ ...record, status:'conflict' }, expected))
  assert.throws(() => asReview({ ...record, status:'conflict', variants:[{text:'丙丁'}, {text:'甲丁'}] }, expected))
  assert.throws(() => asReview({ ...record, status:'delivered' }, expected))
  const receipt = { ...record, status:'delivered', deliveryId:'done', grantId:'scope' }
  assert.equal(asReview(receipt, { ...expected, grantId:'scope' }), receipt)
  assert.throws(() => asReview(receipt, { ...expected, grantId:'other' }))
  assert.throws(() => asReview({ ...record, status:'pending' }, { ...expected, grantId:'scope' }))
  assert.throws(() => asReview({ ...record, grantId:'scope' }, expected))
  const fallback = { ...record, status:'accepted', evidence:'已核对' }
  assert.equal(asReview(fallback, { ...expected, grantId:'scope' }), fallback)
  assert.throws(() => asReview({ ...fallback, status:'approved' }, { ...expected, grantId:'scope' }))
})

test('P09 · 仅匹配本次查询到的替换授权、直属文件和指定扩展名', () => {
  const grant = { id:'scope', operation:'replace', directory:'报告/年度', type:'md', available:true }
  assert.equal(asGrant(null), null)
  for (const directory of ['', '.', ' ', '..', '/', 'D:\\报告', '报告//年度', '报告/../年度', '报告.lnk']) {
    assert.ok(replacementDirectoryError(directory))
    assert.throws(() => asGrant({ ...grant, directory }))
  }
  for (const change of [{ operation:'create' }, { type:'xlsx' }, { id:'' }, { available:1 }]) {
    assert.throws(() => asGrant({ ...grant, ...change }))
  }
  assert.equal(coversFile(asGrant(grant), '报告/年度/复核.MD'), true)
  assert.equal(coversFile(null, '报告/年度/复核.md'), false)
  assert.equal(coversFile({ ...grant, operation:'create' }, '报告/年度/复核.md'), false)
  assert.equal(coversFile({ ...grant, available:false }, '报告/年度/复核.md'), false)
  for (const path of ['复核.md','报告/年度/.md','报告/年度/复核.txt','报告/年度/旧/复核.md','报告/年度末/复核.md']) {
    assert.equal(coversFile(grant, path), false)
  }
})

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath:process.env.MAXFO_TEST_BROWSER, headless:true })
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({ channel, headless:true }) } catch (e) { failures.push(e) }
  }
  throw new AggregateError(failures, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const webRoot = join(dir.path, 'web')
  let service, browser
  dir.defer(async () => {
    await browser?.close()
    await service?.close()
  })
  await build({ configFile:false, root:resolve(import.meta.dirname, '..'), plugins:[vue()], base:'./',
    logLevel:'error', build:{ target:'es2023', outDir:webRoot, emptyOutDir:false } })
  service = await openApp({ home:join(dir.path, 'test-home'), webRoot })
  browser = await launch()
  const page = await browser.newPage({ viewport:{ width:1130, height:820 }, locale:'zh-CN' })
  page.setDefaultTimeout(12_000)
  const errors = [], calls = []
  let dropReceipt
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== service.url) {
      errors.push('意外的站外请求')
      return route.abort()
    }
    if (url.pathname === '/api') {
      const { action, input } = route.request().postDataJSON()
      if (action.startsWith('patch.') || action === 'settings.save') calls.push({ action, input })
      if (dropReceipt && action === dropReceipt) {
        dropReceipt = undefined
        const response = await route.fetch()
        assert.equal((await response.json()).result.status, 'delivered')
        return route.fulfill({ status:503, contentType:'application/json', body:'{"error":"测试中断提交响应"}' })
      }
    }
    return route.continue()
  })
  await page.goto(service.url)
  const call = (action, input) => page.evaluate(async body =>
    (await fetch('/api', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(body) })).json(),
  { action, input })
  const invoke = async (action, input) => {
    const reply = await call(action, { requestId:randomUUID(), ...input })
    assert.ok(reply.data, reply.error)
    return reply.data
  }
  await invoke('register', { username:'临时稿件复核', password:randomUUID() })
  const created = await invoke('agent.create', { name:'整理员', role:'写作' })
  const assigneeId = created.agents[0].id
  const project = await invoke('create', { kind:'project', title:'年报校订', goal:'核对销售与利润', agentIds:[assigneeId] })
  const conversationId = project.activeId
  const data = await invoke('project.plan', { conversationId, steps:[{ title:'校对年报', assigneeId }] })
  assert.equal(dirname(dirname(realpathSync(data.settings.workspace))), realpathSync(join(dir.path, 'test-home')))
  const target = join(data.settings.workspace, '报告', '年报.md')
  mkdirSync(dirname(target))
  const original = '\uFEFF一季度 100\r\n二季度 100\r\n利润 10%\r\n'
  writeFileSync(target, original)
  const contents = () => readFileSync(target, 'utf8')
  const panel = page.locator('.patch-panel')
  const button = (name, root = panel) => root.getByRole('button', { name, exact:true })
  const click = (name, root) => button(name, root).click()
  const see = text => panel.getByText(text, { exact:true }).first().waitFor()
  const fit = async () => assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  const open = async () => {
    const count = calls.length
    await page.reload()
    await click('设置', page)
    await click('通用设置', page)
    await panel.locator('> summary').click()
    assert.equal(calls.length, count)
  }
  const area = panel.getByLabel('文件原稿')
  const edit = async (index, from, to) => {
    await area.evaluate((node, needle) => {
      const begin = node.value.lastIndexOf(needle)
      if (begin < 0) throw new Error('原文不存在')
      node.focus()
      node.setSelectionRange(begin, begin + needle.length)
    }, from)
    await click('添加修改')
    const editor = panel.getByLabel('替换文本 ' + index)
    assert.equal(await editor.inputValue(), from)
    await editor.fill(to)
  }
  return { dir, page, errors, calls, call, invoke, assigneeId, conversationId, workspace:data.settings.workspace,
    target, original, contents, panel, button, click, see, fit, open, area, edit, loseReceipt(action) { dropReceipt = action } }
}

test('P09 · 原稿变更后重验、明确授权、回执丢失后回看和重叠稿独立保留', { timeout:180_000 }, async t => {
  const { dir, page, errors, calls, call, invoke, assigneeId, conversationId, target, original,
    contents, panel, button, click, see, fit, open, area, edit, loseReceipt } = await setup(t)
  const merge = async () => {
    await edit(1, '100', '120')
    assert.ok(await button('合并为候选稿').isDisabled())
    await edit(2, '利润 10%', '利润 12%\n已核对')
    await click('合并为候选稿')
    await see('待验收')
    assert.equal(await button('正式提交').count(), 0)
    assert.ok(await button('验收通过').isDisabled())
    assert.equal(await panel.locator('article').count(), 2)
  }
  const accept = async () => {
    await panel.getByLabel('验收依据').fill('已逐行核对销售额、利润率和附注')
    await click('验收通过')
    await see('已验收，待授权')
    assert.equal(await button('正式提交').count(), 0)
    await click('授权本次替换')
    await see('已授权，待提交')
  }
  const confirm = async cancel => {
    await click('正式提交')
    const sheet = panel.getByRole('dialog')
    await sheet.getByText('报告/年报.md', { exact:true }).waitFor()
    assert.ok(await button('确认替换原文件', sheet).isDisabled())
    await sheet.getByRole('checkbox').check()
    await click(cancel ? '取消' : '确认替换原文件', sheet)
    await sheet.waitFor({ state:'hidden' })
  }

  await open()
  const path = panel.getByLabel('工作区相对路径')
  await page.getByLabel('正式成果目录', { exact:true }).fill(join(dir.path, 'other'))
  await see('请先保存或还原上方的正式成果目录。')
  await click('还原', page)
  for (const file of ['../年报.md', 'D:\\报告\\年报.md', '整本.xlsx']) {
    await path.fill(file)
    assert.ok(await button('读取原稿').isDisabled())
  }
  await path.fill('报告\\年报.md')
  await path.press('Enter')
  await merge()
  const initial = calls.find(c => c.action === 'patch.merge').input
  assert.equal(initial.conversationId, conversationId)
  assert.equal(initial.patches[0].start, original.lastIndexOf('100'))
  assert.equal(initial.patches[1].replacement, '利润 12%\r\n已核对')
  assert.equal(contents(), original)
  const beforeAcceptance = (await call('patch.latest', { conversationId })).result
  const { id, version } = beforeAcceptance
  assert.match((await call('patch.commit', { conversationId, id, version })).error, /验收/)
  await accept()
  await confirm(true)
  assert.equal(contents(), original)
  const revised = '群主新增附注\r\n' + original.slice(1)
  writeFileSync(target, '\uFEFF' + revised)
  await confirm(false)
  await see('原稿已变化')
  assert.equal(contents(), '\uFEFF' + revised)
  assert.equal(await button('正式提交').count(), 0)
  await click('读取最新原稿')
  await area.waitFor()
  await see('对照上次修改')
  await page.setViewportSize({ width:390, height:760 })
  await fit()
  await merge()
  await fit()
  await accept()
  loseReceipt('patch.commit')
  await confirm(false)
  await see('请先刷新状态，核对上次操作结果。')
  assert.equal(await button('正式提交').count(), 0)
  await click('刷新状态')
  await see('已正式提交')
  await panel.getByText(/本机交付回执/).waitFor()
  const delivered = '\uFEFF群主新增附注\r\n一季度 100\r\n二季度 120\r\n利润 12%\r\n已核对\r\n'
  assert.equal(contents(), delivered)
  assert.equal(calls.filter(c => c.action === 'patch.commit').length, 3)
  await click('返回文件')
  await click('读取原稿')
  await edit(1, '120', '130')
  await edit(2, '120', '135')
  await click('合并为候选稿')
  await see('存在冲突')
  assert.equal(await button('验收通过').count(), 0)
  for (const [i, text] of ['130','135'].entries()) {
    await panel.getByText('查看第 ' + (i + 1) + ' 份独立稿').click()
    await panel.locator('.mf-preview').filter({ hasText:'二季度 ' + text }).waitFor()
  }
  await fit()
  await page.setViewportSize({ width:1130, height:820 })
  await open()
  await click('候选记录')
  const stale = panel.locator('.mf-line').filter({ hasText:'原稿已变化' })
  await click('查看差异', stale)
  await see('原稿已变化')
  assert.equal(await panel.locator('article').count(), 2)
  assert.equal(contents(), delivered)
  const other = await invoke('create', { kind:'project', title:'年报校订', goal:'核对另一年的年报', agentIds:[assigneeId] })
  await invoke('project.plan', { conversationId:other.activeId, steps:[{ title:'另一年', assigneeId }] })
  await open()
  const chooser = panel.getByLabel('所属项目或任务群')
  const options = await chooser.locator('option:not([disabled])').allTextContents()
  assert.equal(new Set(options).size, 2)
  await chooser.selectOption(conversationId)
  await click('候选记录')
  await stale.waitFor()
  await chooser.selectOption(other.activeId)
  assert.equal(await button('查看差异').count(), 0)
  await click('候选记录')
  await see('这个项目暂无候选记录。')
  assert.ok((await call('patch.get', { conversationId:other.activeId, id, version })).error)
  await invoke('logout')
  await invoke('register', { username:'临时隔离账号', password:randomUUID() })
  await open()
  await see('请先在本人担任群主的项目中派工，再回到这里合并文本。')
  assert.ok(await button('候选记录').isDisabled())
  assert.equal(await button('本群目录替换授权').count(), 0)
  assert.equal(await chooser.locator('option:not([disabled])').count(), 0)
  assert.equal(contents(), delivered)
  assert.equal(calls.some(c => c.action === 'settings.save'), false)
  assert.equal(calls.some(c => c.action === 'patch.accept' && 'grantId' in c.input), false)
  assert.deepEqual(errors, [])
})

test('P09 · 预授权需明确验收，原件变化后重验，失效转逐次批准，暂停时仍能撤销', { timeout:180_000 }, async t => {
  const { page, errors, calls, call, invoke, assigneeId, conversationId, workspace, target, original,
    contents, panel, button, click, see, fit, open, area, edit, loseReceipt } = await setup(t)
  const sheet = panel.getByRole('dialog', { name:'本群目录替换授权' })
  const manage = () => click('本群目录替换授权')
  const directory = sheet.getByLabel('正式成果目录下的子目录')
  const type = sheet.getByLabel('报告文件类型')
  const check = sheet.getByRole('checkbox')
  const submit = button('确认授权替换', sheet)
  const replace = button('验收并替换原文件')
  const evidence = panel.getByLabel('验收依据')
  const readGrant = async () => (await call('patch.grant', { conversationId })).result
  const authorize = async (extension, folder = '报告') => {
    await directory.fill(folder)
    await type.selectOption(extension)
    await check.check()
    await submit.click()
    await see('已授权本群在验收时替换指定文本。')
    const grant = await readGrant()
    assert.equal(grant.type, extension)
    assert.equal(grant.directory, folder.replaceAll('\\', '/'))
    assert.equal(grant.available, true)
    return grant.id
  }
  const merge = async path => {
    if (path) {
      await panel.getByLabel('工作区相对路径').fill(path)
      await click('读取原稿')
    }
    await area.waitFor()
    await edit(1, '100', '120')
    await edit(2, '利润 10%', '利润 12%')
    await click('合并为候选稿')
    await see('待验收')
    await panel.getByText('处理中…').waitFor({ state:'hidden' })
    assert.equal(await button('正式提交').count(), 0)
  }
  await open()
  await page.setViewportSize({ width:390, height:760 })
  await manage()
  for (const name of ['', '.', '../报告', 'D:\\报告']) {
    await directory.fill(name)
    assert.ok(await check.isDisabled())
    assert.ok(await submit.isDisabled())
  }
  await directory.fill('报告')
  await check.check()
  await type.selectOption('txt')
  assert.ok(!await check.isChecked())
  await check.check()
  await directory.fill('报告\\下级')
  assert.ok(await submit.isDisabled())
  assert.ok(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await click('取消', sheet)
  assert.equal(calls.some(c => c.action === 'patch.preauthorize'), false)
  await manage()
  await directory.fill('尚未建立的目录')
  await check.check()
  await submit.click()
  await sheet.getByRole('alert').waitFor()
  assert.ok(await submit.isDisabled())
  assert.equal(await readGrant(), null)
  const grantId = await authorize('md')
  const issued = calls.findLast(c => c.action === 'patch.preauthorize').input
  assert.ok(issued.requestId)
  assert.deepEqual(issued, { conversationId, requestId:issued.requestId, workspace, directory:'报告',
    type:'md', operation:'replace', confirmed:true })
  await open()
  await merge('报告/年报.md')
  assert.ok(await replace.isDisabled())
  await fit()
  const { id, version } = (await call('patch.latest', { conversationId })).result
  assert.match((await call('patch.commit', { conversationId, id, version })).error, /验收/)
  assert.equal(contents(), original)
  await evidence.fill('已核对年报')
  const revised = original + '群主补充说明\r\n'
  writeFileSync(target, revised)
  await replace.click()
  await see('原稿已变化')
  assert.equal(contents(), revised)
  assert.equal(await replace.count(), 0)
  await click('读取最新原稿')
  await merge()
  assert.equal(await evidence.inputValue(), '')
  assert.ok(await replace.isDisabled())
  await evidence.fill('已重验并保留群主补充说明')
  loseReceipt('patch.accept')
  await replace.click()
  await see('请先刷新状态，核对上次操作结果。')
  assert.equal(await replace.count(), 0)
  await click('刷新状态')
  await see('已正式提交')
  await panel.getByText(/本机交付回执（目录授权）/).waitFor()
  const delivered = revised.replace('二季度 100', '二季度 120').replace('利润 10%', '利润 12%')
  assert.equal(contents(), delivered)
  assert.equal((await call('patch.latest', { conversationId })).result.grantId, grantId)
  assert.deepEqual(calls.filter(c => c.action === 'patch.accept').map(c => c.input.grantId), [grantId, grantId])
  assert.equal(calls.filter(c => c.action === 'patch.commit').length, 1)
  await click('返回文件')

  const txt = join(workspace, '报告', '年报.txt')
  writeFileSync(txt, original)
  await merge('报告/年报.txt')
  assert.equal(await replace.count(), 0)
  await see('本稿无法使用目录授权，验收后需逐次批准。')
  await click('返回文件')
  const archive = join(workspace, '报告', '归档')
  mkdirSync(archive)
  writeFileSync(join(archive, '旧稿.md'), original)
  await merge('报告/归档/旧稿.md')
  assert.equal(await replace.count(), 0)
  await click('返回文件')
  const next = join(workspace, '报告', '摘要.md')
  writeFileSync(next, original)
  await merge('报告/摘要.md')
  await evidence.fill('本次采用逐次批准')
  await click('仅验收')
  await see('已验收，待授权')
  assert.equal('grantId' in calls.findLast(c => c.action === 'patch.accept').input, false)
  assert.equal(readFileSync(next, 'utf8'), original)
  await click('返回文件')

  // Revoke from another owner window while this candidate is still on screen.
  await merge('报告/摘要.md')
  await evidence.fill('已核对摘要')
  await invoke('patch.revoke', { conversationId, grantId })
  await replace.click()
  await see('请先刷新状态，核对上次操作结果。')
  await click('刷新状态')
  await button('验收通过').waitFor()
  assert.equal(await replace.count(), 0)
  assert.equal(await evidence.inputValue(), '已核对摘要')
  await click('验收通过')
  await see('已验收，待授权')
  assert.equal(readFileSync(next, 'utf8'), original)
  await click('返回文件')
  await manage()
  const txtGrantId = await authorize('txt', '报告\\归档')
  const textReport = join(archive, '年报.txt')
  writeFileSync(textReport, original)
  await merge('报告/归档/年报.txt')
  await evidence.fill('核对纯文本年报')
  await replace.click()
  await see('已正式提交')
  assert.equal(readFileSync(textReport, 'utf8'), delivered.replace('群主补充说明\r\n', ''))
  assert.equal(readFileSync(txt, 'utf8'), original)
  assert.equal(calls.findLast(c => c.action === 'patch.accept').input.grantId, txtGrantId)

  const other = await invoke('create', { kind:'project', title:'年报校订', goal:'另一年度', agentIds:[assigneeId] })
  await invoke('project.plan', { conversationId:other.activeId, steps:[{ title:'校对', assigneeId }] })
  await open()
  const chooser = panel.getByLabel('所属项目或任务群')
  await chooser.selectOption(other.activeId)
  await manage()
  await directory.waitFor()
  assert.equal(await button('撤销替换授权', sheet).count(), 0)
  await click('取消', sheet)
  await invoke('control.pause', { conversationId })
  await open()
  await chooser.selectOption(conversationId)
  assert.ok(await button('候选记录').isDisabled())
  renameSync(dirname(target), join(workspace, '原报告'))
  mkdirSync(archive, { recursive:true })
  await manage()
  await see('原目录不可用，已暂停按授权替换。你仍可撤销授权。')
  await click('撤销替换授权', sheet)
  await see('已撤销替换授权，恢复逐次批准。')
  assert.equal(await readGrant(), null)
  assert.equal(calls.findLast(c => c.action === 'patch.revoke').input.grantId, txtGrantId)
  assert.equal(calls.some(c => c.action === 'settings.save' || c.action === 'patch.approve'), false)
  assert.equal(readFileSync(join(workspace, '原报告', '年报.md'), 'utf8'), delivered)
  assert.deepEqual(errors, [])
})
