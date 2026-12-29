// Run with Node after building dist. The two Electron launches share only a disposable
// installation. No live server, system credentials, tray, notifications or visible windows.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '../..')
const prefix = 'maxfo-session-check-'

export function sessionEnvironment(profile, source = process.env) {
  const env = {}
  for (const [name, value] of Object.entries(source)) {
    if (/^(SYSTEMROOT|WINDIR|SYSTEMDRIVE|PATH|PATHEXT|LANG)$/i.test(name)) env[name] = value
  }
  for (const key of ['TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) env[key] = profile
  return env
}

export function verifySession() {
  if (!['win32', 'darwin'].includes(process.platform)) throw new Error('此检查面向 Windows 或 macOS 桌面')
  if (!existsSync(join(root, 'dist/index.html'))) throw new Error('请先运行 npm run build')
  // Store sandbox temp directories can exceed SQLite's Windows path limit.
  let base = realpathSync.native(tmpdir())
  if (base.length > 100) {
    base = join(root, '.cache')
    mkdirSync(base, { recursive: true })
    assert.equal(realpathSync.native(base), base)
  }
  const profile = mkdtempSync(join(base, prefix))
  try {
    const env = {
      ...sessionEnvironment(profile),
      npm_node_execpath: process.execPath,
      MAXFO_CHECK_KEY: randomBytes(32).toString('base64'),
      MAXFO_CHECK_PASSWORD: randomUUID(),
    }
    for (const phase of ['create', 'reopen']) {
      const run = spawnSync(require('electron'), [
        '--disable-error-dialogs', '--user-data-dir=' + join(profile, 'chromium'), import.meta.filename,
      ], {
        env: { ...env, MAXFO_CHECK_PHASE: phase }, windowsHide: true, stdio: 'inherit', timeout: 120000,
      })
      if (run.error) throw run.error
      assert.equal(run.status, 0, '离屏会话检查失败 ' + phase)
    }
  } finally {
    const target = realpathSync(profile)
    assert.ok(target === profile && dirname(target) === base && basename(target).startsWith(prefix))
    rmSync(target, { recursive: true, maxRetries: 8 })
  }
}

// Executed in the real, sandboxed page. Only public UI controls and the current
// window's own state are used. Never return credentials, recovery codes or page dumps.
async function renderer(step, password) {
  const user = '临时甲'
  const agent = '离屏校对员'
  const prompt = '统计字数：桌面联调'
  const draft = '下次继续的草稿'
  const editor = 'textarea[aria-label="输入消息"]'
  const get = selector => document.querySelector(selector)
  async function wait(label, check) {
    const deadline = Date.now() + 25000
    while (Date.now() < deadline) {
      const value = check()
      if (value) return value
      const issue = get('.auth-form .m-error, .toast.error, .mf-warning[role=alert], dialog .m-error')
      if (issue) throw new Error(label + ' ' + issue.textContent.trim().slice(0, 100))
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    throw new Error('等待超时 ' + label)
  }
  async function click(name, scope = '') {
    const button = await wait(scope + ' ' + name, () => [...document.querySelectorAll(scope + ' button:enabled')]
      .find(b => (b.getAttribute('aria-label') || b.textContent.trim()) === name && b.getClientRects().length))
    button.click()
  }
  async function fill(selector, value) {
    const input = await wait(selector, () => get(selector + ':enabled'))
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  async function auth(name, pass, register) {
    if (register) await click('注册账号')
    await fill('[name=username]', name)
    await fill('[name=password]', pass)
    await click(register ? '注册并登录' : '登录')
    if (register) await click('进入协作台', 'dialog[open]')
    await wait('账号切换', () => get('nav .self')?.title === name && !get('dialog[open]'))
  }
  async function clean(name) {
    const response = await fetch('/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'state', input: {} }),
    })
    const { data } = await response.json()
    const values = [...document.querySelectorAll('input,textarea')].map(input => input.value)
    const snapshot = JSON.stringify([data, document.body.textContent, values, localStorage, sessionStorage])
    if (!response.ok || data.mode !== 'embedded' || data.session?.username !== name || data.activeId ||
        data.messages.length || data.conversations.length || [user, agent, prompt, draft].some(v => snapshot.includes(v))) {
      throw new Error('登录页或新账号仍能访问旧会话')
    }
  }
  if (step === 'create' || step === 'reopen' || step === 'return') {
    await wait('全新登录页', () => get('[name=username]') && get('[name=password]'))
    await clean()
    await auth(user, password, step === 'create')
    if (step === 'create') {
      await click('新建')
      await click('创建智能体', '.menu')
      await fill('input[placeholder="为智能体取个名字"]', agent)
      await fill('input[placeholder="例如，产品分析师"]', '校对')
      await click('创建', 'dialog[open]')
      await fill(editor, prompt)
      await click('发送')
      await wait('已发送', () => get(editor)?.value === '' && get('article.mine')?.textContent.includes(prompt))
      window.dispatchEvent(new Event('online'))
    } else if (step === 'return') {
      const previous = await wait('切回原账号的会话', () => [...document.querySelectorAll('.list .item')]
        .find(row => row.textContent.includes(agent)))
      previous.click()
    }
    await wait('会话及本机工具回复', () => get('.heading h2')?.textContent.includes(agent) &&
      get('article.mine')?.textContent.includes(prompt) && get('article:not(.mine)')?.textContent.includes('4 个字符'))
    if (step !== 'create' && get(editor)?.value !== draft) throw new Error('退出前的草稿未恢复')
  } else if (step === 'draft') {
    // Request quit in the same turn as editing, before the 420 ms autosave.
    await fill(editor, draft)
    await window.maxfoDesktop.quit()
  } else if (step === 'logout') {
    await click('设置', 'nav.rail')
    await click('账号与设备', '.mf-side')
    await click('退出登录', '.mf-settings')
    await click('退出登录', 'dialog[open]')
    await wait('已注销', () => get('[name=username]') && !get('.workspace'))
    await clean()
  } else if (step === 'switch') {
    await auth('临时乙', crypto.randomUUID(), true)
    await clean('临时乙')
    await click('通讯录')
    await click('添加好友', '.contacts aside')
    await fill('input[placeholder="输入完整账号"]', user)
    await click('搜索', 'dialog[open]')
    await wait('核对精确账号', () => get('dialog[open] .person strong')?.textContent === user)
    await click('发送申请', 'dialog[open]')
    await wait('发出本机好友申请', () => !get('dialog[open]') && get('.request')?.textContent.includes(user))
  } else if (step === 'receive') {
    window.dispatchEvent(new Event('online'))
    await wait('真实未读消息', () => get('button[aria-label="真人"]')?.getAttribute('aria-description') === '1 条未读')
    await click('最近')
    await wait('消息正文', () => get('article:not(.mine)')?.textContent.includes('仅限收件人'))
  } else if (step === 'mute' || step === 'unmute') {
    if (step === 'mute') {
      await wait('托盘待办入口', () => get('dialog[open] h2')?.textContent === '待我处理')
      await click('关闭', 'dialog[open]')
      await click('设置', 'nav.rail')
      await click('通用设置', '.mf-side')
    }
    const toggle = await wait('消息通知', () => get('input[aria-label="消息通知"]'))
    if (toggle.checked !== (step === 'mute')) throw new Error('通知开关状态异常')
    toggle.click()
    await click('保存设置')
    await wait('通知设置已保存', () => get('.mf-save .primary')?.disabled &&
      get('.mf-save .primary')?.textContent.trim() === '保存设置')
  } else throw new Error('未知离屏检查')
}

// A second, independent loopback client accepts the invitation and sends a real
// direct message. Never synthesize a badge event in the page or the main process.
async function sendMessage(origin, secret, password) {
  const headers = { 'X-Maxfo-Secret': secret }
  const page = await fetch(origin + '/', { headers, redirect: 'error' })
  assert.equal(page.status, 200)
  const cookie = page.headers.get('set-cookie').split(';')[0]
  await page.body.cancel()
  async function call(action, input) {
    const response = await fetch(origin + '/api', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { ...headers, Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input }),
    })
    assert.equal(response.status, 200, '本机发送端失败 ' + action)
    return (await response.json()).data
  }
  const data = await call('login', { username: '临时甲', password })
  const request = data.requests.find(r => r.from.username === '临时乙' && r.status === 'pending')
  assert.ok(request)
  await call('friend.respond', { requestId: request.id, accept: true })
  const chat = await call('create', { kind: 'direct', memberIds: [request.from.accountId], requestId: randomUUID() })
  await call('send', { conversationId: chat.activeId, text: '仅限收件人', requestId: randomUUID() })
  await call('logout', {})
}

async function checkWindow({ app, BrowserWindow, ipcMain, session }, profile, phase, key, password) {
  const { launchHost } = require('../../desktop/host.cjs')
  const { notices } = require('../../desktop/notifications.cjs')
  const { bindBridge, preferences, secureSession, secureWindow, prepareQuit } = require('../../desktop/policy.cjs')
  const service = launchHost({ root, home: join(profile, 'data'), key })
  let win, detach
  try {
    const { origin, secret } = await service.ready
    const local = session.fromPartition('maxfo-session-check', { cache: false })
    await local.setProxy({ mode: 'direct' })
    secureSession(local, origin, secret)
    win = new BrowserWindow({
      show: false, focusable: false, width: 1280, height: 840,
      webPreferences: { ...preferences(local), offscreen: true },
    })
    secureWindow(win)
    let tip, hidden = false, requested = false
    const alerts = []
    const tray = {
      isDestroyed: () => false, setToolTip(value) { tip = value },
      displayBalloon(value) { alerts.push(value) }, removeBalloon() { alerts.length = 0 },
    }
    const notifications = notices(() => tray, () => win)
    detach = bindBridge({
      app, win, ipcMain, origin, badge: notifications.update,
      hide() { hidden = true }, quit() { requested = true },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    })
    await win.loadURL(origin + '/')
    const run = step => win.webContents.executeJavaScript(
      '(' + renderer.toString() + ')(...' + JSON.stringify([step, step === phase || step === 'return' ? password : null]) + ')')
    await run(phase)
    assert.equal(win.isVisible(), false)
    await win.webContents.executeJavaScript('window.maxfoDesktop.hideToTray()')
    assert.ok(hidden && await service.probe())
    if (phase === 'create') {
      // A rejection must keep this same window usable for a clean retry.
      await win.webContents.executeJavaScript(`{
        const off = window.maxfoDesktop.onBeforeQuit(() => { off(); throw Error('模拟草稿保存失败') })
      }`)
      assert.equal(await prepareQuit(win, ipcMain, origin), false)
      await run('draft')
    } else {
      const title = 'MaxFoAIchat · 协作台'
      await run('logout')
      assert.equal(tip, title)
      await run('switch')
      assert.equal(tip, title)
      await sendMessage(origin, secret, password)
      await run('receive')
      assert.equal(tip, title + ' · 1 条未读 · 0 项待办')
      assert.deepEqual(alerts, [{ title, content: '有新消息或待办，点击查看协作台。', noSound: true }])
      win.webContents.send('desktop:pending')
      await run('mute')
      assert.equal(tip, title)
      assert.equal(alerts.length, 0)
      await run('unmute')
      assert.equal(tip, title + ' · 1 条未读 · 0 项待办')
      assert.equal(alerts.length, 0, '重新打开通知时不应为旧消息重复弹出提醒')
      await run('logout')
      assert.equal(tip, title, '有未读消息时退出账号必须清空托盘')
      await run('return')
      await win.webContents.executeJavaScript('window.maxfoDesktop.quit()')
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(requested, true)
    assert.equal(await prepareQuit(win, ipcMain, origin), true)
    assert.equal(ipcMain.listenerCount('desktop:quit-ready'), 0)
    assert.equal(win.isVisible(), false)
  } finally {
    detach?.()
    if (win && !win.isDestroyed()) win.destroy()
    assert.equal((await service.close()).code, 0, '本机服务未正常退出')
  }
}

if (process.versions.electron) {
  const electron = require('electron')
  const { app } = electron
  const { USERPROFILE: profile, MAXFO_CHECK_PHASE: phase, MAXFO_CHECK_KEY: key, MAXFO_CHECK_PASSWORD: password } = process.env
  delete process.env.MAXFO_CHECK_KEY
  delete process.env.MAXFO_CHECK_PASSWORD
  assert.ok(profile && basename(profile).startsWith(prefix) && profile === realpathSync(tmpdir()))
  assert.ok(key && password && ['create', 'reopen'].includes(phase))
  app.enableSandbox()
  app.disableHardwareAcceleration()
  app.setPath('userData', join(profile, 'chromium'))
  app.setPath('sessionData', join(profile, 'chromium'))
  app.on('window-all-closed', () => {})
  app.whenReady().then(() => checkWindow(electron, profile, phase, key, password)).then(() => {
    console.log(phase === 'create' ? '离屏注册、会话、工具回复、保存失败重试和退出通过' :
      '冷启动重登、会话与草稿恢复、切号隔离、消息提醒、待办、静音和退出通过')
    app.exit(0)
  }).catch(error => {
    console.error(error.message)
    app.exit(1)
  })
} else if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  verifySession()
}
