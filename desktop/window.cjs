'use strict'

const login = { width: 388, height: 520, minWidth: 320, minHeight: 380, useContentSize: true }
const workspace = { width: 1280, height: 840, minWidth: 620, minHeight: 540 }

function initialBounds(remote) {
  return remote ? { ...login, center: true } : { ...workspace }
}

// Only the two native layouts are allowed. The page cannot choose coordinates,
// display, focus, visibility or dimensions. Stay within the current monitor.
function switchLayout(win, screen) {
  let full = false
  let previous = workspace
  return active => {
    if (active === full || win.isDestroyed()) return
    if (!active) previous = win.getNormalBounds()
    full = active
    if (win.isFullScreen()) win.setFullScreen(false)
    if (win.isMaximized()) win.unmaximize()
    const { width, height } = screen.getDisplayMatching(win.getBounds()).workAreaSize
    const target = active ? workspace : login
    win.setMinimumSize(Math.min(width, target.minWidth), Math.min(height, target.minHeight))
    if (active) {
      win.setSize(Math.min(width, previous.width), Math.min(height, previous.height))
    } else {
      const [w, h] = win.getSize()
      const [cw, ch] = win.getContentSize()
      win.setContentSize(Math.min(login.width, width - w + cw), Math.min(login.height, height - h + ch))
    }
    win.center()
  }
}

module.exports = { initialBounds, switchLayout }
