'use strict'

// Only remote deployments use this indicator. A renderer can report its state
// during loadURL, before the tray or the taskbar button exists.
function connectionIndicator({ win, icons, notifications, reconnect, platform = process.platform }) {
  let online, tray, buildMenu
  const label = () => online === undefined ? '正在连接' : online ? '已连接' : '离线'
  const current = () => online === false ? icons.offline : icons

  function overlay() {
    if (platform !== 'win32' || win.isDestroyed()) return
    // A pinned shortcut can retain its original artwork. Windows owns the
    // taskbar group and may suppress overlays in small-icon mode.
    win.setOverlayIcon(online === false ? icons.offline.overlay : null, online === false ? '协作服务器离线' : '')
  }
  function reapply() {
    if (online === false) overlay()
  }
  win.on('show', reapply)
  win.on('restore', reapply)

  function menu() {
    if (!tray || tray.isDestroyed()) return
    buildMenu([
      { label: '协作服务器 · ' + label(), enabled: false },
      { label: '立即重连', click: reconnect },
    ])
  }
  function update(value) {
    if (online === value || win.isDestroyed()) return
    const previous = current()
    online = value
    notifications.connection(label())
    const next = current()
    if (previous !== next) {
      if (platform === 'win32' || platform === 'linux') win.setIcon(next.window)
      if (tray && !tray.isDestroyed()) tray.setImage(next.tray)
      overlay()
    }
    menu()
  }
  function attach(target, render) {
    tray = target
    buildMenu = render
    notifications.connection(label())
    menu()
  }
  return { update, attach, trayIcon: () => current().tray }
}

module.exports = { connectionIndicator }
