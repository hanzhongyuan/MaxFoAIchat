import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { handleAuth } from '../src/cloud/auth/index.ts'
import { listenMaintenance } from '../src/cloud/maintenance/http.ts'
import { isPaused } from '../src/cloud/server/maintenance.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  if (executablePath) return chromium.launch({ executablePath, headless: true })
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({ channel, headless: true }) }
    catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors, '请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const waitText = (page, value) => page.getByText(value, { exact: true }).first().waitFor()
async function noOverflow(page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  assert.ok(width <= 1, 'The maintenance page scrolls horizontally')
}

test('maintenance UI moves a snapshot between servers, checks it and preserves existing data', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maxfo-maint-ui-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const failures = []
  const browser = await launch()
  const context = await browser.newContext({ viewport: {width: 1280, height: 830}, locale: 'zh-CN', acceptDownloads: true })
  const servers = []
  t.after(async () => { await browser.close(); await Promise.all(servers.map(s => s.close())) })
  const source = {root: join(dir, 'source'), backupDir: join(dir, 'backups')}
  const target = {root: join(dir, 'target'), backupDir: join(dir, 'uploads')}
  const passphrase = randomUUID()
  const database = join(source.root, 'cloud.sqlite')
  const db = new SqliteStore(database)
  const credentials = { username:'迁机测试', deviceId:randomUUID(), password: randomUUID() }
  const user = await handleAuth(db, 'auth.register', credentials)
  db.close()
  async function show(config) {
    const server = await listenMaintenance(config, {port:0})
    servers.push(server)
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => failures.push(error.message))
    page.on('console', log => {
      if (log.type() === 'error' && !/favicon/.test(log.text())) failures.push(log.text())
    })
    await page.goto(server.link)
    await page.locator('#choose:enabled').waitFor()
    assert.equal(page.url(), server.url + '/')
    return page
  }
  async function capture(page, name) {
    await noOverflow(page)
    if (process.env.MAXFO_MAINTENANCE_SCREENSHOTS !== '1') return
    const out = join('artifacts','cloud-maintenance')
    await mkdir(out, {recursive:true})
    await page.screenshot({ path:join(out, name + '.png'), fullPage:true, animations:'disabled' })
  }
  const old = await show(source)
  await capture(old, 'desktop')
  await button(old, '迁机指南').click()
  await button(old, '知道了').click()
  await old.locator('.toggle').click()
  await button(old, '一键备份').click()
  await old.locator('#password').fill(passphrase)
  await old.locator('#again').fill(passphrase + 'x')
  await button(old, '停写并备份').click()
  await waitText(old, '两次输入的备份口令不一致。')
  await old.locator('#again').fill(passphrase)
  const ack = old.waitForResponse(r => r.url().endsWith('/api/backup'))
  await button(old, '停写并备份').click()
  assert.equal((await ack).status(), 202)
  await old.reload()
  await waitText(old, '备份完成，已通过校验')
  assert.equal(isPaused(source.root), true)
  assert.equal(await button(old, '一键备份').isDisabled(), true)
  assert.ok(!(await old.evaluate(() => JSON.stringify([sessionStorage,localStorage]))).includes(passphrase))
  await capture(old, 'migration')
  const [download] = await Promise.all([old.waitForEvent('download'), button(old, '下载备份包').click()])
  const file = join(dir, 'download.maxfo')
  await download.saveAs(file)
  assert.deepEqual(await readFile(file), await readFile(join(source.backupDir,download.suggestedFilename())))
  await old.setViewportSize({ width:375, height:720 })
  await capture(old, 'mobile')

  const newer = await show(target)
  await waitText(newer, '空库待恢复')
  await newer.locator('#file').setInputFiles(file)
  await waitText(newer, '校验并准备恢复')
  await newer.locator('#password').fill(randomUUID())
  await button(newer, '先校验').click()
  await waitText(newer, '口令不正确或备份包损坏。请核对口令和文件。')
  await button(newer, '恢复').click()
  await newer.locator('#password').fill(passphrase)
  await button(newer, '先校验').click()
  await waitText(newer, '确认恢复到本机')
  assert.equal(await newer.locator('dd').last().textContent(),await old.locator('#digest').textContent())
  await capture(newer, 'confirm')
  await button(newer, '确认恢复').click()
  await waitText(newer, '恢复完成，数据核对通过')
  assert.equal(await button(newer, '恢复').isDisabled(), true)
  const restored = new SqliteStore(join(target.root, 'cloud.sqlite'))
  try {
    const login = await handleAuth(restored, 'auth.login', { ...credentials, deviceSecret: user.deviceSecret })
    assert.equal(login.accountId, user.accountId)
    assert.equal(login.trusted, true)
  } finally { restored.close() }
  await capture(newer, 'restored')
  await button(newer, '一键备份').click()
  await button(newer, '生成强口令').click()
  await button(newer, '开始备份').click()
  await waitText(newer, '请先保存生成的口令并勾选确认。')
  await button(newer, '取消').click()
  assert.equal(await newer.locator('#password').inputValue(), '')
  assert.equal(isPaused(source.root),true)
  assert.deepEqual(failures,[])
})
