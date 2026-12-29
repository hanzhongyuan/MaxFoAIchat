'use strict'

// Counts only. Do not display names, document titles, message excerpts or paths.
function notices(getTray, getWindow, now = Date.now, title = 'MaxFoAIchat · 协作台', dock) {
  const count = n => n > 99 ? '99+' : String(n)
  let previous
  let shownAt = -Infinity
  function dismiss() {
    const tray = getTray()
    const win = getWindow()
    if (tray && !tray.isDestroyed()) tray.removeBalloon?.()
    if (win && !win.isDestroyed()) win.flashFrame(false)
  }
  function update(unread, pending, enabled) {
    const changed = previous && (unread > previous.unread || pending > previous.pending)
    previous = enabled ? { unread, pending } : undefined
    const tray = getTray()
    const win = getWindow()
    if (!tray || tray.isDestroyed()) return
    if (!enabled || !(unread || pending)) {
      tray.setToolTip(title)
      dock?.setBadge?.('')
      if (!enabled) shownAt = -Infinity
      dismiss()
      return
    }
    tray.setToolTip(title + ' · ' + count(unread) + ' 条未读 · ' + count(pending) + ' 项待办')
    dock?.setBadge?.(count(unread + pending))
    if (!changed || !win || win.isDestroyed() || win.isFocused() || now() - shownAt < 15000) return
    shownAt = now()
    if (win.isVisible()) win.flashFrame(true)
    else {
      tray.displayBalloon?.({ title, content: '有新消息或待办，点击查看协作台。', noSound: true })
      dock?.bounce?.('informational')
    }
  }
  function refresh() {
    if (previous) update(previous.unread, previous.pending, true)
  }
  return { dismiss, update, refresh }
}

module.exports = { notices }
