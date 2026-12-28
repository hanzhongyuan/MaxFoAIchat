'use strict'

const { join } = require('node:path')

// Vite copies the two original PNGs to dist in both development and release builds.
function desktopIcons(nativeImage, root, platform = process.platform) {
  function load(size) {
    const name = 'mark-' + size + '.png'
    const image = nativeImage.createFromPath(join(root, 'dist', name))
    if (image.isEmpty()) throw new Error('无法读取应用图标 ' + name)
    return image
  }
  let tray = load(48)
  if (platform === 'darwin' && typeof tray.resize === 'function') {
    tray = tray.resize({ width: 18, height: 18 })
  }
  return { window: load(256), tray }
}

module.exports = { desktopIcons }
