'use strict'

// Isolated, hidden test window. Use the real renderer policy, preload and IPC with a temporary host.
const { app, BrowserWindow, session, ipcMain } = require('electron')
const { preferences, secureSession, secureWindow, bindBridge } = require('../../desktop/policy.cjs')
const { OUTBOUND_TEST_PROFILE: profile, OUTBOUND_TEST_ORIGIN: origin, OUTBOUND_TEST_SECRET: secret } = process.env
if (!profile || !secret || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('缺少隔离测试配置')
app.enableSandbox()
app.disableHardwareAcceleration()
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.whenReady().then(async () => {
  const local = session.fromPartition('outbound-test', { cache: false })
  await local.setProxy({ mode: 'direct' })
  secureSession(local, origin, secret)
  const win = new BrowserWindow({
    width: 1130, height: 810, show: false, focusable: false,
    webPreferences: { ...preferences(local), offscreen: true, backgroundThrottling: false },
  })
  secureWindow(win)
  const detach = bindBridge({ app, win, ipcMain, origin, dialog: { showOpenDialog: async () => ({ canceled: true }) },
    badge() {}, hide() {}, quit() { app.quit() } })
  win.on('closed', detach)
  await win.loadURL(origin + '/')
}).catch(() => app.exit(1))
