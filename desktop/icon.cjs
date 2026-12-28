'use strict'

const { join } = require('node:path')

// Vite copies the two original PNGs to dist in both development and release builds.
function desktopIcons(nativeImage, root) {
  function load(size) {
    const name = 'mark-' + size + '.png'
    const image = nativeImage.createFromPath(join(root, 'dist', name))
    if (image.isEmpty()) throw new Error('无法读取应用图标 ' + name)
    return image
  }
  return { window: load(256), tray: load(48) }
}

module.exports = { desktopIcons }
