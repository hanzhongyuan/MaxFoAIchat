'use strict'

// The two speech balloons in ui/public/mark.svg at tray size, rasterized to BGRA.
function iconBitmap(size) {
  const bits = Buffer.alloc(size * size * 4)
  const distance = (x, y, a, b, c, d) => {
    const u = c - a, v = d - b
    const t = Math.min(1, Math.max(0, ((x - a) * u + (y - b) * v) / (u * u + v * v)))
    return Math.hypot(x - a - u * t, y - b - v * t)
  }
  function pixel(x, y) {
    if (Math.hypot(Math.max(0, Math.abs(x - 24) - 10), Math.max(0, Math.abs(y - 24) - 10)) > 14) return 0
    if (Math.min(distance(x, y, 14, 22, 18, 16), distance(x, y, 18, 16, 22, 22), distance(x, y, 22, 22, 26, 16)) <= 1.5) return 0x147b72
    if (distance(x, y, 17, 19, 24, 19) < 10 || (x >= 7 && x < 17 && y > 19 && y < Math.max(29, 37 - 4 * x / 7))) return 0xffffff
    if (distance(x, y, 23, 27, 31, 27) < 10 || (x > 31 && x < 41 && y > 27 && y < Math.max(37, 40 - (41 - x) * 3 / 7))) return 0x9feedd
    return 0x11786f
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const offset = 4 * (y * size + x)
      const sum = [0, 0, 0, 0]
      for (let sy = 0; sy < 4; sy++) {
        for (let sx = 0; sx < 4; sx++) {
          const value = pixel((x + (sx + 0.5) / 4) * 48 / size, (y + (sy + 0.5) / 4) * 48 / size)
          sum[0] += value & 255
          sum[1] += (value >> 8) & 255
          sum[2] += value >> 16
          if (value) sum[3] += 255
        }
      }
      for (let i = 0; i < sum.length; i++) bits[offset + i] = Math.round(sum[i] / 16)
    }
  }
  return bits
}

module.exports = { iconBitmap }
