'use strict'

const { isAbsolute, join } = require('node:path')
const { randomUUID } = require('node:crypto')

function sameHost(value, origin) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && url.origin === origin && !url.username && !url.password
  } catch { return false }
}

function isPage(value, origin) {
  return sameHost(value, origin) && new URL(value).pathname === '/'
}

function localBlob(value, origin) {
  return typeof value === 'string' && value.startsWith('blob:' + origin + '/')
}

function requestPolicy(details, origin, secret) {
  if (localBlob(details.url, origin) || /^data:image\//i.test(details.url)) return {}
  if (!sameHost(details.url, origin) || !['GET', 'HEAD', 'POST'].includes(details.method)) {
    return { cancel: true }
  }
  if (details.resourceType === 'subFrame' ||
    (details.resourceType === 'mainFrame' && !isPage(details.url, origin))) {
    return { cancel: true }
  }
  if (details.method === 'POST' && new URL(details.url).pathname !== '/api') return { cancel: true }
  const headers = { ...details.requestHeaders }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'x-maxfo-secret') delete headers[key]
  }
  headers['X-Maxfo-Secret'] = secret
  return { requestHeaders: headers }
}

function secureSession(session, origin, secret) {
  session.setPermissionCheckHandler(() => false)
  session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  session.setDevicePermissionHandler(() => false)
  session.webRequest.onBeforeRequest((request, done) => {
    const allowed = sameHost(request.url, origin) || localBlob(request.url, origin) || /^data:image\//i.test(request.url)
    done({ cancel: !allowed })
  })
  session.webRequest.onBeforeSendHeaders((request, done) => done(requestPolicy(request, origin, secret)))
  session.on('will-download', (event, item) => {
    if (!localBlob(item.getURL(), origin)) return event.preventDefault()
    // Chromium sanitizes the file name. Never set a download path or open the file automatically.
    item.setSaveDialogOptions({ title: '另存文件', properties: ['showOverwriteConfirmation'] })
  })
}

function preferences(local) {
  return {
    preload: join(__dirname, 'preload.cjs'), session: local,
    sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
    webSecurity: true, allowRunningInsecureContent: false, spellcheck: false,
    navigateOnDragDrop: false, devTools: false,
  }
}

function secureWindow(win) {
  const contents = win.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(name, event => event.preventDefault())
  }
}

function checkSender(win, event, origin) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents || !event.senderFrame ||
      event.senderFrame !== win.webContents.mainFrame || !isPage(event.senderFrame.url, origin)) {
    throw new Error('当前窗口未获授权')
  }
}

function prepareQuit(win, ipcMain, origin, timeout = 8000) {
  if (!win || win.isDestroyed()) return Promise.resolve(true)
  return new Promise(resolve => {
    const id = randomUUID()
    const timer = setTimeout(() => finish(false), timeout)
    function finish(ok) {
      clearTimeout(timer)
      ipcMain.off('desktop:quit-ready', received)
      resolve(ok)
    }
    function received(event, token, ok) {
      try { checkSender(win, event, origin) } catch { return }
      if (id === token) finish(ok === true)
    }
    ipcMain.on('desktop:quit-ready', received)
    try { win.webContents.send('desktop:prepare-quit', id) }
    catch { finish(false) }
  })
}

function bindBridge({ app, ipcMain, dialog, win, origin, hide, quit, badge, layout, servers, startupName = 'MaxFoAIchat' }) {
  const names = []
  function bind(name, fn, argc = 0) {
    const channel = 'desktop:' + name
    ipcMain.handle(channel, async (event, ...args) => {
      checkSender(win, event, origin)
      if (args.length !== argc) throw new Error('请求参数无效')
      return fn(event, ...args)
    })
    names.push(channel)
  }
  let choosing = false
  async function pick(event, folder) {
    if (choosing || !win.isFocused()) return null
    choosing = true
    try {
      const result = await dialog.showOpenDialog(win, {
        title: folder ? '选择本机工作目录' : '选择本机文件',
        properties: [folder ? 'openDirectory' : 'openFile', 'dontAddToRecent'],
      })
      checkSender(win, event, origin)
      if (result.canceled || result.filePaths.length !== 1) return null
      const path = result.filePaths[0]
      if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw new Error('请使用本机路径')
      return path
    } finally { choosing = false }
  }
  const supportedAutostart = ['win32', 'darwin'].includes(process.platform)
  const autostart = process.platform === 'darwin'
    ? { openAsHidden: true, args: ['--background'] }
    : { path: process.execPath, args: ['--background'] }
  function isEnabled() {
    if (!supportedAutostart || !app.isPackaged) return false
    return Boolean(app.getLoginItemSettings(process.platform === 'darwin' ? undefined : autostart).openAtLogin)
  }
  bind('choose-folder', event => pick(event, true))
  bind('choose-file', event => pick(event, false))
  bind('auto-start', isEnabled)
  bind('servers', () => servers?.list() ?? null)
  bind('switch-server', async (_event, address) => {
    if (!servers || typeof address !== 'string' || address.length > 300) throw new Error('服务器地址无效')
    try { return await servers.switchServer(address) }
    catch { return { error: '未能保存服务器地址，请检查本机写入权限和剩余空间。' } }
  }, 1)
  bind('forget-server', (_event, address) => {
    if (!servers || typeof address !== 'string' || address.length > 300) throw new Error('服务器地址无效')
    try { return servers.forget(address) } catch { throw new Error('未能移除服务器地址') }
  }, 1)
  bind('workspace', (_event, active) => {
    if (typeof active !== 'boolean') throw new Error('窗口状态无效')
    layout?.(active)
  }, 1)
  bind('badge', (_event, unread, pending, enabled) => {
    if (![unread, pending].every(n => Number.isSafeInteger(n) && n >= 0) || typeof enabled !== 'boolean') {
      throw new Error('通知参数无效')
    }
    badge?.(unread, pending, enabled)
  }, 3)
  bind('set-auto-start', (_event, enabled) => {
    if (typeof enabled !== 'boolean') throw new Error('请确认开机启动设置')
    if (!app.isPackaged || !supportedAutostart) throw new Error('安装桌面客户端后可设置开机启动')
    const settings = process.platform === 'darwin'
      ? { ...autostart, openAtLogin: enabled }
      : { ...autostart, name: startupName, openAtLogin: enabled }
    app.setLoginItemSettings(settings)
    return isEnabled()
  }, 1)
  bind('hide', () => hide())
  bind('quit', () => { setImmediate(quit) })
  return () => { for (const channel of names) ipcMain.removeHandler(channel) }
}

module.exports = { requestPolicy, isPage, secureSession, preferences, secureWindow, checkSender, bindBridge, prepareQuit }
