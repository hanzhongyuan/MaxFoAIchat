// Windows-only opt-in smoke: node tests/desktop-connection-native.mjs
// A hidden window and a transient real tray use an in-memory page and a disposable profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const root = resolve(import.meta.dirname, '..')
const prefix = 'maxfo-connection-'

async function launch() {
  const { sessionEnvironment } = await import('../ops/desktop/verify-session.mjs')
  const base = realpathSync.native(tmpdir())
  const profile = mkdtempSync(join(base, prefix))
  try {
    mkdirSync(join(profile, 'dist'))
    for (const name of ['mark-256.png', 'mark-48.png']) {
      copyFileSync(join(root, 'ui', 'public', name), join(profile, 'dist', name))
    }
    const result = spawnSync(require('electron'), [
      '--disable-error-dialogs', '--disable-background-networking',
      '--user-data-dir=' + join(profile, 'chromium'), import.meta.filename,
    ], { env: sessionEnvironment(profile), windowsHide: true, stdio: 'inherit', timeout: 45000 })
    if (result.error) throw result.error
    assert.equal(result.status, 0)
  } finally {
    assert.equal(dirname(realpathSync.native(profile)), base)
    assert.ok(basename(profile).startsWith(prefix))
    rmSync(profile, { recursive: true, maxRetries: 6 })
  }
}

async function verify(electron, profile) {
  const { app, BrowserWindow, nativeImage, ipcMain, Menu, session, Tray } = electron
  const { preferences, secureWindow, secureSession, bindBridge } = require('../desktop/policy.cjs')
  const { connectionIndicator } = require('../desktop/connection.cjs')
  const { notices } = require('../desktop/notifications.cjs')
  const { desktopIcons } = require('../desktop/icon.cjs')
  const icons = desktopIcons(nativeImage, profile)
  const original = [icons.window.toBitmap(), icons.tray.toBitmap()]
  for (const [name, width] of [['window', 256], ['tray', 48], ['overlay', 16]]) {
    const image = icons.offline[name]
    assert.deepEqual(image.getSize(), { width, height: width })
    const grey = image.toBitmap()
    const source = name === 'overlay' ? undefined : icons[name].toBitmap()
    const detail = new Set()
    for (let i = 0; i < grey.length; i += 4) {
      assert.equal(grey[i], grey[i + 1])
      assert.equal(grey[i], grey[i + 2])
      if (source) assert.equal(grey[i + 3], source[i + 3])
      // The original 256px mark has no fully opaque pixels (maximum alpha 254).
      if (grey[i + 3] >= 248) detail.add(grey[i])
    }
    assert.ok(detail.size > 15, name + ' lost shading')
  }
  const origin = 'http://127.0.0.1:46125'
  const local = session.fromPartition('connection-check', { cache: false })
  await local.setProxy({ mode: 'direct' })
  secureSession(local, origin, 'local-test')
  local.protocol.handle('http', request => new Response('<!doctype html><div id="app"></div>', {
    status: request.url === origin + '/' ? 200 : 404, headers: { 'Content-Type': 'text/html' },
  }))
  const win = new BrowserWindow({
    show: false, focusable: false, icon: icons.window, webPreferences: preferences(local),
  })
  secureWindow(win)
  let tray, detach, menu, iconMessages = 0
  // Observe the native HWND receiving a non-empty HICON for each change.
  win.hookWindowMessage(0x0080, (_type, handle) => { if (handle.some(Boolean)) iconMessages++ })
  try {
    const notifications = notices(() => tray, () => win)
    const signal = connectionIndicator({
      win, icons, notifications, reconnect: () => win.webContents.send('desktop:reconnect'),
    })
    detach = bindBridge({ app, ipcMain, win, origin, connection: signal.update, badge: notifications.update })
    await win.loadURL(origin + '/')
    const js = code => win.webContents.executeJavaScript(code)
    assert.equal(await js('!window.require && !window.process && !!window.maxfoDesktop'), true)
    await js('window.hits=0; window.stopRetry=maxfoDesktop.onReconnect(()=>window.hits++); void 0')
    tray = new Tray(signal.trayIcon())
    signal.attach(tray, items => {
      menu = Menu.buildFromTemplate(items)
      tray.setContextMenu(menu)
    })
    const change = online => js('maxfoDesktop.setConnection(' + online + '); maxfoDesktop.getAutoStart()')
    const first = iconMessages
    await change(false)
    assert.ok(iconMessages > first, 'missing WM_SETICON on disconnect')
    assert.equal(signal.trayIcon(), icons.offline.tray)
    assert.match(menu.items[0].label, /离线/)
    const grey = iconMessages
    await change(false)
    assert.equal(iconMessages, grey)
    const item = menu.items.find(entry => entry.label === '立即重连')
    item.click(item, win, {})
    assert.equal(await js('window.hits'), 1)
    await js('window.stopRetry()')
    item.click(item, win, {})
    assert.equal(await js('window.hits'), 1)
    await change(true)
    assert.ok(iconMessages > grey, 'missing WM_SETICON on reconnect')
    assert.match(menu.items[0].label, /已连接/)
    assert.equal(signal.trayIcon(), icons.tray)
    assert.deepEqual(icons.window.toBitmap(), original[0])
    assert.deepEqual(icons.tray.toBitmap(), original[1])
    assert.equal(win.isVisible(), false)
    console.log('Electron ' + process.versions.electron + ' · WM_SETICON ' + iconMessages +
      ' · 真实托盘、原图灰阶和透明度、连接 IPC、菜单重连与卸载通过')
  } finally {
    detach?.()
    tray?.destroy()
    win.destroy()
    local.protocol.unhandle('http')
  }
}

if (process.platform !== 'win32') {
  console.log('仅适用于 Windows')
} else if (process.versions.electron) {
  const electron = require('electron')
  const { app } = electron
  const profile = process.env.USERPROFILE
  assert.ok(basename(profile).startsWith(prefix) && profile === realpathSync.native(tmpdir()))
  app.enableSandbox()
  app.disableHardwareAcceleration()
  app.setPath('userData', join(profile, 'chromium'))
  app.setPath('sessionData', join(profile, 'chromium'))
  app.on('window-all-closed', () => {})
  app.whenReady().then(() => verify(electron, profile)).then(() => app.exit(0)).catch(error => {
    console.error(error)
    app.exit(1)
  })
} else {
  await launch()
}
