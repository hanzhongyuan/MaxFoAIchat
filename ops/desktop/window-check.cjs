'use strict'

// Test-only entrypoint. No tray, real accounts, persistent browser session, sign-in,
// downloads, automatic updates or writes to device credentials.
const { app, BrowserWindow, ipcMain, session } = require('electron')
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const { join, resolve } = require('node:path')
const { launchHost } = require('../../desktop/host.cjs')
const { bindBridge, prepareQuit, preferences, secureSession, secureWindow } = require('../../desktop/policy.cjs')
const profile = process.env.MAXFO_WINDOW_CHECK

app.enableSandbox()
app.disableHardwareAcceleration()
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.on('window-all-closed', () => {})

async function verifyWindow() {
  const root = resolve(__dirname, '../..')
  const service = launchHost({ root, home: join(profile, 'data'), key: randomBytes(32).toString('base64') })
  let win, detach
  try {
    const { origin, secret } = await service.ready
    const local = session.fromPartition('maxfo-check', { cache: false })
    await local.setProxy({ mode: 'direct' })
    secureSession(local, origin, secret)
    win = new BrowserWindow({
      width: 1240, height: 800, show: false, focusable: false,
      webPreferences: { ...preferences(local), offscreen: true },
    })
    secureWindow(win)
    detach = bindBridge({ app, ipcMain, win, origin,
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      hide() {}, quit() {}, badge() {},
    })
    await win.loadURL(origin + '/')
    assert.equal(win.isVisible(), false)
    const result = await win.webContents.executeJavaScript([
      '(async () => {',
      'const response = await fetch("/api", {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({action:"state",input:{}})})',
      'for (let i=0; i<60 && !document.querySelector("input[name=password]"); ++i) await new Promise(resolve => setTimeout(resolve,100))',
      'return {',
      '  ready: !!document.querySelector("input[name=username]") && !!document.querySelector("input[name=password]"),',
      '  private: !window.require && !window.process && !document.cookie,',
      '  bridge: typeof window.maxfoDesktop?.getAutoStart === "function" && !(await window.maxfoDesktop.getAutoStart()),',
      '  status: response.status',
      '} })()',
    ].join('\n'))
    assert.deepEqual(result, { ready: true, private: true, bridge: true, status: 200 })
    assert.equal(await prepareQuit(win, ipcMain, origin), true)
  } finally {
    detach?.()
    if (win && !win.isDestroyed()) win.destroy()
    assert.equal((await service.close()).code, 0)
  }
}

app.whenReady().then(verifyWindow).then(() => {
  console.log('隐藏窗口通过登录页、隔离、IPC、同源请求和关机检查')
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
