'use strict'

const {
  app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, screen, session, Tray,
} = require('electron')
const { join } = require('node:path')
const fs = require('node:fs')
const { checkVersion, launchHost, vaultKey } = require('./host.cjs')
const { deployment } = require('./deployment.cjs')
const { serverBook } = require('./servers.cjs')
const { initialBounds, switchLayout } = require('./window.cjs')
const { secureSession, preferences, secureWindow, bindBridge, prepareQuit } = require('./policy.cjs')
const { desktopIcons } = require('./icon.cjs')
const { notices } = require('./notifications.cjs')
const { readChannel, checkUpdate } = require('./updates.cjs')

app.enableSandbox()
app.setName('MaxFoAIchat')

const profile = join(process.env.LOCALAPPDATA || app.getPath('appData'), app.isPackaged ? 'MaxFoAIchat' : 'MaxFoAIchat-dev')
fs.mkdirSync(profile, { recursive: true, mode: 0o700 })
if (!fs.lstatSync(profile).isDirectory()) throw new Error('本地配置目录无效')
const installed = deployment(profile, app.isPackaged ? require('../package.json') : {}, process.env.MAXFO_CLOUD_URL)
const servers = serverBook(profile, installed)
const target = servers?.target ?? installed
if (target.fixed) process.env.MAXFO_CLOUD_URL = target.endpoint
if (target.profile !== profile) {
  fs.mkdirSync(target.profile, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(target.profile).isDirectory()) throw new Error('服务窗口配置目录无效')
}
if (process.platform === 'win32') app.setAppUserModelId(target.appId)
app.setPath('userData', target.profile)
app.setPath('sessionData', target.profile)

const isMac = process.platform === 'darwin'
let mainWindow, tray, service, detach
let closing = false
let flushing = false
let windowOrigin
let closed = false
let showWhenReady = !process.argv.includes('--background') &&
  !(isMac && app.getLoginItemSettings?.().wasOpenedAsHidden)
let checking = false
let switching = false
let inWorkspace = false
const notifications = notices(
  () => tray, () => mainWindow, Date.now,
  target.endpoint ? target.label : undefined,
  isMac ? app.dock : undefined,
)

function show() {
  showWhenReady = true
  if (!mainWindow || mainWindow.isDestroyed() || closing) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function hide() {
  if (!tray || closing) return
  const notice = join(target.profile, 'tray-notice')
  if (!fs.existsSync(notice)) {
    const response = dialog.showMessageBoxSync(mainWindow, {
      type: 'info',
      title: isMac ? '协作台将留在菜单栏' : '协作台将留在托盘',
      message: '关闭窗口后，本机任务仍会继续。',
      detail: isMac
        ? '点击程序坞或菜单栏图标可回到协作台。要停止本机任务，请在菜单栏选择「退出」。'
        : '点击托盘图标可回到协作台。要停止本机任务，请在托盘菜单选择「退出」。',
      buttons: [isMac ? '收到菜单栏' : '收到托盘', '返回窗口'], defaultId: 0, cancelId: 1,
    })
    if (response !== 0) return
    try { fs.writeFileSync(notice, '1', { flag: 'wx', mode: 0o600 }) } catch { /* show again next time */ }
  }
  mainWindow.hide()
}

async function quit(force = false, switchTo) {
  if (closing) return
  if (!force && windowOrigin && mainWindow && !mainWindow.isDestroyed()) {
    if (flushing) return
    flushing = true
    if (!isMac) mainWindow.setEnabled?.(false)
    const saved = await prepareQuit(mainWindow, ipcMain, windowOrigin)
    flushing = false
    if (closing) return
    if (!mainWindow.isDestroyed() && !isMac) mainWindow.setEnabled?.(true)
    if (switchTo && (!saved || inWorkspace || mainWindow.isDestroyed())) return
    if (!saved && !mainWindow.isDestroyed()) {
      show()
      const button = dialog.showMessageBoxSync(mainWindow, {
        type: 'warning', message: '未能确认最新草稿已保存，仍要退出吗？',
        buttons: ['返回协作台', '仍然退出'], defaultId: 0, cancelId: 0,
      })
      if (button !== 1) return
    }
  }
  if (switchTo) switchTo.save()
  closing = true
  detach?.()
  tray?.destroy()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
  const status = await service?.close()
  if (status && status.code !== 0) {
    process.exitCode = 1
    if (!force) dialog.showErrorBox('本机服务未能正常退出', '请在下次启动时核对上次工作和未决操作。')
  } else if (switchTo) {
    // Relaunch in the foreground even if this instance started with Windows.
    // The new process binds its own Chromium profile, vault and local host.
    app.relaunch({ args: [] })
  }
  closed = true
  app.quit()
  return true
}

async function switchServer(input) {
  const allowed = () => !closing && !flushing && !inWorkspace && windowOrigin && !mainWindow.isDestroyed()
  const blocked = { error: '请先退出账号，再从登录页切换服务器。' }
  if (switching || !allowed()) return blocked
  switching = true
  try {
    const next = await servers.prepare(input)
    if (!next.save) return next
    if (!allowed()) return blocked
    return await quit(false, next) ? { restarting: true } : { error: '未能确认本机状态，已取消切换。' }
  } finally { switching = false }
}

function fail(reason) {
  if (closing) return
  if (!windowOrigin && servers && target !== installed) {
    try {
      servers.recover()
      reason += ' 下次启动将返回 ' + installed.label + '。'
    } catch { /* Keep the original startup diagnostic. */ }
  }
  // Never leave a web page with credentials attached if the listening process dies.
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy()
  dialog.showErrorBox('协作台暂时不可用', reason)
  void quit(true)
}

async function checkForUpdates(channel, manual) {
  if (closing || checking || !channel) return
  checking = true
  try {
    const offer = await checkUpdate(channel, target.profile, app.getVersion())
    if (closing || (!manual && !mainWindow.isVisible())) return
    if (!offer) {
      if (manual) await dialog.showMessageBox(mainWindow, { message: '当前已是最新可用版本。' })
      return
    }
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'info', message: '发现可用更新 ' + offer.version,
      detail: '下载完成后，请先核对在途工作、备份数据并从托盘退出，再手动安装。',
      buttons: ['下载安装包', '稍后'], defaultId: 1, cancelId: 1,
    })
    if (closing || choice.response !== 0) return
    const save = await dialog.showSaveDialog(mainWindow, {
      title: '保存已核验的升级包',
      filters: [{ name: offer.filterName || '安装程序', extensions: [offer.extension || 'exe'] }],
      defaultPath: join(app.getPath('downloads'), offer.defaultName || ('MaxFoAIchat-' + offer.version + '-Setup.exe')),
    })
    if (closing || save.canceled || !save.filePath) return
    manual = true
    await offer.save(save.filePath)
    if (!closing) await dialog.showMessageBox(mainWindow, { message: '安装包已保存。请在本机工作结束后手动安装。' })
  } catch {
    if (manual && !closing) await dialog.showMessageBox(mainWindow, {
      type: 'warning', message: '无法核实或保存更新，请检查网络、文件名和安装来源后重试。当前版本会继续运行。',
    })
  } finally { checking = false }
}

async function start() {
  const root = app.getAppPath()
  const home = target.home
  if (!fs.existsSync(join(root, 'dist', 'index.html'))) {
    return fail('缺少界面资源。请重新安装协作台，开发时请先运行 npm run build。')
  }
  if (app.isPackaged) {
    try { checkVersion(profile, app.getVersion()) }
    catch { return fail('版本记录不完整或当前安装版本较旧。请用原版本或更高版本修复，现有数据未被覆盖。') }
  }
  let key
  try { key = vaultKey(home, safeStorage) }
  catch {
    return fail(isMac
      ? '系统钥匙串凭据不可用。请在 macOS 钥匙串授权弹窗中输入本机登录密码并选择「始终允许」，或使用原系统账号解锁钥匙串后重试。本地记录已保留。'
      : '系统凭据不可用。请使用原系统账号解锁密钥库或恢复原设备凭据。本地记录已保留。')
  }

  try { service = launchHost({ root, home, key }) }
  catch {
    return fail(app.isPackaged
      ? '本机服务运行时缺失、损坏或无法启动。请使用原安装来源修复，已有数据会保留。'
      : '本机服务运行时不可用。请使用 Node.js 24.15 及以上的 24.x 版本运行 npm run desktop。')
  }
  const { origin, secret } = await service.ready
  if (closing) return
  service.exited.then(() => fail('本机服务已断开。请重启协作台并核对上次工作进度。'))
  const local = session.fromPartition('maxfo-window', { cache: false })
  await local.setProxy({ mode: 'direct' })
  if (closing) return
  secureSession(local, origin, secret)
  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: 'MaxFoAIchat',
        submenu: [
          { role: 'about', label: '关于 MaxFoAIchat' },
          { type: 'separator' },
          { role: 'hide', label: '隐藏 MaxFoAIchat' },
          { role: 'hideOthers', label: '隐藏其他' },
          { role: 'unhide', label: '全部显示' },
          { type: 'separator' },
          { label: '退出 MaxFoAIchat', accelerator: 'Command+Q', click: () => { void quit() } },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '拷贝' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize', label: '最小化' },
          { role: 'zoom', label: '缩放' },
          { role: 'close', label: '关闭窗口' },
        ],
      },
    ]))
  } else {
    Menu.setApplicationMenu(null)
  }
  const icons = desktopIcons(nativeImage, root)
  if (isMac && !app.isPackaged) app.dock?.setIcon(icons.window)
  mainWindow = new BrowserWindow({
    ...initialBounds(Boolean(target.endpoint)), show: false,
    backgroundColor: '#f8faf9', title: target.label, icon: icons.window,
    webPreferences: preferences(local),
  })
  secureWindow(mainWindow)
  if (target.endpoint) mainWindow.on('page-title-updated', event => event.preventDefault())
  const layout = target.endpoint ? switchLayout(mainWindow, screen) : undefined
  detach = bindBridge({ app, ipcMain, dialog, win: mainWindow, origin, hide, quit, badge: notifications.update,
    layout(active) { inWorkspace = active; layout?.(active) },
    servers: servers && {
      list: () => inWorkspace ? null : servers.list(),
      switchServer,
      forget(origin) {
        if (inWorkspace || switching || closing || flushing) throw new Error('请返回登录页')
        return servers.forget(origin)
      },
    },
    startupName: installed.fixed ? installed.appId : 'MaxFoAIchat' })
  mainWindow.on('focus', notifications.dismiss)
  mainWindow.webContents.on('render-process-gone', () => fail('窗口意外退出，请重启协作台核对工作进度。'))
  mainWindow.on('close', event => {
    if (closing) return
    event.preventDefault()
    if (tray) hide()
    else void quit()
  })
  mainWindow.on('session-end', () => { void quit(true) })
  await mainWindow.loadURL(origin + '/')
  if (closing) return
  windowOrigin = origin

  tray = new Tray(icons.tray)
  tray.setToolTip(target.endpoint ? target.label : 'MaxFoAIchat · 协作台')
  notifications.refresh()
  tray.on('balloon-click', show)
  let channel = null
  if (app.isPackaged) {
    try { channel = readChannel() }
    catch {
      await dialog.showMessageBox(mainWindow, {
        type: 'warning', message: '更新源配置损坏，已暂停检查更新。请核对原安装来源。',
      })
    }
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开协作台', click: show },
    { label: '查看待办和在途工作', click() {
      show()
      if (!closing) mainWindow.webContents.send('desktop:pending')
    } },
    ...(channel ? [{ label: '检查更新', click() { show(); void checkForUpdates(channel, true) } }] : []),
    { type: 'separator' },
    { label: '退出', click: () => { void quit() } },
  ]))
  tray.on('click', show)
  if (showWhenReady) show()
  void checkForUpdates(channel, false)
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', show)
  app.on('activate', show)
  app.on('before-quit', event => {
    if (!closed) {
      event.preventDefault()
      void quit()
    }
  })
  app.whenReady().then(start).catch(() => fail('无法启动本机服务。请检查安装文件和数据目录，原有记录会保留。'))
} else {
  app.quit()
}
