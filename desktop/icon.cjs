'use strict'

const { join } = require('node:path')

// Windows NativeImage bitmaps use premultiplied BGRA. Lift the dark background
// as well as desaturating the ribbon. Preserve alpha and its antialiased edges.
function grey(nativeImage, image) {
  const pixels = image.toBitmap()
  for (let i = 0; i < pixels.length; i += 4) {
    const light = pixels[i] * .0722 + pixels[i + 1] * .7152 + pixels[i + 2] * .2126
    const value = Math.round(pixels[i + 3] * .30 + light * .70)
    pixels[i] = pixels[i + 1] = pixels[i + 2] = value
  }
  return nativeImage.createFromBitmap(pixels, image.getSize())
}

// Vite copies the two original PNGs to dist in both development and release builds.
function desktopIcons(nativeImage, root) {
  function load(size) {
    const name = 'mark-' + size + '.png'
    const image = nativeImage.createFromPath(join(root, 'dist', name))
    if (image.isEmpty()) throw new Error('无法读取应用图标 ' + name)
    return image
  }
  const window = load(256)
  const tray = load(48)
  let offline
  return {
    window, tray,
    get offline() {
      if (!offline) {
        const small = grey(nativeImage, tray)
        offline = {
          window: grey(nativeImage, window), tray: small,
          overlay: small.resize({ width: 16, height: 16, quality: 'best' }),
        }
      }
      return offline
    },
  }
}

module.exports = { desktopIcons }
