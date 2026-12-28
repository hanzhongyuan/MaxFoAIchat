'use strict'

// Sandboxed preload. Never make ipcRenderer, filesystem access or secrets available in page JS.
const { contextBridge, ipcRenderer } = require('electron')

if (process.isMainFrame) {
  const beforeQuit = new Set()
  contextBridge.exposeInMainWorld('maxfoDesktop', Object.freeze({
    chooseFolder: () => ipcRenderer.invoke('desktop:choose-folder'),
    chooseFile: () => ipcRenderer.invoke('desktop:choose-file'),
    getAutoStart: () => ipcRenderer.invoke('desktop:auto-start'),
    setAutoStart: enabled => ipcRenderer.invoke('desktop:set-auto-start', enabled),
    setBadge(unread, pending, enabled) {
      void ipcRenderer.invoke('desktop:badge', unread, pending, enabled).catch(() => {})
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
  ipcRenderer.on('desktop:prepare-quit', async (_event, id) => {
    try {
      for (const handler of beforeQuit) await handler()
      ipcRenderer.send('desktop:quit-ready', id, true)
    } catch { ipcRenderer.send('desktop:quit-ready', id, false) }
  })
}
