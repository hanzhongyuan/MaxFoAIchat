'use strict'

// Counts only. Do not display names, document titles, message excerpts or paths.
function notices(getTray, getWindow, now = Date.now, title = 'MaxFoAIchat · 协作台') {
  const count = n => n > 99 ? '99+' : String(n)
  let previous
  let status = ''
  let shownAt = -Infinity
  function refresh() {
    const tray = getTray()
    if (!tray || tray.isDestroyed()) return
    const totals = previous && (previous.unread || previous.pending)
      ? ' · ' + count(previous.unread) + ' 条未读 · ' + count(previous.pending) + ' 项待办' : ''
    const suffix = (status ? ' · ' + status : '') + totals
    // Keep status and counts visible even for long server names on Windows.
    const limit = 127 - suffix.length
    tray.setToolTip((title.length > limit ? title.slice(0, limit - 1) + '…' : title) + suffix)
  }
  function connection(text) {
    status = text
    refresh()
  }
  function dismiss() {
    const tray = getTray()
    const win = getWindow()
    if (tray && !tray.isDestroyed()) tray.removeBalloon?.()
    if (win && !win.isDestroyed()) win.flashFrame(false)
  }
  function update(unread, pending, enabled) {
    const changed = previous && (unread > previous.unread || pending > previous.pending)
    previous = enabled ? { unread, pending } : undefined
    refresh()
    const tray = getTray()
    const win = getWindow()
    if (!tray || tray.isDestroyed()) return
    if (!enabled || !(unread || pending)) {
      if (!enabled) shownAt = -Infinity
      dismiss()
      return
    }
    if (!changed || !win || win.isDestroyed() || win.isFocused() || now() - shownAt < 15000) return
    shownAt = now()
    if (win.isVisible()) win.flashFrame(true)
    else tray.displayBalloon?.({ title, content: '有新消息或待办，点击查看协作台。', noSound: true })
  }
  return { dismiss, update, refresh, connection }
}

module.exports = { notices }
