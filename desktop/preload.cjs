'use strict'

// Sandboxed preload. Never make ipcRenderer, filesystem access or secrets available in page JS.
const { contextBridge, ipcRenderer } = require('electron')

if (process.isMainFrame) {
  // Only observe the application shell. No window controls or dimensions
  // are exposed to main-world JavaScript.
  if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
    const root = document.querySelector('#app')
    if (!root) return
    let active
    const sync = () => {
      const workspace = Boolean(root.querySelector(':scope > .frame > :is(.workspace, .model-onboarding)'))
      if (workspace === active) return
      active = workspace
      void ipcRenderer.invoke('desktop:workspace', workspace).catch(() => {})
    }
    const observer = new MutationObserver(sync)
    const attach = () => {
      observer.disconnect()
      const frame = root.querySelector(':scope > .frame')
      if (frame) observer.observe(frame, { childList: true })
      sync()
    }
    new MutationObserver(attach).observe(root, { childList: true })
    attach()
  }, { once: true })
  const beforeQuit = new Set()
  const reconnect = new Set()
  async function loginRequest(channel, ...args) {
    if (!document.querySelector('#app > .frame > .auth-view.cloud-login')) {
      throw new Error('请先返回登录页')
    }
    // Vue mounts the sign-in form before the layout observer runs on logout.
    // Synchronize the native login state before asking for its address book.
    if (channel === 'desktop:servers') await ipcRenderer.invoke('desktop:workspace', false)
    return ipcRenderer.invoke(channel, ...args)
  }
  contextBridge.exposeInMainWorld('maxfoDesktop', Object.freeze({
    getServers: () => loginRequest('desktop:servers'),
    switchServer: address => loginRequest('desktop:switch-server', address),
    forgetServer: address => loginRequest('desktop:forget-server', address),
    chooseFolder: () => ipcRenderer.invoke('desktop:choose-folder'),
    chooseFile: () => ipcRenderer.invoke('desktop:choose-file'),
    getAutoStart: () => ipcRenderer.invoke('desktop:auto-start'),
    setAutoStart: enabled => ipcRenderer.invoke('desktop:set-auto-start', enabled),
    setBadge(unread, pending, enabled) {
      void ipcRenderer.invoke('desktop:badge', unread, pending, enabled).catch(() => {})
    },
    setConnection(online) {
      if (arguments.length !== 1 || typeof online !== 'boolean') throw new TypeError('连接状态无效')
      void ipcRenderer.invoke('desktop:connection', online).catch(() => {})
    },
    onReconnect(callback) {
      if (typeof callback !== 'function') throw new TypeError('需要重连函数')
      reconnect.add(callback)
      return () => { reconnect.delete(callback) }
    },
    onBeforeQuit(handler) {
      if (typeof handler !== 'function') throw new TypeError('需要存盘函数')
      beforeQuit.add(handler)
      return () => { beforeQuit.delete(handler) }
    },
    hideToTray: () => ipcRenderer.invoke('desktop:hide'),
    quit: () => ipcRenderer.invoke('desktop:quit'),
  }))
  ipcRenderer.on('desktop:pending', () => window.dispatchEvent(new Event('maxfo:pending')))
  ipcRenderer.on('desktop:reconnect', () => {
    for (const callback of reconnect) callback()
  })
  ipcRenderer.on('desktop:prepare-quit', async (_event, id) => {
    try {
      for (const handler of beforeQuit) await handler()
      ipcRenderer.send('desktop:quit-ready', id, true)
    } catch { ipcRenderer.send('desktop:quit-ready', id, false) }
  })
}
